import { onUnmounted, ref } from 'vue'
import type { PlatformEvent } from '@pixel-ai-office/shared'
import { AGENT_STREAM_URL } from '@/api/agents'
import { COMPANY_EVENT_TYPES, isCompanyEvent } from './companyEvents'
import type { CompanyEvent } from './companyEvents'
import { reconnectDelay } from './useBuildingFeed'

/**
 * 只聽公司事件（company.updated／company.archived）的 SSE 連線，給 /companies 公司表格頁用。
 * 跟大樓總覽同一條 /api/agents/stream、同樣的重連方式（瀏覽器放棄重連時自己重開，1、2、4…最多 30 秒）；
 * 不抓 agent／案件快照（表格用不到）。
 * - onEvent：收到公司事件（呼叫端用 companyEvents.ts 的 reducer 換掉那一筆）
 * - onReady：連上（第一次與每次重連）；呼叫端重抓公司清單，補上斷線期間的變化
 */
export function useCompanyEvents(options: {
  onEvent: (e: CompanyEvent) => void
  onReady?: () => void
}) {
  const connected = ref(false)
  let source: EventSource | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let attempt = 0
  let stopped = false

  function apply(e: PlatformEvent): void {
    if (isCompanyEvent(e)) options.onEvent(e)
  }

  function scheduleReconnect(): void {
    if (retryTimer || stopped) return
    const delay = reconnectDelay(attempt++)
    retryTimer = setTimeout(() => {
      retryTimer = null
      source?.close()
      source = null
      connect()
    }, delay)
  }

  function connect(): void {
    stopped = false
    if (source || typeof EventSource === 'undefined') return
    source = new EventSource(AGENT_STREAM_URL)
    source.addEventListener('ready', () => {
      connected.value = true
      attempt = 0
      options.onReady?.()
    })
    source.onerror = () => {
      connected.value = false
      // CONNECTING：瀏覽器自己會重連；CLOSED：放棄了，要自己重開
      if (source && source.readyState === 2) scheduleReconnect()
    }
    for (const t of COMPANY_EVENT_TYPES) {
      source.addEventListener(t, (ev) => {
        try {
          apply(JSON.parse((ev as MessageEvent<string>).data) as PlatformEvent)
        } catch {
          // 看不懂的事件略過
        }
      })
    }
  }

  function disconnect(): void {
    stopped = true
    source?.close()
    source = null
    connected.value = false
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
  }

  onUnmounted(disconnect)

  return { connected, connect, disconnect, apply }
}
