import { onUnmounted, ref, shallowRef } from 'vue'
import type { CompanyRecord, PlatformEvent, QuotaPause } from '@pixel-ai-office/shared'
import { COMPANY_EVENT_TYPES, officeCompanyAfter } from '@/building/companyEvents'
import * as api from '@/api/office'
import { AGENT_STREAM_URL } from '@/api/agents'
import { CASE_EVENT_TYPES } from '@/api/cases'
import { applySnapshot, emptyFeed, hasUnknownRuns, reduceFeed, unknownRuns } from './officeFeed'
import type { OfficeFeedState } from './officeFeed'

/** 辦公室畫面聽的 SSE 事件 */
export const OFFICE_EVENT_TYPES: PlatformEvent['type'][] = [
  'agent.status',
  'run.event',
  // 額度暫停：角色提示／側邊面板要分「額度已達上限」與「額度不足」
  'quota.paused',
  'quota.resumed',
  ...COMPANY_EVENT_TYPES,
  ...CASE_EVENT_TYPES,
]

/**
 * 連上 /api/agents/stream，用 reduceFeed 維護這家公司的即時狀態。
 * 連上（ready）就重抓一次快照（第一次載入與斷線重連都一樣），避免漏掉斷線期間的變化。
 */
export function useOfficeFeed(
  companyId: string,
  options: {
    /** 這家公司的部門分工升級／還原了（#89）：辦公室要重抓座位與 agent */
    onConfigChange?: (change: 'config-upgraded' | 'config-rolled-back') => void
  } = {},
) {
  const state = shallowRef<OfficeFeedState>(emptyFeed(companyId))
  const connected = ref(false)
  const error = ref<string | null>(null)
  /** 這家公司的資料（狀態：營運中／暫停／封存）；company.updated／company.archived 馬上更新 */
  const company = shallowRef<CompanyRecord | null>(null)
  /** 目前的額度暫停紀錄（沒有暫停是 null）；quota.paused／quota.resumed 馬上更新 */
  const quotaPause = shallowRef<QuotaPause | null>(null)
  let source: EventSource | null = null
  let caseTimer: ReturnType<typeof setTimeout> | null = null
  /** 查過案件仍對不上的 run（直接派的工作不屬於任何案件），不再為它重抓 */
  const checkedRuns = new Set<string>()

  async function snapshot(): Promise<void> {
    try {
      const [agents, questions, cases, info] = await Promise.all([
        api.listCompanyAgents(companyId),
        api.listOpenQuestions(companyId).catch(() => ({ questions: [] })),
        api.listLiveCases(companyId).catch(() => []),
        api.getCompany(companyId).catch(() => null),
      ])
      if (
        info &&
        (!company.value || Date.parse(info.updatedAt) >= Date.parse(company.value.updatedAt))
      )
        company.value = info
      quotaPause.value = agents.quota?.paused ?? null
      state.value = applySnapshot(state.value, {
        agents: agents.agents,
        questions: questions.questions,
        cases,
      })
      error.value = null
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
    }
  }

  /** 有 run 還不知道屬於哪個案件：合併成 500 毫秒抓一次案件 */
  function scheduleCases(): void {
    if (caseTimer) return
    caseTimer = setTimeout(async () => {
      caseTimer = null
      try {
        // 先等資料回來再讀 state.value（否則等待期間收到的事件會被舊狀態蓋掉）
        const pending = unknownRuns(state.value, checkedRuns)
        const cases = await api.listLiveCases(companyId)
        state.value = applySnapshot(state.value, { cases })
        for (const r of pending) if (!state.value.runs[r]) checkedRuns.add(r)
      } catch {
        // 下次再試
      }
    }, 500)
  }

  /** 清掉目前的狀態（部門換了，拿掉的 agent 不要留在畫面上） */
  function reset(): void {
    state.value = emptyFeed(companyId)
    checkedRuns.clear()
  }

  function apply(e: PlatformEvent): void {
    if (
      e.type === 'company.updated' &&
      e.company.id === companyId &&
      (e.change === 'config-upgraded' || e.change === 'config-rolled-back')
    ) {
      options.onConfigChange?.(e.change)
    }
    const nextCompany = officeCompanyAfter(company.value, e, companyId)
    if (nextCompany !== company.value) company.value = nextCompany
    if (e.type === 'quota.paused') quotaPause.value = e.pause
    else if (e.type === 'quota.resumed') quotaPause.value = null
    state.value = reduceFeed(state.value, e)
    if (
      (e.type === 'agent.status' || e.type === 'case.updated') &&
      hasUnknownRuns(state.value, checkedRuns)
    ) {
      scheduleCases()
    }
  }

  function connect(): void {
    if (source || typeof EventSource === 'undefined') return
    source = new EventSource(AGENT_STREAM_URL)
    source.addEventListener('ready', () => {
      connected.value = true
      void snapshot()
    })
    source.onerror = () => {
      // EventSource 會自己重連；重連成功會再收到 ready
      connected.value = false
    }
    for (const t of OFFICE_EVENT_TYPES) {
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
    source?.close()
    source = null
    connected.value = false
    if (caseTimer) clearTimeout(caseTimer)
    caseTimer = null
  }

  onUnmounted(disconnect)

  return {
    state,
    company,
    quotaPause,
    connected,
    error,
    snapshot,
    connect,
    disconnect,
    apply,
    reset,
  }
}
