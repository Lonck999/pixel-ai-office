import { onUnmounted, ref } from 'vue'
import { AGENT_STREAM_URL } from '@/api/agents'
import { reconnectDelay } from './useBuildingFeed'

/** 夜間自動模式要聽的 SSE 事件（docs/12） */
export const NIGHT_MODE_EVENT_TYPES = ['night_mode.updated', 'alert.critical'] as const

/**
 * 夜間自動模式區塊的 SSE：換時段、排好／取消自動恢復、新晨報（night_mode.updated）、
 * 重大失敗（alert.critical）時馬上叫呼叫端重讀 /api/night-mode。
 * 跟其他畫面同一條 /api/agents/stream、同樣的重連方式；每次連上（含重連）也叫一次，補上斷線期間的變化。
 * 瀏覽器沒有 EventSource（測試環境）時什麼都不做，靠輪詢。
 */
export function useNightModeEvents(onChange: () => void) {
  const connected = ref(false)
  let source: EventSource | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let attempt = 0
  let stopped = false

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
      onChange()
    })
    source.onerror = () => {
      connected.value = false
      // CONNECTING：瀏覽器自己會重連；CLOSED：放棄了，要自己重開
      if (source && source.readyState === 2) scheduleReconnect()
    }
    for (const t of NIGHT_MODE_EVENT_TYPES) source.addEventListener(t, () => onChange())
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

  return { connected, connect, disconnect }
}
