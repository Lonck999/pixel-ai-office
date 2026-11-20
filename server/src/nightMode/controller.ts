import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import {
  criticalAlertSchema,
  formatTimeInZone,
  morningReportSchema,
  nightEventSchema,
  nightNoAutoResumeSchema,
  nightQueuedNotificationSchema,
  nightScheduledResumeSchema,
  quotaWindowLabel,
} from '@pixel-ai-office/shared'
import type {
  AgentRun,
  CriticalAlert,
  FlowCase,
  InboxResponse,
  MorningReport,
  NightEvent,
  NightModeStatus,
  PlatformEvent,
  QuotaPause,
  QuotaStatus,
} from '@pixel-ai-office/shared'
import type { EventBus } from '../agents/eventBus.ts'
import { hasQuotaProblem, quotaProblems } from '../agents/quota.ts'
import type { NightModeSettings } from '../config.ts'
import { buildMorningReport } from './report.ts'
import { nextTransitions, nightWindowAt } from './window.ts'

/**
 * 夜間自動模式（docs/12_夜間自動模式說明.md）：
 * - 23:00～09:00（設定的時區）：AgentRunManager 用夜間額度規則（5 小時額度用完才停，每週照樣 20%）
 * - 夜間因 5 小時額度用完而暫停：在重置時間＋60 秒自動恢復（排好的時間存檔，重開還在）；
 *   重置時間在夜間結束之後就不自動恢復；每週額度或其他額度造成的暫停不自動恢復
 * - 夜間要給使用者的通知先排著（網頁照常馬上看得到），09:00 送一份晨報
 * - 09:00：取消還沒到的自動恢復、換回白天規則、送晨報
 */

/** 用重置時間排的自動恢復，多等幾毫秒（重置時間＋60 秒） */
export const RESUME_AFTER_RESET_MS = 60_000
/** 不知道重置時間：過多久試一次 */
export const UNKNOWN_RESET_RETRY_MS = 15 * 60_000
/** 不知道重置時間時，兩次自動恢復至少隔多久 */
export const UNKNOWN_RESET_MIN_GAP_MS = 30 * 60_000
/** 留幾份晨報 */
export const KEEP_REPORTS = 30
/** 一個夜間最多排幾則通知（超過的只算數量） */
const MAX_QUEUED = 500

const stateSchema = z
  .object({
    schemaVersion: z.literal(1),
    currentNight: z
      .object({ start: z.iso.datetime(), end: z.iso.datetime(), beganAt: z.iso.datetime() })
      .strict()
      .nullable(),
    events: z.array(nightEventSchema),
    scheduledResume: nightScheduledResumeSchema.nullable(),
    noAutoResume: nightNoAutoResumeSchema.nullable(),
    lastUnknownAutoResumeAt: z.iso.datetime().nullable(),
    queued: z.array(nightQueuedNotificationSchema),
    droppedQueued: z.number().int().min(0),
    reports: z.array(morningReportSchema),
    /** 這個夜間的重大失敗（晨報用；舊的存檔沒有這欄） */
    alerts: z.array(criticalAlertSchema).default([]),
    /** 最近的重大失敗（網頁橫幅用，白天也記；舊的存檔沒有這欄） */
    recentAlerts: z.array(criticalAlertSchema).default([]),
  })
  .strict()
type NightState = z.infer<typeof stateSchema>

function emptyState(): NightState {
  return {
    schemaVersion: 1,
    currentNight: null,
    events: [],
    scheduledResume: null,
    noAutoResume: null,
    lastUnknownAutoResumeAt: null,
    queued: [],
    droppedQueued: 0,
    reports: [],
    alerts: [],
    recentAlerts: [],
  }
}

/** 網頁橫幅列多久內的重大失敗 */
export const RECENT_ALERT_MS = 24 * 60 * 60_000
const KEEP_RECENT_ALERTS = 20
const MAX_NIGHT_ALERTS = 100

export function nightModeFile(dataDir: string): string {
  return join(dataDir, 'agent-runtime', 'night-mode.json')
}

