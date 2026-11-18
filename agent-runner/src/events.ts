import { AGENT_EVENT_VERSION } from '@pixel-ai-office/shared'
import type { AgentEvent, AgentEventBody } from '@pixel-ai-office/shared'

/** 字串截斷（事件欄位有長度上限） */
export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * 產生事件：補上版本、流水號與時間，每個事件寫成一行 JSON。
 * stdout 只能有事件；其他訊息一律寫 stderr，平台才不會解析錯。
 */
export class EventWriter {
  private seq = 0
  private readonly write: (line: string) => void
  private readonly now: () => Date
  finished = false

  constructor(write: (line: string) => void, now: () => Date = () => new Date()) {
    this.write = write
    this.now = now
  }

  emit(body: AgentEventBody): AgentEvent {
    const event = {
      v: AGENT_EVENT_VERSION,
      seq: ++this.seq,
      ts: this.now().toISOString(),
      ...body,
    } as AgentEvent
    if (event.type === 'session.finished') this.finished = true
    this.write(`${JSON.stringify(event)}\n`)
    return event
  }
}
