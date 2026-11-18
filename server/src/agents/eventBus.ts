import type { PlatformEvent } from '@pixel-ai-office/shared'

export interface BusMessage {
  /** 遞增編號（SSE 的 id） */
  id: number
  at: string
  event: PlatformEvent
}

/** 平台事件匯流排：agent 執行層發事件，SSE、之後的 Telegram 通知（#69）訂閱 */
export class EventBus {
  private nextId = 1
  private readonly listeners = new Set<(msg: BusMessage) => void>()

  publish(event: PlatformEvent): BusMessage {
    const msg: BusMessage = { id: this.nextId++, at: new Date().toISOString(), event }
    for (const l of this.listeners) {
      try {
        l(msg)
      } catch {
        // 一個訂閱者壞掉不影響其他人
      }
    }
    return msg
  }

  /** 訂閱；回傳取消訂閱的函式 */
  subscribe(listener: (msg: BusMessage) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  get listenerCount(): number {
    return this.listeners.size
  }
}