/** 夜間模式會用到的 AgentRunManager 方法 */
export interface NightModeManager {
  quotaStatus(): QuotaStatus
  checkQuota(): Promise<QuotaStatus>
  resumeAfterQuota(by: 'user' | 'night-auto'): Promise<QuotaStatus>
  listRuns(): AgentRun[]
}

/** 夜間模式會用到的流程引擎方法（晨報用） */
export interface NightModeFlow {
  allCases(): FlowCase[]
  inbox(): Promise<InboxResponse>
}

/** 送晨報（Telegram 機器人）；沒開 Telegram 時是 null */
export interface MorningReportSender {
  sendMorningReport(text: string): Promise<{ ok: boolean; error: string | null }>
}

export type NightLog = (level: 'info' | 'warn' | 'error', message: string, data?: object) => void

export interface NightModeControllerOptions {
  settings: NightModeSettings
  pauseAtPercent: number
  manager: NightModeManager
  bus: EventBus
  dataDir: string
  flow?: NightModeFlow
  sender?: () => MorningReportSender | null
  companyName?: (id: string) => string | null
  webBaseUrl: string
  now?: () => Date
  log?: NightLog
  newReportId?: () => string
  /** PAO_CRITICAL_ALERTS（顯示用；不給當成 on） */
  criticalAlertsMode?: 'on' | 'morning'
  /** 寫夜間模式存檔失敗時（重大失敗偵測） */
  onPersistError?: (what: string, err: unknown) => void
}

export class NightModeController {
  private readonly o: NightModeControllerOptions
  private readonly now: () => Date
  private readonly log: NightLog
  readonly file: string
  private state: NightState = emptyState()
  private chain: Promise<unknown> = Promise.resolve()
  private writing: Promise<void> = Promise.resolve()
  private timer: NodeJS.Timeout | null = null
  private unsubscribe: (() => void) | null = null
  /** 自己在做自動恢復（收到 quota.resumed 時分辨是不是使用者按的） */
  private autoResuming = false
  /** 上次發 night_mode.updated 的內容（有變才發） */
  private lastPublished = ''

  constructor(options: NightModeControllerOptions) {
    this.o = options
    this.now = options.now ?? (() => new Date())
    this.log = options.log ?? (() => {})
    this.file = nightModeFile(options.dataDir)
  }

  /* ───────── 規則（給 AgentRunManager 與 Telegram 用） ───────── */

  /** 現在是不是夜間（用設定的時區算） */
  isNightNow(): boolean {
    return this.o.settings.enabled && nightWindowAt(this.now(), this.o.settings) !== null
  }

  /** AgentRunManager 的 nightRules：夜間用夜間額度規則 */
  nightRulesActive(): boolean {
    return this.isNightNow()
  }

  /**
   * Telegram 要不要先不送（排著，09:00 晨報一起送）：夜間，或夜間已過但晨報還沒送出
   */
  deferNotifications(): boolean {
    return this.isNightNow() || this.state.currentNight !== null
  }

  /* ───────── 啟動、關閉 ───────── */

  async init(options: { startTimer?: boolean } = {}): Promise<void> {
    await this.load()
    this.unsubscribe = this.o.bus.subscribe((m) => this.onEvent(m.event))
    await this.tick()
    if (options.startTimer !== false) {
      this.timer = setInterval(() => {
        void this.tick().catch((err: unknown) =>
          this.log('error', `夜間模式檢查失敗：${String(err)}`),
        )
      }, this.o.settings.tickMs)
      this.timer.unref()
    }
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.unsubscribe?.()
    await this.chain.catch(() => undefined)
    await this.writing.catch(() => undefined)
  }

  /** 等排著的事做完（測試用） */
  async idle(): Promise<void> {
    for (let i = 0; i < 5; i++) await this.chain.catch(() => undefined)
    await this.writing.catch(() => undefined)
  }

  /* ───────── 查詢 ───────── */

