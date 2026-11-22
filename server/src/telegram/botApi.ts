/**
 * Telegram Bot API 的最小用戶端（#68）。
 *
 * - 位址可設定（PAO_TELEGRAM_API_BASE），測試與實測都指向本機假伺服器
 * - token 是網址的一部分（/bot<token>/方法），所以**所有錯誤訊息都先遮掉 token** 才往外丟
 * - 網路錯誤、5xx：指數退避重試；429：照 Telegram 給的 retry_after 等；其他 4xx 直接丟錯（不重試）
 */

export interface InlineKeyboardButton {
  text: string
  callback_data?: string
  url?: string
}
export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][]
}
export interface ForceReplyMarkup {
  force_reply: true
  input_field_placeholder?: string
}

export interface TgUser {
  id: number
  is_bot?: boolean
  first_name?: string
  username?: string
}
export interface TgChat {
  id: number
  type: string
}
export interface TgMessage {
  message_id: number
  from?: TgUser
  chat: TgChat
  date: number
  text?: string
  reply_to_message?: TgMessage
}
export interface TgCallbackQuery {
  id: string
  from: TgUser
  message?: TgMessage
  data?: string
}
export interface TgUpdate {
  update_id: number
  message?: TgMessage
  edited_message?: TgMessage
  callback_query?: TgCallbackQuery
}

/** Telegram 回的錯誤（已遮掉 token） */
export class TelegramApiError extends Error {
  override name = 'TelegramApiError'
  readonly method: string
  readonly status: number | null
  readonly errorCode: number | null
  constructor(method: string, message: string, status: number | null, errorCode: number | null) {
    super(message)
    this.method = method
    this.status = status
    this.errorCode = errorCode
  }
}

export interface TelegramApiOptions {
  baseUrl: string
  token: string
  /** 測試可換掉（例如記錄要等多久，不真的等） */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** 網路錯誤／5xx 第一次等幾毫秒（之後每次加倍，最多 maxBackoffMs） */
  backoffMs?: number
  maxBackoffMs?: number
  /** 一般請求的逾時（毫秒）；getUpdates 另外加上長輪詢秒數 */
  requestTimeoutMs?: number
  fetch?: typeof fetch
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

/** 把字串裡出現的 token（含網址編碼過的）換成 *** */
export function redactSecret(text: string, secret: string | null | undefined): string {
  if (!secret) return text
  let out = text.split(secret).join('***')
  const enc = encodeURIComponent(secret)
  if (enc !== secret) out = out.split(enc).join('***')
  // 萬一只出現 token 的祕密部分（冒號後面）
  const tail = secret.includes(':') ? secret.slice(secret.indexOf(':') + 1) : ''
  if (tail.length >= 10) out = out.split(tail).join('***')
  return out
}

interface TgResponse<T> {
  ok: boolean
  result?: T
  error_code?: number
  description?: string
  parameters?: { retry_after?: number; migrate_to_chat_id?: number }
}

export class TelegramApi {
  private readonly o: Required<Omit<TelegramApiOptions, 'fetch'>> & { fetch: typeof fetch }

  constructor(options: TelegramApiOptions) {
    this.o = {
      sleep: defaultSleep,
      backoffMs: 1000,
      maxBackoffMs: 60_000,
      requestTimeoutMs: 15_000,
      fetch: globalThis.fetch.bind(globalThis),
      ...options,
      baseUrl: options.baseUrl.replace(/\/+$/, ''),
    }
  }

  redact(text: string): string {
    return redactSecret(text, this.o.token)
  }

  /**
   * 呼叫一個 Bot API 方法。
   * @param maxAttempts 最多試幾次（網路錯誤、5xx、429 都算一次）
   */
  async call<T>(
    method: string,
    params: Record<string, unknown> = {},
    opts: { signal?: AbortSignal; maxAttempts?: number; timeoutMs?: number } = {},
  ): Promise<T> {
    const maxAttempts = opts.maxAttempts ?? 5
    const url = `${this.o.baseUrl}/bot${this.o.token}/${method}`
    let backoff = this.o.backoffMs
    let lastError: TelegramApiError | null = null
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (opts.signal?.aborted) throw new TelegramApiError(method, '已停止', null, null)
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? this.o.requestTimeoutMs)
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
      let res: Response
      let body: TgResponse<T> | null
      try {
        // fetch 自己也收得到 signal，但連線掛著時不一定會照做：再跟 signal 比一次誰先，
        // 逾時或被中斷一定回得來（回應本文讀到一半卡住也算）
        res = await raceAbort(
          this.o.fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(params),
            signal,
          }),
          signal,
        )
        body = await raceAbort(
          res.json().catch(() => null) as Promise<TgResponse<T> | null>,
          signal,
        )
      } catch (err) {
        if (opts.signal?.aborted) throw new TelegramApiError(method, '已停止', null, null)
        lastError = new TelegramApiError(
          method,
          this.redact(`連不到 Telegram（${method}）：${describeError(err)}`),
          null,
          null,
        )
        if (attempt < maxAttempts) {
          await this.o.sleep(backoff, opts.signal)
          backoff = Math.min(backoff * 2, this.o.maxBackoffMs)
          continue
        }
        throw lastError
      }
      if (res.ok && body?.ok) return body.result as T
      const code = body?.error_code ?? res.status
      const desc = this.redact(body?.description ?? `HTTP ${res.status}`)
      lastError = new TelegramApiError(
        method,
        `Telegram 回錯誤（${method}，${code}）：${desc}`,
        res.status,
        code,
      )
      if (code === 429) {
        // 送太快：照 retry_after（秒）等，沒給就退避
        const wait = (body?.parameters?.retry_after ?? 0) * 1000 || backoff
        if (attempt < maxAttempts) {
          await this.o.sleep(wait, opts.signal)
          continue
        }
        throw lastError
      }
      if (res.status >= 500 && attempt < maxAttempts) {
        await this.o.sleep(backoff, opts.signal)
        backoff = Math.min(backoff * 2, this.o.maxBackoffMs)
        continue
      }
      throw lastError
    }
    throw lastError ?? new TelegramApiError(method, '呼叫失敗', null, null)
  }
}

/** p 跟 signal 誰先：signal 先中斷就丟錯（p 之後才回來的結果丟掉，不會變成沒人接的錯誤） */
export function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('已中斷'))
    }
    if (signal.aborted) {
      p.catch(() => undefined)
      return onAbort()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(e instanceof Error ? e : new Error(String(e)))
      },
    )
  })
}

function describeError(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause
    const c = cause instanceof Error ? `（${cause.message}）` : ''
    return `${err.message}${c}`
  }
  return String(err)
}
