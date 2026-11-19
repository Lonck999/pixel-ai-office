import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TgCallbackQuery, TgMessage, TgUpdate } from './botApi.ts'

/**
 * 開發與測試用的「假 Telegram Bot API」（本機 http 伺服器，不連網）。
 *
 * - 實作機器人會用到的方法：getMe、getUpdates（長輪詢）、sendMessage、editMessageText、
 *   editMessageReplyMarkup、answerCallbackQuery
 * - token 不對回 401（跟真的一樣）
 * - 測試可以塞「使用者傳的訊息」「按按鈕」，也可以讓下一次呼叫回 429／500
 * - /_mock/* 是給實測用的控制介面（模擬使用者操作、看機器人送了什麼）
 */

export interface MockCall {
  method: string
  params: Record<string, unknown>
  at: string
}

export interface MockSentMessage {
  message_id: number
  chat_id: number
  text: string
  reply_markup: unknown
  reply_to: number | null
  edits: string[]
}

interface Waiter {
  offset: number
  resolve: (u: TgUpdate[]) => void
  timer: NodeJS.Timeout
}

export class MockBotApi {
  readonly token: string
  readonly calls: MockCall[] = []
  readonly sent = new Map<number, MockSentMessage>()
  /** 時間順序的紀錄（實測報告用） */
  readonly transcript: string[] = []
  private updates: TgUpdate[] = []
  private nextUpdateId = 1000
  private nextMessageId = 1
  private waiters: Waiter[] = []
  private failures: Array<{ method: string; status: number; body: unknown }> = []
  private server: Server | null = null
  /** 收到的網址路徑（測試確認 token 只出現在網址） */
  readonly paths: string[] = []
  baseUrl = ''

  constructor(token: string) {
    this.token = token
  }

  async start(port = 0, host = '127.0.0.1'): Promise<string> {
    this.server = createServer((req, res) => void this.handle(req, res))
    await new Promise<void>((resolve) => this.server!.listen(port, host, resolve))
    const addr = this.server.address() as AddressInfo
    this.baseUrl = `http://${host}:${addr.port}`
    return this.baseUrl
  }

  async stop(): Promise<void> {
    for (const w of this.waiters) {
      clearTimeout(w.timer)
      w.resolve([])
    }
    this.waiters = []
    if (!this.server) return
    this.server.closeAllConnections()
    await new Promise<void>((resolve) => this.server!.close(() => resolve()))
    this.server = null
  }

  /** 下一次呼叫 method 時回這個錯誤（可以排好幾個） */
  failNext(method: string, status: number, body: unknown): void {
    this.failures.push({ method, status, body })
  }

  callsOf(method: string): MockCall[] {
    return this.calls.filter((c) => c.method === method)
  }

  /** 最後送出的訊息 */
  lastSent(): MockSentMessage | undefined {
    return [...this.sent.values()].pop()
  }

  pushUpdate(u: Omit<TgUpdate, 'update_id'>): TgUpdate {
    const full = { update_id: this.nextUpdateId++, ...u } as TgUpdate
    this.updates.push(full)
    this.flushWaiters()
    return full
  }

  /** 模擬使用者傳文字（replyTo = 回覆哪一則 bot 訊息） */
  userText(userId: number, text: string, replyTo?: number, chatId = userId): TgUpdate {
    const msg: TgMessage = {
      message_id: this.nextMessageId++,
      from: { id: userId, is_bot: false, first_name: 'user' },
      chat: { id: chatId, type: 'private' },
      date: Math.floor(Date.now() / 1000),
      text,
    }
    if (replyTo !== undefined) {
      const orig = this.sent.get(replyTo)
      msg.reply_to_message = {
        message_id: replyTo,
        chat: { id: chatId, type: 'private' },
        date: msg.date,
        text: orig?.text ?? '',
      }
    }
    this.transcript.push(
      `[使用者 ${userId}]${replyTo !== undefined ? `（回覆 #${replyTo}）` : ''} ${text}`,
    )
    return this.pushUpdate({ message: msg })
  }

