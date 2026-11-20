import { randomBytes } from 'node:crypto'
import { formatTimeInZone, timeZoneLabel } from '@pixel-ai-office/shared'
import type {
  AgentRun,
  CriticalAlert,
  CriticalAlertKind,
  CriticalAlertMode,
} from '@pixel-ai-office/shared'
import type { EventBus } from '../agents/eventBus.ts'
import type { RunFailureInfo, RunFailureObserver } from '../agents/agentRunManager.ts'

/**
 * 重大失敗通知（docs/12「重大失敗通知」）：
 * - 公司容器掛了／連不到（runner 啟動不了、docker exec 回「容器沒在跑」之類）→ 暫停那家公司
 * - 同一家公司的工作連續失敗（30 分鐘內 3 次，中間沒有成功的）→ 暫停那家公司
 *   （3 次都是 runner 沒回報結果就結束 = runner 一直當掉）
 * - 平台存不了狀態（寫檔失敗）→ 平台繼續跑，下次存檔再試
 *
 * 通知：白天馬上送 Telegram（同一家公司同一種 10 分鐘內只送一次，避免洗版）；
 * 夜間也馬上送（使用者不處理整晚就浪費了），但同一家公司同一種 60 分鐘最多一次；
 * PAO_CRITICAL_ALERTS=morning 時不送 Telegram，只寫進晨報。網頁一律馬上顯示（SSE alert.critical）。
 */

export const KIND_LABEL: Record<CriticalAlertKind, string> = {
  'container-down': '公司容器掛了或連不到',
  'repeated-failures': '工作一直失敗',
  'runner-crash-loop': 'agent runner 一直當掉',
  'persist-failed': '平台存不了狀態',
}

/** docker／容器連不到的錯誤訊息（docker exec 的 stderr、spawn 失敗） */
const CONTAINER_DOWN_PATTERNS = [
  /is not running/i,
  /no such container/i,
  /cannot connect to the docker daemon/i,
  /error during connect/i,
  /docker daemon is not running/i,
  /container .* is (paused|restarting)/i,
  /spawn \S*docker\S* ENOENT/i,
  /pipe\/docker_engine/i,
]

export function looksLikeContainerDown(text: string): boolean {
  return CONTAINER_DOWN_PATTERNS.some((re) => re.test(text))
}

export interface CriticalAlertSettings {
  mode: CriticalAlertMode
  /** 同一家公司連續失敗幾次算重大失敗（預設 3） */
  failureThreshold: number
  /** 在多久之內（預設 30 分鐘） */
  failureWindowMs: number
  /** 夜間：同一家公司同一種多久最多送一次（預設 60 分鐘） */
  nightDedupeMs: number
  /** 白天：同一家公司同一種多久最多送一次（預設 10 分鐘，避免洗版） */
  dayDedupeMs: number
}

export const DEFAULT_CRITICAL_ALERT_SETTINGS: CriticalAlertSettings = {
  mode: 'on',
  failureThreshold: 3,
  failureWindowMs: 30 * 60_000,
  nightDedupeMs: 60 * 60_000,
  dayDedupeMs: 10 * 60_000,
}

/** 送 Telegram（機器人）；沒開 Telegram 時是 null */
export interface CriticalAlertSender {
  sendCriticalAlert(text: string): Promise<{ ok: boolean; error: string | null }>
}

/** 暫停公司的結果：paused = 這次暫停了；already = 本來就暫停／封存；失敗回錯誤訊息 */
export type PauseCompanyResult = 'paused' | 'already' | { error: string }

export interface CriticalAlertMonitorOptions {
  settings?: Partial<CriticalAlertSettings>
  bus: EventBus
  /** 現在是不是夜間（夜間模式控制器） */
  isNight: () => boolean
  sender?: () => CriticalAlertSender | null
  /** 暫停公司（CompanyService.act(id, 'pause')）；不給就不暫停 */
  pauseCompany?: (companyId: string) => Promise<PauseCompanyResult>
  companyName?: (id: string) => string | null
  /** 訊息裡的時間用哪個時區（PAO_NIGHT_TZ） */
  timeZone: string
  webBaseUrl: string
  now?: () => Date
  log?: (level: 'info' | 'warn' | 'error', message: string, data?: object) => void
  newId?: () => string
}

