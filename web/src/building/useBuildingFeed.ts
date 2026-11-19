import { onUnmounted, ref, shallowRef } from 'vue'
import type { PlatformEvent } from '@pixel-ai-office/shared'
import * as agentsApi from '@/api/agents'
import * as buildingApi from '@/api/building'
import { getInbox } from '@/api/cases'
import { CASE_EVENT_TYPES } from '@/api/cases'
import { applyBuildingSnapshot, emptyBuildingFeed, reduceBuilding } from './buildingFeed'
import type { BuildingFeedState } from './buildingFeed'
import { COMPANY_EVENT_TYPES, isCompanyEvent } from './companyEvents'
import type { CompanyEvent } from './companyEvents'

/** 大樓總覽聽的 SSE 事件（不聽 run.event：工作細節大樓用不到） */
export const BUILDING_EVENT_TYPES: PlatformEvent['type'][] = [
  'agent.status',
  'quota.updated',
  'quota.paused',
  'quota.resumed',
  'slots.updated',
  ...COMPANY_EVENT_TYPES,
  ...CASE_EVENT_TYPES,
]

/** 斷線後自己重連的等待時間（毫秒）：1、2、4、8…最多 30 秒 */
export function reconnectDelay(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, attempt))
}

/**
 * 連上 /api/agents/stream，用 reduceBuilding 維護所有公司的即時狀態。
 * - 連上（ready）就重抓一次快照（第一次載入與斷線重連都一樣），避免漏掉斷線期間的變化
 * - EventSource 自己會重連；但後端重開時如果回了錯誤，瀏覽器會放棄（readyState = CLOSED），
 *   這時由這裡關掉重開，間隔越來越長
 */
export function useBuildingFeed(options: {
  companyIds: () => string[]
  /** 收到 company.updated／company.archived（公司清單要馬上換掉那一筆） */
  onCompany?: (e: CompanyEvent) => void
}) {
  const state = shallowRef<BuildingFeedState>(emptyBuildingFeed())
  const connected = ref(false)
  const error = ref<string | null>(null)
  let source: EventSource | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let attempt = 0
  let stopped = false

  async function snapshot(): Promise<void> {
    try {
      const [agents, inbox, cases] = await Promise.all([
        agentsApi.listAgents(),
        getInbox().catch(() => null),
        buildingApi.listAllCases().catch(() => null),
      ])
      state.value = applyBuildingSnapshot(state.value, {
        companyIds: options.companyIds(),
        agents: agents.agents,
        slots: agents.slots,
        quota: agents.quota,
        ...(inbox ? { inbox } : {}),
        ...(cases ? { cases } : {}),
      })
      error.value = null
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
    }
  }

  function apply(e: PlatformEvent): void {
    state.value = reduceBuilding(state.value, e)
    if (isCompanyEvent(e)) options.onCompany?.(e)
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
    source = new EventSource(agentsApi.AGENT_STREAM_URL)
    source.addEventListener('ready', () => {
      connected.value = true
      attempt = 0
      void snapshot()
    })
    source.onerror = () => {
      connected.value = false
      // CONNECTING：瀏覽器自己會重連；CLOSED：放棄了，要自己重開
      if (source && source.readyState === 2) scheduleReconnect()
    }
    for (const t of BUILDING_EVENT_TYPES) {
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

  return { state, connected, error, snapshot, connect, disconnect, apply }
}
