import type {
  CaseGate,
  CaseQuestion,
  FlowCase,
  InboxResponse,
  PlatformEvent,
} from '@pixel-ai-office/shared'
import type { EventBus } from '../agents/eventBus.ts'
import type { TelegramSettings } from '../config.ts'
import type { FlowDirectory } from '../flow/flowDirectory.ts'
import type { FlowEngine } from '../flow/flowEngine.ts'
import { TelegramApi, TelegramApiError, defaultSleep } from './botApi.ts'
import type {
  ForceReplyMarkup,
  InlineKeyboardMarkup,
  TgCallbackQuery,
  TgMessage,
  TgUpdate,
} from './botApi.ts'
import {
  HELP_TEXT,
  button,
  clip,
  cleanText,
  formatGate,
  formatQuestion,
  formatQuotaPaused,
  formatQuotaResumed,
  formatScheduleLate,
  questionDepartmentLine,
  questionNumber,
  splitText,
  withResult,
} from './format.ts'
import type { ItemContext, OutMessage } from './format.ts'
import { TelegramStore } from './store.ts'
import type { TelegramItem, TextAction } from './store.ts'

/**
 * Telegram 機器人（#68）：
 * - 出：聽平台事件匯流排，把提問、規劃書／需求變更／結案確認、每日提醒、額度暫停發到 Telegram
 * - 進：getUpdates 長輪詢；按鈕（callback_query）與文字回覆接回對應的公司／部門／題目
 * - 只接受設定裡的使用者本人；其他人一律忽略並記錄（不記內容）
 * - 回答、確認一律呼叫流程引擎原本的方法（跟網頁的 API 同一套），不另寫流程邏輯
 */

/** 機器人會用到的流程引擎方法（跟 /api 用的同一套） */
export type TelegramFlowActions = Pick<
  FlowEngine,
  | 'getCase'
  | 'inbox'
  | 'answerQuestion'
  | 'approvePlan'
  | 'returnPlan'
  | 'approveClose'
  | 'returnClose'
  | 'approveChange'
  | 'declineChange'
  | 'approveSkill'
  | 'rejectSkill'
>

export type TelegramLog = (level: 'info' | 'warn' | 'error', message: string, data?: object) => void

export interface TelegramBotOptions {
  settings: TelegramSettings & { token: string; chatId: number }
  dataDir: string
  engine: TelegramFlowActions
  directory: FlowDirectory
  bus: EventBus
  log?: TelegramLog
  api?: TelegramApi
  now?: () => Date
  /** 測試可換掉（不真的等） */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** false = 不自己開長輪詢（測試用 pollOnce 一次一次拉） */
  poll?: boolean
  /** 輪詢出錯時第一次等幾毫秒（之後加倍，最多 60 秒） */
  pollBackoffMs?: number
  /**
   * 夜間自動模式（docs/12）：回 true 時問題、確認、提醒、額度暫停／恢復先不送
   * （夜間模式自己記下來，09:00 晨報後再補送還開著的問題與確認）。不給 = 一直照常送
   */
  deferOutgoing?: () => boolean
}

export interface TelegramStatus {
  enabled: true
  polling: boolean
  lastPollAt: string | null
  lastError: string | null
  sent: number
  received: number
  ignored: number
}

/** 補文字的提示多久內有效（之後沒回覆對象的文字就不算它的） */
const PENDING_MS = 60 * 60 * 1000
/** 這些錯誤代碼表示已經處理過、不用再處理 */
const ALREADY_DONE = new Set([
  'QUESTION_CLOSED',
  'NO_OPEN_GATE',
  'CASE_FINISHED',
  'CHANGE_REQUEST_NOT_FOUND',
])

interface EngineError {
  code?: string
  message?: string
}

export class TelegramBot {
  private readonly o: TelegramBotOptions
  readonly api: TelegramApi
  readonly store: TelegramStore
  private readonly now: () => Date
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly allowed: Set<number>
  private chain: Promise<unknown> = Promise.resolve()
  private unsubscribe: (() => void) | null = null
  private abort = new AbortController()
  private loop: Promise<void> | null = null
  private stopped = false
  private readonly stats: TelegramStatus = {
    enabled: true,
    polling: false,
    lastPollAt: null,
    lastError: null,
    sent: 0,
    received: 0,
    ignored: 0,
  }

