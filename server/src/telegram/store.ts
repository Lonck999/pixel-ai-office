import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Telegram 機器人的存檔（<資料目錄>/telegram/state.json）：
 * - offset：getUpdates 下一次從哪個 update 開始（重新啟動不會重複處理、也不會漏）
 * - items：每個送到 Telegram 的問題／確認關卡有一個短編號（#1、#2…），按鈕的 callback_data 只帶編號
 * - messages：bot 送出的訊息 id → 哪個編號（回覆某則訊息就知道是回哪一題；重新啟動後照樣對得上）
 * - pending：使用者按了「退回」等需要補一段文字的按鈕、或直接打字但不知道是回哪一題時，暫存起來
 */

export type TelegramItemKind = 'question' | 'gate'

export interface TelegramItem {
  ref: number
  kind: TelegramItemKind
  /** 問題 id 或確認關卡 id */
  id: string
  caseId: string
  companyId: string
  /** gate：plan／close／change */
  gateKind: string | null
  changeRequestId: string | null
  /** 這一項送出的所有訊息（含提醒、補充提示） */
  messageIds: number[]
  /** 處理完要改成結果的訊息與它們的文字（帶按鈕的、問題本身；提醒也會帶按鈕） */
  keyboards: Array<{ messageId: number; text: string }>
  /** 已經處理完（回答、確認、取消）並改過訊息 */
  done: boolean
  /** 短標題（清單、提示用） */
  label: string
  createdAt: string
}

/** 補文字的動作：plan-return／close-return 要寫原因；instruct 是文字指示；answer 一般回答 */
export type TextAction = 'answer' | 'instruct' | 'plan-return' | 'close-return'

export interface MessageLink {
  ref: number
  action: TextAction | null
}

export interface TelegramState {
  version: 1
  offset: number
  nextRef: number
  items: Record<string, TelegramItem>
  /** message_id（字串）→ 對應 */
  messages: Record<string, MessageLink>
  /** 按了要補文字的按鈕後，下一段沒有回覆對象的文字就是它 */
  pendingAction: { ref: number; action: TextAction; at: string } | null
  /** 不知道是回哪一題的文字，等使用者點選 */
  pendingText: { text: string; at: string } | null
}

export function emptyState(): TelegramState {
  return {
    version: 1,
    offset: 0,
    nextRef: 1,
    items: {},
    messages: {},
    pendingAction: null,
    pendingText: null,
  }
}

export class TelegramStore {
  readonly path: string
  private state: TelegramState = emptyState()
  private writing: Promise<void> = Promise.resolve()
  private readonly warn: (msg: string) => void

  constructor(dataDir: string, warn: (msg: string) => void = () => {}) {
    this.path = join(dataDir, 'telegram', 'state.json')
    this.warn = warn
  }

  get data(): TelegramState {
    return this.state
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as Partial<TelegramState>
      this.state = { ...emptyState(), ...raw, version: 1 }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        this.warn(`Telegram 存檔讀不到，改用空的（${String(err)}）`)
        await rename(this.path, `${this.path}.broken-${Date.now()}`).catch(() => undefined)
      }
      this.state = emptyState()
    }
  }

  /** 存檔（先寫暫存檔再改名；依序寫，不會互相蓋掉） */
  save(): Promise<void> {
    const snapshot = JSON.stringify(this.state, null, 2)
    this.writing = this.writing
      .catch(() => undefined)
      .then(async () => {
        await mkdir(join(this.path, '..'), { recursive: true })
        const tmp = `${this.path}.tmp`
        await writeFile(tmp, snapshot, 'utf8')
        await rename(tmp, this.path)
      })
    return this.writing
  }

  async flush(): Promise<void> {
    await this.writing.catch(() => undefined)
  }

  itemByRef(ref: number): TelegramItem | undefined {
    return this.state.items[String(ref)]
  }

  itemById(kind: TelegramItemKind, id: string): TelegramItem | undefined {
    return Object.values(this.state.items).find((i) => i.kind === kind && i.id === id)
  }

  /** 找或建一個編號 */
  ensureItem(
    init: Omit<TelegramItem, 'ref' | 'messageIds' | 'keyboards' | 'done' | 'createdAt'>,
    now: string,
  ): TelegramItem {
    const existing = this.itemById(init.kind, init.id)
    if (existing) return existing
    const item: TelegramItem = {
      ...init,
      ref: this.state.nextRef++,
      messageIds: [],
      keyboards: [],
      done: false,
      createdAt: now,
    }
    this.state.items[String(item.ref)] = item
    return item
  }

  linkMessage(messageId: number, ref: number, action: TextAction | null = null): void {
    this.state.messages[String(messageId)] = { ref, action }
    const item = this.itemByRef(ref)
    if (item && !item.messageIds.includes(messageId)) item.messageIds.push(messageId)
  }

  messageLink(messageId: number): MessageLink | undefined {
    return this.state.messages[String(messageId)]
  }
}