  /** 模擬使用者按某則訊息的按鈕 */
  press(userId: number, messageId: number, data: string): TgUpdate {
    const orig = this.sent.get(messageId)
    const cq: TgCallbackQuery = {
      id: `cq-${this.nextUpdateId}`,
      from: { id: userId, is_bot: false, first_name: 'user' },
      data,
      message: {
        message_id: messageId,
        chat: { id: orig?.chat_id ?? userId, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text: orig?.text ?? '',
      },
    }
    const label = buttonLabel(orig?.reply_markup, data)
    this.transcript.push(`[使用者 ${userId}] 按了訊息 #${messageId} 的按鈕「${label ?? data}」`)
    return this.pushUpdate({ callback_query: cq })
  }

  /** 找訊息上 callback_data 符合的按鈕 */
  findButton(messageId: number, pred: (text: string, data: string) => boolean): string | null {
    const m = this.sent.get(messageId)
    const kb = (
      m?.reply_markup as {
        inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>>
      }
    )?.inline_keyboard
    for (const row of kb ?? []) {
      for (const b of row)
        if (b.callback_data && pred(b.text, b.callback_data)) return b.callback_data
    }
    return null
  }

  private flushWaiters(): void {
    for (const w of [...this.waiters]) {
      const ready = this.pending(w.offset)
      if (ready.length > 0) {
        clearTimeout(w.timer)
        this.waiters = this.waiters.filter((x) => x !== w)
        w.resolve(ready)
      }
    }
  }

  private pending(offset: number): TgUpdate[] {
    // 跟真的一樣：帶 offset 就表示前面的都確認收到了，可以丟掉
    this.updates = this.updates.filter((u) => u.update_id >= offset)
    return this.updates.slice(0, 100)
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x')
    const raw = await readBody(req)
    let params: Record<string, unknown>
    try {
      params = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    } catch {
      return send(res, 400, { ok: false, error_code: 400, description: 'Bad Request: bad JSON' })
    }
    if (url.pathname.startsWith('/_mock/')) return this.control(url, params, res)
    this.paths.push(url.pathname)
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname)
    if (!m || decodeURIComponent(m[1] ?? '') !== this.token) {
      return send(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' })
    }
    const method = m[2] as string
    this.calls.push({ method, params, at: new Date().toISOString() })
    const fi = this.failures.findIndex((f) => f.method === method)
    if (fi >= 0) {
      const f = this.failures.splice(fi, 1)[0]!
      return send(res, f.status, f.body)
    }
    switch (method) {
      case 'getMe':
        return send(res, 200, {
          ok: true,
          result: { id: 1, is_bot: true, username: 'pao_mock_bot' },
        })
      case 'getUpdates': {
        const offset = Number(params.offset ?? 0)
        const timeout = Number(params.timeout ?? 0)
        const ready = this.pending(offset)
        if (ready.length > 0 || timeout <= 0) return send(res, 200, { ok: true, result: ready })
        const result = await new Promise<TgUpdate[]>((resolve) => {
          const w: Waiter = {
            offset,
            resolve,
            timer: setTimeout(() => {
              this.waiters = this.waiters.filter((x) => x !== w)
              resolve([])
            }, timeout * 1000),
          }
          this.waiters.push(w)
          req.on('close', () => {
            if (!res.writableEnded && this.waiters.includes(w)) {
              clearTimeout(w.timer)
              this.waiters = this.waiters.filter((x) => x !== w)
              resolve([])
            }
          })
        })
        return send(res, 200, { ok: true, result })
      }
      case 'sendMessage': {
        const text = String(params.text ?? '')
        if (text.length === 0) {
          return send(res, 400, {
            ok: false,
            error_code: 400,
            description: 'Bad Request: message text is empty',
          })
        }
        if (text.length > 4096) {
          return send(res, 400, {
            ok: false,
            error_code: 400,
            description: 'Bad Request: message is too long',
          })
        }
        const id = this.nextMessageId++
        const replyTo =
          (params.reply_parameters as { message_id?: number } | undefined)?.message_id ?? null
        const msg: MockSentMessage = {
          message_id: id,
          chat_id: Number(params.chat_id),
          text,
          reply_markup: params.reply_markup ?? null,
          reply_to: replyTo,
          edits: [],
        }
        this.sent.set(id, msg)
        const kb = describeKeyboard(msg.reply_markup)
        this.transcript.push(
          `[機器人 #${id}]${replyTo ? `（回覆 #${replyTo}）` : ''}\n${text}${kb}`,
        )
        return send(res, 200, {
          ok: true,
          result: {
            message_id: id,
            chat: { id: msg.chat_id, type: 'private' },
            date: Math.floor(Date.now() / 1000),
            text,
          },
        })
      }
      case 'editMessageText': {
        const id = Number(params.message_id)
        const msg = this.sent.get(id)
        if (!msg)
          return send(res, 400, {
            ok: false,
            error_code: 400,
            description: 'Bad Request: message to edit not found',
          })
        const text = String(params.text ?? '')
        msg.edits.push(text)
        msg.text = text
        msg.reply_markup = params.reply_markup ?? null
        const lastLine = text.split('\n').pop()
        this.transcript.push(`[機器人改訊息 #${id}] 最後一行改成：${lastLine}（按鈕拿掉）`)
        return send(res, 200, {
          ok: true,
          result: { message_id: id, chat: { id: msg.chat_id, type: 'private' }, date: 0, text },
        })
      }
      case 'editMessageReplyMarkup': {
        const msg = this.sent.get(Number(params.message_id))
        if (msg) msg.reply_markup = params.reply_markup ?? null
        return send(res, 200, { ok: true, result: true })
      }
      case 'answerCallbackQuery':
        this.transcript.push(`[機器人回應按鈕] ${String(params.text ?? '')}`)
        return send(res, 200, { ok: true, result: true })
      default:
        return send(res, 404, { ok: false, error_code: 404, description: 'Not Found' })
    }
  }

  /** 實測用的控制介面 */
  private control(url: URL, p: Record<string, unknown>, res: ServerResponse): void {
    switch (url.pathname) {
      case '/_mock/text':
        return send(res, 200, {
          ok: true,
          update: this.userText(
            Number(p.userId),
            String(p.text ?? ''),
            p.replyTo === undefined ? undefined : Number(p.replyTo),
          ),
        })
      case '/_mock/press':
        return send(res, 200, {
          ok: true,
          update: this.press(Number(p.userId), Number(p.messageId), String(p.data ?? '')),
        })
      case '/_mock/sent':
        return send(res, 200, { ok: true, messages: [...this.sent.values()] })
      case '/_mock/transcript':
        return send(res, 200, { ok: true, transcript: this.transcript, calls: this.calls.length })
      default:
        return send(res, 404, { ok: false })
    }
  }
}

function describeKeyboard(markup: unknown): string {
  const kb = (markup as { inline_keyboard?: Array<Array<{ text: string }>> } | null)
    ?.inline_keyboard
  if (kb) return `\n  按鈕：${kb.map((r) => r.map((b) => `[${b.text}]`).join(' ')).join(' ')}`
  if ((markup as { force_reply?: boolean } | null)?.force_reply) return '\n  （要求回覆）'
  return ''
}

function buttonLabel(markup: unknown, data: string): string | null {
  const kb = (
    markup as { inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>> } | null
  )?.inline_keyboard
  for (const row of kb ?? []) for (const b of row) if (b.callback_data === data) return b.text
  return null
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return
  const data = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(data)
}