  status(): NightModeStatus {
    const s = this.o.settings
    const now = this.now()
    let next: { nextStart: Date; nextEnd: Date } | null
    try {
      next = nextTransitions(now, s)
    } catch {
      next = null
    }
    const last = this.state.reports[0]
    return {
      enabled: s.enabled,
      mode: this.isNightNow() ? 'night' : 'day',
      timeZone: s.timeZone,
      start: s.start,
      end: s.end,
      now: now.toISOString(),
      nextStart: s.enabled && next ? next.nextStart.toISOString() : null,
      nextEnd: s.enabled && next ? next.nextEnd.toISOString() : null,
      currentNight: this.state.currentNight
        ? { start: this.state.currentNight.start, end: this.state.currentNight.end }
        : null,
      scheduledResume: this.state.scheduledResume,
      noAutoResume: this.state.noAutoResume,
      queuedCount: this.state.queued.length + this.state.droppedQueued,
      lastReport: last
        ? {
            id: last.id,
            createdAt: last.createdAt,
            nightStart: last.night.start,
            nightEnd: last.night.end,
          }
        : null,
      devClock: s.devClock,
      criticalAlertsMode: this.o.criticalAlertsMode ?? 'on',
      criticalAlerts: this.state.recentAlerts
        .filter((a) => now.getTime() - Date.parse(a.at) <= RECENT_ALERT_MS)
        .slice(0, 10),
    }
  }

  /** 時間顯示（PAO_NIGHT_TZ） */
  private fmt(iso: string | null | undefined): string {
    return formatTimeInZone(iso, this.o.settings.timeZone) ?? '?'
  }

  reports(): MorningReport[] {
    return [...this.state.reports]
  }

  /* ───────── 定期檢查 ───────── */

  /** 換時段、自動恢復都在這裡（依序執行）；定期跑，也可以手動呼叫（測試、開發用時鐘） */
  tick(): Promise<void> {
    const next = this.chain.then(() => this.tickOnce())
    this.chain = next.catch((err: unknown) => this.log('error', `夜間模式檢查失敗：${String(err)}`))
    return next
  }

  private async tickOnce(): Promise<void> {
    const now = this.now()
    const cur = this.state.currentNight
    if (cur && (now.getTime() >= Date.parse(cur.end) || !this.o.settings.enabled)) {
      await this.endNight(now)
    }
    if (this.isNightNow() && !this.state.currentNight) await this.beginNight(now)
    if (this.state.currentNight) await this.handlePause(now)
    this.publishIfChanged()
  }

  /**
   * 換時段、排好／取消自動恢復、新晨報、重大失敗：發 night_mode.updated（畫面馬上重讀，不用等 30 秒輪詢）
   */
  private publishIfChanged(): void {
    const mode = this.isNightNow() ? 'night' : 'day'
    const sched = this.state.scheduledResume?.at ?? null
    const sig = JSON.stringify([
      mode,
      sched,
      this.state.noAutoResume?.pauseAt ?? null,
      this.state.reports[0]?.id ?? null,
      this.state.recentAlerts[0]?.id ?? null,
      this.state.currentNight?.start ?? null,
    ])
    if (sig === this.lastPublished) return
    this.lastPublished = sig
    this.o.bus.publish({
      type: 'night_mode.updated',
      mode,
      scheduledResumeAt: sched,
      at: this.now().toISOString(),
    })
  }

  private async beginNight(now: Date): Promise<void> {
    const w = nightWindowAt(now, this.o.settings)
    if (!w) return
    this.state.currentNight = {
      start: w.start.toISOString(),
      end: w.end.toISOString(),
      beganAt: now.toISOString(),
    }
    this.state.events = []
    this.state.queued = []
    this.state.droppedQueued = 0
    this.state.alerts = []
    this.state.scheduledResume = null
    this.state.noAutoResume = null
    this.addEvent(now, 'night-start', `夜間自動模式開始（到 ${this.fmt(w.end.toISOString())}）`)
    this.log('info', `夜間自動模式開始：${w.start.toISOString()}～${w.end.toISOString()}`)
    await this.save()
  }