interface FailureMark {
  at: number
  runId: string
  crash: boolean
}

export class CriticalAlertMonitor implements RunFailureObserver {
  private readonly o: CriticalAlertMonitorOptions
  readonly settings: CriticalAlertSettings
  private readonly now: () => Date
  private readonly log: NonNullable<CriticalAlertMonitorOptions['log']>
  /** 各公司最近連續失敗的工作（有成功就清掉） */
  private readonly failures = new Map<string, FailureMark[]>()
  /** 上次送 Telegram 的時間（公司＋種類） */
  private readonly lastSent = new Map<string, number>()
  /** 存檔失敗上次處理的時間（檔案） */
  private readonly lastPersist = new Map<string, number>()
  private chain: Promise<unknown> = Promise.resolve()

  constructor(options: CriticalAlertMonitorOptions) {
    this.o = options
    this.settings = { ...DEFAULT_CRITICAL_ALERT_SETTINGS, ...options.settings }
    this.now = options.now ?? (() => new Date())
    this.log = options.log ?? (() => {})
  }

  /** 等排著的處理做完（測試用） */
  async idle(): Promise<void> {
    for (let i = 0; i < 5; i++) await this.chain.catch(() => undefined)
  }

  /* ───────── 偵測（AgentRunManager 呼叫） ───────── */

  runSucceeded(run: AgentRun): void {
    this.failures.delete(run.companyId)
  }

  runFailed(run: AgentRun, info: RunFailureInfo): void {
    const company = run.companyId
    if (info.cause === 'launch' || looksLikeContainerDown(info.detail)) {
      this.failures.delete(company)
      this.enqueue('container-down', company, [run.id], (name) => {
        const what =
          info.cause === 'launch'
            ? `runner 啟動不了：${clip(info.detail, 200)}`
            : `連不到公司容器：${clip(info.detail, 200)}`
        return `${name}的工作 ${run.id} 失敗，${what}`
      })
      return
    }
    const t = this.now().getTime()
    const marks = (this.failures.get(company) ?? []).filter(
      (m) => t - m.at <= this.settings.failureWindowMs,
    )
    marks.push({ at: t, runId: run.id, crash: info.cause === 'crash' })
    if (marks.length < this.settings.failureThreshold) {
      this.failures.set(company, marks)
      return
    }
    this.failures.delete(company)
    const crash = marks.every((m) => m.crash)
    const minutes = Math.max(1, Math.round((t - (marks[0]?.at ?? t)) / 60_000))
    this.enqueue(
      crash ? 'runner-crash-loop' : 'repeated-failures',
      company,
      marks.map((m) => m.runId),
      (name) =>
        crash
          ? `${name}的 agent runner ${minutes} 分鐘內連續 ${marks.length} 次沒有回報結果就結束（最後一次：${clip(info.detail, 200)}）`
          : `${name}的工作 ${minutes} 分鐘內連續失敗 ${marks.length} 次（最後一次：${clip(info.detail, 200)}）`,
    )
  }

  persistFailed(what: string, err: unknown): void {
    // 存檔失敗通常會一直失敗；記錄通知本身也要存檔（又會失敗），所以同一個檔在去重時間內只處理一次
    const t = this.now().getTime()
    const gap = this.o.isNight() ? this.settings.nightDedupeMs : this.settings.dayDedupeMs
    const last = this.lastPersist.get(what)
    if (last !== undefined && t - last < gap) return
    this.lastPersist.set(what, t)
    const msg = err instanceof Error ? err.message : String(err)
    this.enqueue('persist-failed', null, [], () => `寫不進${what}：${clip(msg, 200)}`)
  }

  /* ───────── 處理 ───────── */

  private enqueue(
    kind: CriticalAlertKind,
    companyId: string | null,
    runIds: string[],
    reason: (companyName: string) => string,
  ): void {
    // 時間與白天／夜間用發現的當下（處理是依序排著做的）
    const at = this.now()
    const night = this.o.isNight()
    const next = this.chain.then(() => this.handle(at, night, kind, companyId, runIds, reason))
    this.chain = next.catch((err: unknown) => this.log('error', `重大失敗通知出錯：${String(err)}`))
  }