  constructor(options: TelegramBotOptions) {
    this.o = options
    this.now = options.now ?? (() => new Date())
    this.sleep = options.sleep ?? defaultSleep
    this.allowed = new Set(options.settings.allowedUserIds)
    this.api =
      options.api ??
      new TelegramApi({
        baseUrl: options.settings.apiBase,
        token: options.settings.token,
        sleep: this.sleep,
      })
    this.store = new TelegramStore(options.dataDir, (m) => this.log('warn', m))
  }

  /** 所有紀錄都先遮掉 token */
  private log(level: 'info' | 'warn' | 'error', message: string, data?: object): void {
    const safe = this.api.redact(message)
    const d = data ? (JSON.parse(this.api.redact(JSON.stringify(data))) as object) : undefined
    this.o.log?.(level, safe, d)
  }

  status(): TelegramStatus {
    return { ...this.stats }
  }

  async start(): Promise<void> {
    await this.store.load()
    this.unsubscribe = this.o.bus.subscribe((m) => this.onEvent(m.event))
    // 機器人沒開時開出來的問題與確認：補送（已經送過的不重送）；夜間先不送，等晨報
    if (!this.deferred()) await this.serial(() => this.syncOpenItems())
    if (this.o.poll !== false) this.loop = this.pollLoop()
    this.log('info', 'Telegram 機器人已啟動', {
      apiBase: this.o.settings.apiBase,
      allowedUsers: this.allowed.size,
    })
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.unsubscribe?.()
    this.abort.abort()
    await this.loop?.catch(() => undefined)
    await this.chain.catch(() => undefined)
    await this.store.flush()
  }

  /** 等目前排著的事都做完（測試用） */
  async idle(): Promise<void> {
    for (let i = 0; i < 5; i++) await this.chain.catch(() => undefined)
  }