  private async endNight(now: Date): Promise<void> {
    const night = this.state.currentNight
    if (!night) return
    if (this.state.scheduledResume) {
      this.addEvent(
        now,
        'auto-resume-cancelled',
        `夜間結束，取消原本 ${this.fmt(this.state.scheduledResume.at)} 的自動恢復，照白天規則等你恢復`,
      )
      this.state.scheduledResume = null
    }
    this.state.noAutoResume = null
    this.addEvent(now, 'night-end', '夜間自動模式結束，換回白天規則')
    // 換回白天規則：5 小時額度剩 ≤ 暫停線就暫停（夜間開始、還在跑的工作先跑完）
    try {
      await this.o.manager.checkQuota()
    } catch (err) {
      this.log('error', `夜間結束時查額度失敗：${String(err)}`)
    }
    let inbox: InboxResponse | null
    try {
      inbox = (await this.o.flow?.inbox()) ?? null
    } catch {
      inbox = null
    }
    const sender = this.o.sender?.() ?? null
    const report = buildMorningReport({
      id: this.o.newReportId?.() ?? `mr-${night.end.replace(/[^0-9]/g, '').slice(0, 12)}`,
      night: { start: night.start, end: night.end },
      now,
      runs: this.o.manager.listRuns(),
      cases: this.o.flow?.allCases() ?? [],
      inbox,
      events: [...this.state.events],
      queued: [...this.state.queued],
      alerts: [...this.state.alerts],
      timeZone: this.o.settings.timeZone,
      companyName: this.o.companyName ?? (() => null),
      webBaseUrl: this.o.webBaseUrl,
      telegram: { status: sender ? 'failed' : 'disabled', error: null },
    })
    // 先結束夜間（之後的通知照常送），再送晨報：晨報只送一次
    this.state.currentNight = null
    this.state.events = []
    this.state.queued = []
    this.state.droppedQueued = 0
    this.state.alerts = []
    this.state.reports = [report, ...this.state.reports].slice(0, KEEP_REPORTS)
    await this.save()
    if (sender) {
      try {
        const res = await sender.sendMorningReport(report.text)
        report.telegram = { status: res.ok ? 'sent' : 'failed', error: res.error }
      } catch (err) {
        report.telegram = { status: 'failed', error: String(err) }
      }
      await this.save()
    }
    this.log('info', `夜間自動模式結束，晨報 ${report.id}（Telegram：${report.telegram.status}）`)
  }

  /** 夜間：看額度暫停要不要、什麼時候自動恢復 */
  private async handlePause(now: Date): Promise<void> {
    const night = this.state.currentNight
    if (!night) return
    const pause = this.o.manager.quotaStatus().paused
    if (!pause) {
      if (this.state.scheduledResume || this.state.noAutoResume) {
        this.state.scheduledResume = null
        this.state.noAutoResume = null
        await this.save()
      }
      return
    }
    const sched = this.state.scheduledResume
    if (sched && sched.pauseAt === pause.at) {
      if (now.getTime() >= Date.parse(sched.at)) await this.attemptResume(now, pause, sched.basis)
      return
    }
    if (this.state.noAutoResume?.pauseAt === pause.at) return
    await this.decide(now, pause)
  }

  private async decide(now: Date, pause: QuotaPause): Promise<void> {
    const night = this.state.currentNight
    if (!night) return
    const endMs = Date.parse(night.end)
    const otherWindows = pause.windows.filter((w) => w !== 'fiveHour')
    const otherHard = (pause.hardLimit ?? []).filter((id) => id !== 'fiveHour')
    if (otherWindows.length > 0 || otherHard.length > 0) {
      const what = [...new Set([...otherWindows, ...otherHard])].map(quotaWindowLabel).join('、')
      return this.setNoAutoResume(
        now,
        pause,
        `${what}到暫停線或已達上限，夜間不會自動恢復，要你按「恢復」`,
      )
    }
    const snap = this.o.manager.quotaStatus().snapshot
    const night5h = quotaProblems(snap, this.o.pauseAtPercent, { fiveHourHardOnly: true })
    if (!hasQuotaProblem(night5h)) {
      // 例如白天因 5 小時剩 ≤ 20% 暫停、到了 23:00；或已經過了重置時間：夜間規則下可以馬上恢復
      return this.schedule(now, pause, now, 'night-start', null)
    }
    const resetsAt = snap?.fiveHour?.resetsAt ?? pause.snapshot.fiveHour?.resetsAt ?? null
    if (resetsAt) {
      const at = new Date(Date.parse(resetsAt) + RESUME_AFTER_RESET_MS)
      if (at.getTime() >= endMs) {
        return this.setNoAutoResume(
          now,
          pause,
          `5 小時額度 ${this.fmt(resetsAt)} 才重置，在夜間結束之後，不自動恢復（白天照平常規則等你恢復）`,
        )
      }
      return this.schedule(now, pause, at, 'resetsAt', resetsAt)
    }
    return this.scheduleUnknown(now, pause, 'unknown')
  }