  private async handle(
    at: Date,
    night: boolean,
    kind: CriticalAlertKind,
    companyId: string | null,
    runIds: string[],
    reason: (companyName: string) => string,
  ): Promise<CriticalAlert> {
    const companyName = companyId ? (this.o.companyName?.(companyId) ?? companyId) : null
    const action = await this.act(kind, companyId)
    const key = `${companyId ?? '(平台)'}|${kind}`
    const sender = this.o.sender?.() ?? null
    let delivery: CriticalAlert['delivery']
    if (this.settings.mode === 'morning') delivery = 'morning-only'
    else if (!sender) delivery = 'telegram-off'
    else {
      const gap = night ? this.settings.nightDedupeMs : this.settings.dayDedupeMs
      const last = this.lastSent.get(key)
      delivery = last !== undefined && at.getTime() - last < gap ? 'deduped' : 'telegram'
    }
    const alert: CriticalAlert = {
      id: this.o.newId?.() ?? `al-${at.getTime().toString(36)}-${randomBytes(3).toString('hex')}`,
      at: at.toISOString(),
      kind,
      companyId,
      companyName,
      reason: clip(reason(companyName ? `公司「${companyName}」` : '平台'), 1000),
      action: clip(action, 500),
      runIds,
      night,
      delivery,
    }
    this.log('error', `重大失敗（${KIND_LABEL[kind]}）：${alert.reason}；${alert.action}`, {
      delivery,
    })
    this.o.bus.publish({ type: 'alert.critical', alert })
    if (delivery === 'telegram' && sender) {
      this.lastSent.set(key, at.getTime())
      try {
        const res = await sender.sendCriticalAlert(
          formatCriticalAlert(alert, this.o.timeZone, this.o.webBaseUrl),
        )
        if (!res.ok) this.log('warn', `重大失敗通知送不出去：${res.error ?? '不知道原因'}`)
      } catch (err) {
        this.log('warn', `重大失敗通知送不出去：${String(err)}`)
      }
    }
    return alert
  }

  /** 平台的處理：容器掛了、一直失敗 → 暫停那家公司（不再浪費名額與額度）；存不了檔 → 繼續跑 */
  private async act(kind: CriticalAlertKind, companyId: string | null): Promise<string> {
    if (kind === 'persist-failed' || !companyId) {
      return '平台繼續跑，狀態先留在記憶體，下次存檔會再試；請檢查硬碟空間與資料夾權限（平台重開前沒存到的會不見）'
    }
    const after =
      kind === 'container-down'
        ? '確認 Docker Desktop 與公司容器有開，再到公司頁按「恢復」'
        : '看工作紀錄找原因，修好後到公司頁按「恢復」'
    if (!this.o.pauseCompany) return `沒有自動暫停；${after}`
    try {
      const res = await this.o.pauseCompany(companyId)
      if (res === 'paused') return `已暫停這家公司（其他公司照常跑）；${after}`
      if (res === 'already') return `這家公司本來就已暫停；${after}`
      return `想暫停這家公司但沒成功（${clip(res.error, 150)}）；${after}`
    } catch (err) {
      return `想暫停這家公司但沒成功（${clip(String(err), 150)}）；${after}`
    }
  }
}

/** Telegram 訊息 */
export function formatCriticalAlert(
  a: CriticalAlert,
  timeZone: string,
  webBaseUrl: string,
): string {
  const lines = [
    `🚨 重大失敗：${KIND_LABEL[a.kind]}${a.companyName ? `（${a.companyName}）` : ''}`,
    `時間：${formatTimeInZone(a.at, timeZone) ?? '?'}（${timeZoneLabel(timeZone)}）`,
    `原因：${a.reason}`,
    `平台處理：${a.action}`,
  ]
  if (a.night) {
    lines.push('（夜間：同一家公司同一種問題 60 分鐘內只通知一次；其他事照樣等晨報）')
  }
  lines.push(`${webBaseUrl}/agents`)
  return lines.join('\n')
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}