  /** 依序處理（送訊息、處理更新、改存檔都排在同一條） */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn)
    this.chain = next.catch((err: unknown) => {
      this.log('error', `Telegram 處理失敗：${describe(err)}`)
    })
    return next
  }

  /* ───────── 出：平台事件 → Telegram ───────── */

  private deferred(): boolean {
    return this.o.deferOutgoing?.() ?? false
  }

  /**
   * 夜間結束：送晨報，接著補送還開著、還沒送過的問題與確認（帶按鈕，跟平常一樣可以直接回答）。
   * 回傳晨報有沒有送出
   */
  sendMorningReport(text: string): Promise<{ ok: boolean; error: string | null }> {
    return this.serial(async () => {
      const before = this.stats.lastError
      const ids = await this.sendText(text)
      const ok = ids.length > 0
      await this.syncOpenItems()
      return {
        ok,
        error: ok ? null : this.stats.lastError !== before ? this.stats.lastError : '送不出去',
      }
    })
  }

  /**
   * 重大失敗通知（docs/12）：白天、夜間都馬上送（夜間不排著；要不要送、去重由 CriticalAlertMonitor 決定）
   */
  sendCriticalAlert(text: string): Promise<{ ok: boolean; error: string | null }> {
    return this.serial(async () => {
      const before = this.stats.lastError
      const ids = await this.sendText(text)
      const ok = ids.length > 0
      return {
        ok,
        error: ok ? null : this.stats.lastError !== before ? this.stats.lastError : '送不出去',
      }
    })
  }

  private onEvent(e: PlatformEvent): void {
    // 夜間：要找使用者的通知先不送（網頁照常馬上看得到），09:00 晨報一起處理
    if (
      this.deferred() &&
      (e.type === 'question.opened' ||
        e.type === 'gate.opened' ||
        e.type === 'reminder.due' ||
        e.type === 'schedule.late' ||
        e.type === 'quota.paused' ||
        e.type === 'quota.resumed')
    ) {
      return
    }
    switch (e.type) {
      case 'question.opened':
        void this.serial(() => this.sendItem('question', e.question.caseId, e.question.id))
        break
      case 'gate.opened':
        void this.serial(() => this.sendItem('gate', e.gate.caseId, e.gate.id))
        break
      case 'reminder.due':
        void this.serial(() => this.sendItem(e.itemKind, e.caseId, e.itemId, e.count))
        break
      case 'question.updated':
        if (e.question.status !== 'open') {
          const q = e.question
          void this.serial(() => this.finishItem('question', q.id, questionResult(q)))
        }
        break
      case 'gate.resolved': {
        const g = e.gate
        void this.serial(async () => {
          const c = this.caseOrNull(g.caseId)
          await this.finishItem('gate', g.id, gateResult(g, c))
        })
        break
      }
      case 'schedule.late': {
        const ev = e
        void this.serial(async () => {
          const c = this.caseOrNull(ev.caseId)
          const cfg = await this.o.directory.load(ev.companyId).catch(() => null)
          await this.sendText(
            formatScheduleLate(ev, {
              companyName: cfg?.company.name ?? ev.companyId,
              caseTitle: c?.title ?? ev.caseId,
              webBaseUrl: this.web,
            }),
          )
        })
        break
      }
      case 'quota.paused':
        void this.serial(() => this.sendText(formatQuotaPaused(e.pause, this.web)))
        break
      case 'quota.resumed':
        void this.serial(() => this.sendText(formatQuotaResumed(this.web)))
        break
      default:
        break
    }
  }

  private get web(): string {
    return this.o.settings.webBaseUrl
  }

  private caseOrNull(caseId: string): FlowCase | null {
    try {
      return this.o.engine.getCase(caseId)
    } catch {
      return null
    }
  }

  private async context(
    c: FlowCase,
    item: TelegramItem,
  ): Promise<ItemContext & { deptOf: (id: string) => string }> {
    const cfg = await this.o.directory.load(c.companyId).catch(() => null)
    const names = new Map(cfg?.departments.departments.map((d) => [d.id, d.name]) ?? [])
    const deptName = (id: string) => names.get(id) ?? id
    return {
      ref: item.ref,
      companyName: cfg?.company.name ?? c.companyId,
      caseTitle: c.title,
      deptName,
      deptOf: deptName,
      webBaseUrl: this.web,
    }
  }

  /** 找或建一個編號（問題／確認關卡） */
  private ensureItem(kind: 'question' | 'gate', c: FlowCase, id: string): TelegramItem | null {
    if (kind === 'question') {
      const q = c.questions.find((x) => x.id === id)
      if (!q) return null
      return this.store.ensureItem(
        {
          kind,
          id,
          caseId: c.id,
          companyId: c.companyId,
          gateKind: null,
          changeRequestId: null,
          label: clip(q.text, 40),
        },
        this.now().toISOString(),
      )
    }
    const g = c.gates.find((x) => x.id === id)
    if (!g) return null
    return this.store.ensureItem(
      {
        kind,
        id,
        caseId: c.id,
        companyId: c.companyId,
        gateKind: g.kind,
        changeRequestId: g.changeRequestId,
        label: GATE_LABEL[g.kind] ?? g.kind,
      },
      this.now().toISOString(),
    )
  }

  private async render(
    c: FlowCase,
    item: TelegramItem,
    reminderCount?: number,
  ): Promise<OutMessage | null> {
    const ctx = await this.context(c, item)
    const opts = reminderCount ? { reminderCount } : {}
    if (item.kind === 'question') {
      const q = c.questions.find((x) => x.id === item.id)
      if (!q || q.status !== 'open') return null
      return formatQuestion(q, { ...ctx, number: questionNumber(c.questions, q) }, opts)
    }
    const g = c.gates.find((x) => x.id === item.id)
    if (!g || g.status !== 'open') return null
    const h = g.handoffId ? c.handoffs.find((x) => x.id === g.handoffId) : undefined
    return formatGate(g, ctx, { ...opts, ownerDepartmentId: h?.from.departmentId ?? null })
  }

  private async sendItem(
    kind: 'question' | 'gate',
    caseId: string,
    id: string,
    reminderCount?: number,
  ): Promise<void> {
    const c = this.caseOrNull(caseId)
    if (!c) return
    const item = this.ensureItem(kind, c, id)
    if (!item) return
    const out = await this.render(c, item, reminderCount)
    if (!out) return
    const ids = await this.sendText(out.text, out.keyboard)
    for (const mid of ids) this.store.linkMessage(mid, item.ref)
    const last = ids[ids.length - 1]
    // 帶按鈕的訊息、或問題本身：處理完都改成結果（拿掉按鈕）
    if ((out.keyboard || (item.kind === 'question' && !reminderCount)) && last !== undefined) {
      const chunks = splitText(out.text)
      item.keyboards.push({ messageId: last, text: chunks[chunks.length - 1] ?? '' })
    }
    await this.store.save()
  }

  /** 送出（太長就切幾則，按鈕放最後一則）；回傳送出的訊息 id；失敗只記錄不丟錯 */
  private async sendText(
    text: string,
    markup: InlineKeyboardMarkup | ForceReplyMarkup | null = null,
    replyTo?: number,
  ): Promise<number[]> {
    const chunks = splitText(text)
    const ids: number[] = []
    for (let i = 0; i < chunks.length; i++) {
      const params: Record<string, unknown> = {
        chat_id: this.o.settings.chatId,
        text: chunks[i],
        link_preview_options: { is_disabled: true },
      }
      if (i === chunks.length - 1 && markup) params.reply_markup = markup
      if (i === 0 && replyTo !== undefined) {
        params.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true }
      }
      try {
        const m = await this.api.call<TgMessage>('sendMessage', params, {
          signal: this.abort.signal,
        })
        ids.push(m.message_id)
        this.stats.sent++
      } catch (err) {
        this.stats.lastError = describe(err)
        this.log('error', `Telegram 訊息送不出去：${describe(err)}`)
        break
      }
    }
    return ids
  }

  /** 已經處理完：把帶按鈕的訊息改成結果、拿掉按鈕 */
  private async finishItem(kind: 'question' | 'gate', id: string, result: string): Promise<void> {
    const item = this.store.itemById(kind, id)
    if (!item || item.done) return
    item.done = true
    if (this.store.data.pendingAction?.ref === item.ref) this.store.data.pendingAction = null
    for (const k of item.keyboards) {
      try {
        await this.api.call(
          'editMessageText',
          {
            chat_id: this.o.settings.chatId,
            message_id: k.messageId,
            text: withResult(k.text, result),
            link_preview_options: { is_disabled: true },
          },
          { signal: this.abort.signal },
        )
      } catch (err) {
        // 訊息太舊或內容一樣改不了：不影響流程
        this.log('warn', `Telegram 訊息改不了：${describe(err)}`)
      }
    }
    await this.store.save()
  }

  private async syncOpenItems(): Promise<void> {
    let inbox: InboxResponse
    try {
      inbox = await this.o.engine.inbox()
    } catch {
      return
    }
    for (const q of inbox.questions) {
      const known = this.store.itemById('question', q.id)
      if (!known || known.messageIds.length === 0) await this.sendItem('question', q.caseId, q.id)
    }
    for (const g of inbox.gates) {
      const known = this.store.itemById('gate', g.id)
      if (!known || known.messageIds.length === 0) await this.sendItem('gate', g.caseId, g.id)
    }
    // 存檔裡標未完成、但其實已經處理掉的（例如機器人關著時在網頁處理）：改訊息
    for (const item of Object.values(this.store.data.items)) {
      if (item.done) continue
      const c = this.caseOrNull(item.caseId)
      const st = this.itemState(item, c)
      if (st.open) continue
      await this.finishItem(item.kind, item.id, st.result)
    }
  }

  /* ───────── 進：Telegram → 平台 ───────── */

  private async pollLoop(): Promise<void> {
    let backoff = this.o.pollBackoffMs ?? 1000
    this.stats.polling = true
    while (!this.stopped) {
      try {
        await this.pollOnce()
        backoff = this.o.pollBackoffMs ?? 1000
      } catch (err) {
        if (this.stopped) break
        this.stats.lastError = describe(err)
        this.log(
          'warn',
          `Telegram 收訊息失敗，${Math.round(backoff / 1000)} 秒後重試：${describe(err)}`,
        )
        await this.sleep(backoff, this.abort.signal)
        backoff = Math.min(backoff * 2, 60_000)
      }
    }
    this.stats.polling = false
  }

  /** 拉一次 getUpdates 並依序處理；處理完一筆就存 offset */
  async pollOnce(timeoutSec = this.o.settings.pollTimeoutSec): Promise<number> {
    const updates = await this.api.call<TgUpdate[]>(
      'getUpdates',
      {
        offset: this.store.data.offset,
        timeout: timeoutSec,
        allowed_updates: ['message', 'callback_query'],
      },
      { signal: this.abort.signal, maxAttempts: 1, timeoutMs: (timeoutSec + 15) * 1000 },
    )
    this.stats.lastPollAt = this.now().toISOString()
    for (const u of updates) {
      if (u.update_id < this.store.data.offset) continue
      await this.serial(async () => {
        try {
          await this.handleUpdate(u)
        } finally {
          this.store.data.offset = u.update_id + 1
          await this.store.save()
        }
      }).catch(() => undefined)
    }
    return updates.length
  }

  private authorized(userId: number | undefined, chatId: number | undefined): boolean {
    if (userId === undefined || !this.allowed.has(userId)) return false
    if (chatId === undefined) return true
    return chatId === this.o.settings.chatId || this.allowed.has(chatId)
  }

  private reject(kind: string, userId: number | undefined, chatId: number | undefined): void {
    this.stats.ignored++
    // 只記是誰、哪一種，不記內容
    this.log('warn', 'Telegram：收到非授權使用者的訊息，已忽略', {
      updateType: kind,
      userId: userId ?? null,
      chatId: chatId ?? null,
    })
  }

  private async handleUpdate(u: TgUpdate): Promise<void> {
    this.stats.received++
    if (u.callback_query) {
      const cq = u.callback_query
      if (!this.authorized(cq.from.id, cq.message?.chat.id)) {
        return this.reject('callback_query', cq.from.id, cq.message?.chat.id)
      }
      return this.handleCallback(cq)
    }
    const m = u.message
    if (!m) return
    if (m.from?.is_bot || !this.authorized(m.from?.id, m.chat.id)) {
      return this.reject('message', m.from?.id, m.chat.id)
    }
    const text = m.text?.trim()
    if (!text) {
      await this.sendText('目前只看得懂文字訊息。打 /help 看怎麼用。', null, m.message_id)
      return
    }
    const cmd = /^\/([a-z_]+)(?:@\w+)?(?:\s|$)/i.exec(text)?.[1]?.toLowerCase()
    if (cmd) {
      if (cmd === 'list') return this.sendList(m.message_id)
      if (cmd === 'help' || cmd === 'start') {
        await this.sendText(HELP_TEXT, null, m.message_id)
        return
      }
      await this.sendText(`沒有這個指令：/${cmd}\n\n${HELP_TEXT}`, null, m.message_id)
      return
    }
    await this.routeText(m, text)
  }

  /** 一項現在是不是還開著；不是的話結果怎麼寫 */
  private itemState(item: TelegramItem, c: FlowCase | null): { open: boolean; result: string } {
    if (!c) return { open: false, result: '案件已不存在' }
    if (item.kind === 'question') {
      const q = c.questions.find((x) => x.id === item.id)
      if (!q) return { open: false, result: '找不到這題' }
      return { open: q.status === 'open', result: questionResult(q) }
    }
    const g = c.gates.find((x) => x.id === item.id)
    if (!g) return { open: false, result: '找不到這個確認' }
    return { open: g.status === 'open', result: gateResult(g, c) }
  }

  private async handleCallback(cq: TgCallbackQuery): Promise<void> {
    const [action = '', refStr = '', argStr] = (cq.data ?? '').split(':')
    const ref = Number(refStr)
    const item = Number.isInteger(ref) ? this.store.itemByRef(ref) : undefined
    if (!item) {
      await this.answerCallback(cq, '找不到這一項（可能是很舊的訊息）')
      return
    }
    const c = this.caseOrNull(item.caseId)
    const st = this.itemState(item, c)
    if (!st.open || !c) {
      await this.answerCallback(cq, '已經回過了')
      await this.finishItem(item.kind, item.id, st.result)
      return
    }
    const arg = argStr === undefined ? NaN : Number(argStr)
    try {
      switch (action) {
        case 'qc': {
          const q = c.questions.find((x) => x.id === item.id)
          const choice = q?.choices[arg]
          if (!q || !choice) return this.answerCallback(cq, '沒有這個選項')
          if (choice.id === 'instruct') {
            await this.answerCallback(cq, '請寫指示')
            return this.promptText(item, 'instruct', '請寫要給部門的指示')
          }
          await this.o.engine.answerQuestion(q.id, {
            choice: choice.id,
            ...(choice.agentId ? { agentId: choice.agentId } : {}),
          })
          return this.answerCallback(cq, `已選「${choice.label}」`)
        }
        case 'po': {
          const g = c.gates.find((x) => x.id === item.id)
          const opt = g?.options[arg]
          if (!g || !opt) return this.answerCallback(cq, '沒有這個方案')
          await this.o.engine.approvePlan(c.id, { optionId: opt.id })
          return this.answerCallback(cq, `已確認：${opt.title}`)
        }
        case 'aa': {
          const g = c.gates.find((x) => x.id === item.id)
          if (!g || g.kind !== 'architecture') return this.answerCallback(cq, '找不到架構文件')
          await this.o.engine.approvePlan(c.id, {})
          return this.answerCallback(cq, '已核准架構文件')
        }
        case 'pr': {
          const g = c.gates.find((x) => x.id === item.id)
          await this.answerCallback(cq, '請寫哪裡要改')
          return this.promptText(
            item,
            'plan-return',
            g?.kind === 'architecture'
              ? '請寫架構文件哪裡要改（會退回架構師重做，改好再給你核准）'
              : '請寫規劃書哪裡要改（會退回規劃部門重做）',
          )
        }
        case 'ca':
        case 'cd': {
          if (!item.changeRequestId) return this.answerCallback(cq, '找不到變更單')
          if (action === 'ca') await this.o.engine.approveChange(item.changeRequestId, {})
          else await this.o.engine.declineChange(item.changeRequestId, {})
          return this.answerCallback(cq, action === 'ca' ? '已同意變更' : '已不同意變更')
        }
        case 'sa':
        case 'sj': {
          const g = c.gates.find((x) => x.id === item.id)
          if (!g || g.kind !== 'skill' || !g.skillId) return this.answerCallback(cq, '找不到技能')
          const body = g.skillVersion ? { version: g.skillVersion } : {}
          if (action === 'sa') await this.o.engine.approveSkill(g.skillId, body)
          else await this.o.engine.rejectSkill(g.skillId, body)
          return this.answerCallback(cq, action === 'sa' ? '已同意技能' : '已不同意技能')
        }
        case 'ce':
          await this.o.engine.approveClose(c.id)
          return this.answerCallback(cq, '已結案')
        case 'cr':
          await this.answerCallback(cq, '請寫哪裡不對')
          return this.promptText(item, 'close-return', '請寫試用時哪裡不對（會開新工作單給開發）')
        case 'pk': {
          const pending = this.store.data.pendingText
          this.store.data.pendingText = null
          await this.store.save()
          if (!pending) return this.answerCallback(cq, '剛才的文字已經處理過了')
          await this.answerCallback(cq, `回答 #${item.ref}`)
          return this.applyText(
            item,
            this.defaultAction(item),
            pending.text,
            cq.message?.message_id,
          )
        }
        default:
          return this.answerCallback(cq, '看不懂這個按鈕')
      }
    } catch (err) {
      const e = err as EngineError
      if (e.code && ALREADY_DONE.has(e.code)) {
        await this.answerCallback(cq, '已經回過了')
        const again = this.itemState(item, this.caseOrNull(item.caseId))
        await this.finishItem(item.kind, item.id, again.result)
        return
      }
      await this.answerCallback(cq, '沒辦法處理')
      await this.sendText(`沒辦法處理 #${item.ref}：${describe(err)}`, null, cq.message?.message_id)
    }
  }

  private async answerCallback(cq: TgCallbackQuery, text: string): Promise<void> {
    try {
      await this.api.call(
        'answerCallbackQuery',
        { callback_query_id: cq.id, text: clip(text, 190) },
        { signal: this.abort.signal },
      )
    } catch (err) {
      this.log('warn', `Telegram 按鈕回應失敗：${describe(err)}`)
    }
  }

  /** 要使用者補一段文字：送出強制回覆的提示，記住是哪一項、什麼動作 */
  private async promptText(item: TelegramItem, action: TextAction, what: string): Promise<void> {
    const markup: ForceReplyMarkup = { force_reply: true, input_field_placeholder: clip(what, 60) }
    const ids = await this.sendText(`#${item.ref} ${item.label}\n${what}（回覆這則訊息）`, markup)
    for (const id of ids) this.store.linkMessage(id, item.ref, action)
    this.store.data.pendingAction = { ref: item.ref, action, at: this.now().toISOString() }
    await this.store.save()
  }

  private defaultAction(item: TelegramItem): TextAction | null {
    return item.kind === 'question' ? 'answer' : null
  }

  private async routeText(m: TgMessage, text: string): Promise<void> {
    // 1. 回覆某則 bot 訊息 → 那一項
    const replyId = m.reply_to_message?.message_id
    const link = replyId !== undefined ? this.store.messageLink(replyId) : undefined
    if (link) {
      const item = this.store.itemByRef(link.ref)
      if (item)
        return this.applyText(item, link.action ?? this.defaultAction(item), text, m.message_id)
    }
    // 2. 「#編號 內容」
    const explicit = /^#(\d+)\s+([\s\S]+)$/.exec(text)
    if (explicit) {
      const item = this.store.itemByRef(Number(explicit[1]))
      if (!item) {
        await this.sendText(
          `沒有 #${explicit[1]} 這一項。打 /list 看待你處理的事。`,
          null,
          m.message_id,
        )
        return
      }
      const pa = this.store.data.pendingAction
      const action = pa && pa.ref === item.ref ? pa.action : this.defaultAction(item)
      return this.applyText(item, action, (explicit[2] ?? '').trim(), m.message_id)
    }
    // 3. 剛按了「退回」之類的按鈕 → 這段文字就是原因
    const pa = this.store.data.pendingAction
    if (pa && this.now().getTime() - Date.parse(pa.at) < PENDING_MS) {
      const item = this.store.itemByRef(pa.ref)
      if (item) return this.applyText(item, pa.action, text, m.message_id)
    }
    // 4. 沒指定：只有一題在等就是它；好幾題就問是哪一題
    const inbox = await this.o.engine.inbox()
    const open = inbox.questions
    if (open.length === 1) {
      const q = open[0] as CaseQuestion
      const c = this.caseOrNull(q.caseId)
      const item = c ? this.ensureItem('question', c, q.id) : null
      if (item) return this.applyText(item, 'answer', text, m.message_id)
    }
    if (open.length === 0) {
      const extra =
        inbox.gates.length > 0 ? `\n有 ${inbox.gates.length} 個確認在等你按按鈕，打 /list 看。` : ''
      await this.sendText(`目前沒有等你回答的問題，這段文字沒有送出。${extra}`, null, m.message_id)
      return
    }
    this.store.data.pendingText = { text, at: this.now().toISOString() }
    const lines = [`現在有 ${open.length} 題在等你，這段要回答哪一題？`, '']
    const rows: InlineKeyboardMarkup['inline_keyboard'] = []
    for (const q of open) {
      const c = this.caseOrNull(q.caseId)
      const item = c ? this.ensureItem('question', c, q.id) : null
      if (!c || !item) continue
      const ctx = await this.context(c, item)
      lines.push(
        `#${item.ref} ${cleanText(q.companyName)}／${questionDepartmentLine(q, ctx.deptName).replace(/^部門：/, '')}／第 ${questionNumber(c.questions, q)} 題：${clip(q.text, 60)}`,
      )
      rows.push([button(`#${item.ref} ${clip(q.text, 30)}`, `pk:${item.ref}`)])
    }
    lines.push('')
    lines.push('按下面的按鈕選；或回覆那題的原訊息、或打「#編號 回答內容」。')
    await this.store.save()
    await this.sendText(lines.join('\n'), { inline_keyboard: rows }, m.message_id)
  }

  /** 把一段文字交給流程引擎（回答／文字指示／退回原因） */
  private async applyText(
    item: TelegramItem,
    action: TextAction | null,
    text: string,
    replyTo?: number,
  ): Promise<void> {
    const c = this.caseOrNull(item.caseId)
    const st = this.itemState(item, c)
    if (!st.open || !c) {
      await this.sendText(`#${item.ref} 已經回過了（${st.result}）`, null, replyTo)
      await this.finishItem(item.kind, item.id, st.result)
      return
    }
    if (!action) {
      await this.sendText(
        `#${item.ref} ${item.label}要按原訊息下面的按鈕；要退回或不結案，先按那個按鈕再寫原因。`,
        null,
        replyTo,
      )
      return
    }
    try {
      if (action === 'answer') await this.o.engine.answerQuestion(item.id, { answer: text })
      else if (action === 'instruct') {
        await this.o.engine.answerQuestion(item.id, { choice: 'instruct', answer: text })
      } else if (action === 'plan-return') await this.o.engine.returnPlan(c.id, { comment: text })
      else await this.o.engine.returnClose(c.id, { comment: text })
    } catch (err) {
      const e = err as EngineError
      if (e.code && ALREADY_DONE.has(e.code)) {
        await this.sendText(`#${item.ref} 已經回過了`, null, replyTo)
        return
      }
      await this.sendText(`沒辦法處理 #${item.ref}：${describe(err)}`, null, replyTo)
      return
    }
    if (this.store.data.pendingAction?.ref === item.ref) this.store.data.pendingAction = null
    await this.store.save()
    const done =
      action === 'plan-return'
        ? `已退回${c.gates.find((x) => x.id === item.id)?.kind === 'architecture' ? '架構文件' : '規劃書'}`
        : action === 'close-return'
          ? '已送出，還不結案'
          : '已送出回答'
    await this.sendText(`收到，#${item.ref} ${done}。`, null, replyTo)
  }

  private async sendList(replyTo: number): Promise<void> {
    const inbox = await this.o.engine.inbox()
    if (inbox.questions.length === 0 && inbox.gates.length === 0) {
      await this.sendText('目前沒有待你處理的事。', null, replyTo)
      return
    }
    const lines = ['待你處理：', '']
    for (const q of inbox.questions) {
      const c = this.caseOrNull(q.caseId)
      const item = c ? this.ensureItem('question', c, q.id) : null
      if (!c || !item) continue
      const ctx = await this.context(c, item)
      lines.push(
        `#${item.ref} 問題｜${cleanText(q.companyName)}｜${questionDepartmentLine(q, ctx.deptName).replace(/^部門：/, '')}｜第 ${questionNumber(c.questions, q)} 題：${clip(q.text, 80)}`,
      )
    }
    for (const g of inbox.gates) {
      const c = this.caseOrNull(g.caseId)
      const item = c ? this.ensureItem('gate', c, g.id) : null
      if (!c || !item) continue
      lines.push(
        `#${item.ref} ${GATE_LABEL[g.kind] ?? g.kind}｜${cleanText(g.companyName)}｜案件：${clip(g.caseTitle, 40)}`,
      )
    }
    lines.push('')
    lines.push('回答：回覆原訊息，或打「#編號 回答內容」。確認：按原訊息的按鈕。')
    lines.push(`網頁：${this.web}/cases`)
    await this.store.save()
    await this.sendText(lines.join('\n'), null, replyTo)
  }
}