  /** 不知道重置時間：15 分鐘後試，而且離上次這樣恢復至少 30 分鐘 */
  private async scheduleUnknown(
    now: Date,
    pause: QuotaPause,
    basis: 'unknown' | 'retry',
  ): Promise<void> {
    const night = this.state.currentNight
    if (!night) return
    const last = this.state.lastUnknownAutoResumeAt
    const at = new Date(
      Math.max(
        now.getTime() + UNKNOWN_RESET_RETRY_MS,
        last ? Date.parse(last) + UNKNOWN_RESET_MIN_GAP_MS : 0,
      ),
    )
    if (at.getTime() >= Date.parse(night.end)) {
      return this.setNoAutoResume(
        now,
        pause,
        '5 小時額度還沒恢復、下一次可以試的時間已經在夜間結束之後，不自動恢復（白天照平常規則等你恢復）',
      )
    }
    const resetsAt = pause.snapshot.fiveHour?.resetsAt ?? null
    return this.schedule(now, pause, at, basis, resetsAt)
  }

  private async schedule(
    now: Date,
    pause: QuotaPause,
    at: Date,
    basis: 'resetsAt' | 'unknown' | 'retry' | 'night-start',
    resetsAt: string | null,
  ): Promise<void> {
    this.state.scheduledResume = {
      at: at.toISOString(),
      pauseAt: pause.at,
      basis,
      resetsAt,
      createdAt: now.toISOString(),
    }
    this.state.noAutoResume = null
    const why =
      basis === 'resetsAt'
        ? `5 小時額度 ${this.fmt(resetsAt)} 重置，重置後 60 秒`
        : basis === 'night-start'
          ? '夜間規則下額度夠用'
          : '不知道重置時間，過一陣子再試'
    this.addEvent(
      now,
      'auto-resume-scheduled',
      `排好自動恢復：${this.fmt(at.toISOString())}（${why}）`,
    )
    this.log('info', `夜間自動恢復排在 ${at.toISOString()}（${basis}）`)
    await this.save()
    if (at.getTime() <= now.getTime()) await this.attemptResume(now, pause, basis)
  }

  private async setNoAutoResume(now: Date, pause: QuotaPause, reason: string): Promise<void> {
    this.state.scheduledResume = null
    this.state.noAutoResume = { pauseAt: pause.at, reason, at: now.toISOString() }
    this.addEvent(now, 'no-auto-resume', reason)
    this.log('info', `夜間不自動恢復：${reason}`)
    await this.save()
  }

  private async attemptResume(
    now: Date,
    pause: QuotaPause,
    basis: 'resetsAt' | 'unknown' | 'retry' | 'night-start',
  ): Promise<void> {
    this.autoResuming = true
    try {
      await this.o.manager.resumeAfterQuota('night-auto')
      this.state.scheduledResume = null
      this.state.noAutoResume = null
      if (basis === 'unknown' || basis === 'retry') {
        this.state.lastUnknownAutoResumeAt = now.toISOString()
      }
      this.addEvent(now, 'auto-resumed', '夜間自動恢復，繼續排隊中與沒做完的工作')
      await this.save()
    } catch (err) {
      const e = err as { code?: string; message?: string }
      if (e.code === 'QUOTA_NOT_PAUSED') {
        this.state.scheduledResume = null
        await this.save()
        return
      }
      this.addEvent(
        now,
        'auto-resume-failed',
        `自動恢復沒成功：${e.message ?? String(err)}；15 分鐘後再試`,
      )
      this.log('warn', `夜間自動恢復沒成功：${e.message ?? String(err)}`)
      await this.scheduleUnknown(now, pause, 'retry')
    } finally {
      this.autoResuming = false
    }
  }

  /* ───────── 平台事件 ───────── */