const GATE_LABEL: Record<string, string> = {
  plan: '規劃書確認',
  architecture: '架構文件核准',
  close: '結案確認',
  change: '需求變更確認',
  skill: '外來技能確認',
}

function questionResult(q: CaseQuestion): string {
  if (q.status === 'answered') return `已回答：${clip(q.answer ?? '', 200)}`
  if (q.status === 'resolved') return `不用回答了${q.note ? `（${clip(q.note, 100)}）` : ''}`
  if (q.status === 'cancelled') return '已取消'
  return '還在等你'
}

function gateResult(g: CaseGate, c: FlowCase | null): string {
  if (g.status === 'cancelled') return '已取消（流程有變動）'
  if (g.kind === 'plan') {
    if (g.status === 'approved') {
      const o = g.options.find((x) => x.id === g.chosenOptionId)
      return `已確認，選「${o?.title ?? g.chosenOptionId ?? '?'}」${g.auto ? '（自動）' : ''}`
    }
    if (g.status === 'returned') return `已退回：${clip(g.comment ?? '', 200)}`
  }
  if (g.kind === 'architecture') {
    if (g.status === 'approved') {
      const o = g.options.find((x) => x.id === g.chosenOptionId)
      return `已核准${o ? `，選「${o.title}」` : ''}${g.auto ? '（自動）' : ''}`
    }
    if (g.status === 'returned') return `已要求修改：${clip(g.comment ?? '', 200)}`
  }
  if (g.kind === 'change') {
    if (g.status === 'approved') return '已同意需求變更'
    if (g.status === 'returned') return '不同意需求變更，維持原本的需求'
  }
  if (g.kind === 'skill') {
    if (g.status === 'approved') return '已同意，放進技能庫'
    if (g.status === 'returned') return '不同意，不放進技能庫'
  }
  if (g.kind === 'close') {
    if (g.status === 'approved') return c?.status === 'closed' ? '已結案' : '已點頭結案'
    if (g.status === 'returned') return `還不結案：${clip(g.comment ?? '', 200)}`
  }
  return '還在等你'
}

function describe(err: unknown): string {
  if (err instanceof TelegramApiError) return err.message
  if (err instanceof Error) return err.message
  return String(err)
}