  private onEvent(e: PlatformEvent): void {
    if (e.type === 'alert.critical') {
      this.recordAlert(e.alert)
      return
    }
    if (e.type === 'quota.paused' && this.state.currentNight) {
      this.addEvent(this.now(), 'paused', e.pause.reason)
      void this.tick()
    }
    if (e.type === 'quota.resumed' && this.state.currentNight && !this.autoResuming) {
      this.addEvent(this.now(), 'resumed-by-user', '你按了恢復')
      this.state.scheduledResume = null
      this.state.noAutoResume = null
      void this.save()
    }
    if (!this.deferNotifications()) return
    const at = this.now().toISOString()
    switch (e.type) {
      case 'question.opened':
        this.queue({
          at,
          kind: 'question',
          companyId: e.question.companyId,
          caseId: e.question.caseId,
          itemId: e.question.id,
          text: e.question.text.slice(0, 4000),
        })
        break
      case 'gate.opened':
        this.queue({
          at,
          kind: 'gate',
          companyId: e.gate.companyId,
          caseId: e.gate.caseId,
          itemId: e.gate.id,
          text: `確認關卡：${e.gate.kind}`,
        })
        break
      case 'reminder.due':
        this.queue({
          at,
          kind: 'reminder',
          companyId: e.companyId,
          caseId: e.caseId,
          itemId: e.itemId,
          text: e.text.slice(0, 4000),
        })
        break
      case 'schedule.late':
        this.queue({
          at,
          kind: 'schedule-late',
          companyId: e.companyId,
          caseId: e.caseId,
          itemId: e.workItemId,
          text: e.text.slice(0, 4000),
        })
        break
      case 'quota.paused':
        this.queue({
          at,
          kind: 'quota-paused',
          companyId: null,
          caseId: null,
          itemId: null,
          text: e.pause.reason.slice(0, 4000),
        })
        break
      case 'quota.resumed':
        this.queue({
          at,
          kind: 'quota-resumed',
          companyId: null,
          caseId: null,
          itemId: null,
          text: '額度暫停解除',
        })
        break
      default:
        break
    }
  }

  /** 重大失敗：網頁橫幅用的最近清單；夜間另外記進晨報 */
  private recordAlert(a: CriticalAlert): void {
    this.state.recentAlerts = [a, ...this.state.recentAlerts].slice(0, KEEP_RECENT_ALERTS)
    if (this.state.currentNight && this.state.alerts.length < MAX_NIGHT_ALERTS) {
      this.state.alerts.push(a)
    }
    void this.save()
  }

  private queue(n: z.infer<typeof nightQueuedNotificationSchema>): void {
    if (this.state.queued.length >= MAX_QUEUED) this.state.droppedQueued++
    else this.state.queued.push(n)
    void this.save()
  }

  private addEvent(now: Date, kind: NightEvent['kind'], text: string): void {
    this.state.events.push({ at: now.toISOString(), kind, text: text.slice(0, 1000) })
    if (this.state.events.length > 200) this.state.events.splice(1, this.state.events.length - 200)
  }

  /* ───────── 存檔 ───────── */

  private async load(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
    let json: unknown
    try {
      json = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch {
      json = null
    }
    const parsed = stateSchema.safeParse(json)
    if (!parsed.success) {
      const backup = `${this.file}.broken-${Date.now()}`
      await rename(this.file, backup)
      this.log('warn', `夜間模式存檔格式不對，已改名成 ${backup}，從空的開始`)
      return
    }
    this.state = parsed.data
  }

  private save(): Promise<void> {
    const snapshot = JSON.stringify(this.state, null, 2)
    const next = this.writing
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true })
        const tmp = `${this.file}.${process.pid}.tmp`
        await writeFile(tmp, `${snapshot}\n`, 'utf8')
        await rename(tmp, this.file)
      })
    this.writing = next.catch((err: unknown) => {
      this.log('error', `寫入夜間模式存檔失敗：${String(err)}`)
      try {
        this.o.onPersistError?.('夜間模式存檔（agent-runtime/night-mode.json）', err)
      } catch {
        // 通知出錯不影響存檔流程
      }
    })
    this.publishIfChanged()
    return this.writing
  }
}
