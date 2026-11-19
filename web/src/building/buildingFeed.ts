import type {
  AgentStatus,
  CaseGate,
  CaseQuestion,
  CaseSummary,
  InboxResponse,
  PlatformEvent,
  QuotaStatus,
  SlotsInfo,
} from '@pixel-ai-office/shared'
import { applySnapshot, emptyFeed, reduceFeed } from '@/office/officeFeed'
import type { OfficeFeedState } from '@/office/officeFeed'

/**
 * 大樓總覽的即時資料（SSE reducer）。純函式：輸入舊狀態＋一個事件，回傳新狀態。
 *
 * 每一層（公司）的 agent 狀態與問題直接沿用辦公室畫面的 reduceFeed（#66），
 * 所以「事件順序亂掉、重連後快照比事件舊、已回答的問題不會因為晚到的事件變回待回答」這些處理兩邊一致。
 * 這裡另外管：所有公司的案件摘要、確認關卡、額度、名額。
 */
export interface BuildingFeedState {
  /** companyId → 這家公司的即時狀態（沿用辦公室畫面的格式） */
  floors: Record<string, OfficeFeedState>
  cases: Record<string, CaseSummary>
  gates: Record<string, CaseGate>
  quota: QuotaStatus | null
  slots: SlotsInfo | null
  /** 收到不認得的公司的事件（剛開的公司）→ 畫面要重抓公司清單 */
  unknownCompanies: string[]
}

export function emptyBuildingFeed(): BuildingFeedState {
  return { floors: {}, cases: {}, gates: {}, quota: null, slots: null, unknownCompanies: [] }
}

/** 事件屬於哪家公司（跟公司無關的回傳 null） */
function companyOf(e: PlatformEvent): string | null {
  switch (e.type) {
    case 'agent.status':
      return e.agent.companyId
    case 'run.event':
    case 'case.timeline':
      return e.companyId
    case 'question.opened':
    case 'question.updated':
      return e.question.companyId
    case 'case.updated':
      return e.case.companyId
    case 'handoff.created':
      return e.handoff.companyId
    default:
      return null
  }
}

function floorOf(state: BuildingFeedState, companyId: string): OfficeFeedState {
  return state.floors[companyId] ?? emptyFeed(companyId)
}

function markUnknown(state: BuildingFeedState, companyId: string): BuildingFeedState {
  if (state.floors[companyId] || state.unknownCompanies.includes(companyId)) return state
  return { ...state, unknownCompanies: [...state.unknownCompanies, companyId] }
}

/** 公司封存：拿掉這一層 */
function dropFloor(state: BuildingFeedState, companyId: string): BuildingFeedState {
  if (!state.floors[companyId] && !state.unknownCompanies.includes(companyId)) return state
  const floors = { ...state.floors }
  delete floors[companyId]
  return {
    ...state,
    floors,
    unknownCompanies: state.unknownCompanies.filter((x) => x !== companyId),
  }
}

const GATE_RANK: Record<CaseGate['status'], number> = {
  open: 0,
  approved: 1,
  returned: 1,
  cancelled: 1,
}

function putGate(state: BuildingFeedState, g: CaseGate): BuildingFeedState {
  const prev = state.gates[g.id]
  // 已經決定的關卡不會因為晚到的 gate.opened 變回待確認
  if (prev && GATE_RANK[prev.status] > GATE_RANK[g.status]) return state
  return { ...state, gates: { ...state.gates, [g.id]: g } }
}

function putCase(state: BuildingFeedState, c: CaseSummary): BuildingFeedState {
  const prev = state.cases[c.id]
  if (prev && Date.parse(prev.updatedAt) > Date.parse(c.updatedAt)) return state
  return { ...state, cases: { ...state.cases, [c.id]: c } }
}

/** 套用一個 SSE 事件 */
export function reduceBuilding(state: BuildingFeedState, e: PlatformEvent): BuildingFeedState {
  let next = state
  const companyId = companyOf(e)
  if (companyId) {
    // run.event 只是工作細節，大樓不需要（省記憶體）
    if (e.type !== 'run.event' && e.type !== 'handoff.created') {
      const before = floorOf(next, companyId)
      const after = reduceFeed(before, e)
      if (after !== before) {
        next = markUnknown(next, companyId)
        next = { ...next, floors: { ...next.floors, [companyId]: after } }
      }
    }
  }
  switch (e.type) {
    case 'company.updated': {
      // 別的分頁剛開的公司：先放一層空的，不用再當成「不認得的公司」重抓清單
      const id = e.company.id
      if (e.company.status === 'archived') return dropFloor(next, id)
      const floors = next.floors[id] ? next.floors : { ...next.floors, [id]: emptyFeed(id) }
      return {
        ...next,
        floors,
        unknownCompanies: next.unknownCompanies.filter((x) => x !== id),
      }
    }
    case 'company.archived':
      return dropFloor(next, e.company.id)
    case 'case.updated':
      return putCase(next, e.case)
    case 'gate.opened':
    case 'gate.resolved':
      return putGate(next, e.gate)
    case 'quota.updated':
      return {
        ...next,
        quota: {
          ...next.quota,
          pauseAtPercent: next.quota?.pauseAtPercent ?? 20,
          paused: next.quota?.paused ?? null,
          snapshot: e.snapshot,
        },
      }
    case 'quota.paused':
      return {
        ...next,
        quota: {
          ...next.quota,
          pauseAtPercent: next.quota?.pauseAtPercent ?? 20,
          snapshot: e.pause.snapshot,
          paused: e.pause,
        },
      }
    case 'quota.resumed':
      return next.quota ? { ...next, quota: { ...next.quota, paused: null } } : next
    case 'slots.updated':
      return { ...next, slots: { used: e.used, max: e.max, queued: e.queued } }
    default:
      return next
  }
}

export interface BuildingSnapshot {
  companyIds?: string[]
  agents?: AgentStatus[]
  slots?: SlotsInfo
  quota?: QuotaStatus
  inbox?: InboxResponse
  cases?: CaseSummary[]
}

/**
 * 套用 REST 快照（第一次載入、重新連線後）。agent 與問題比已收到的事件舊的不覆蓋（沿用 applySnapshot）；
 * 額度與名額直接用快照（它們沒有時間戳記，快照就是最新的）。
 */
export function applyBuildingSnapshot(
  state: BuildingFeedState,
  snap: BuildingSnapshot,
): BuildingFeedState {
  const floors = { ...state.floors }
  const ids = new Set<string>([...Object.keys(floors), ...(snap.companyIds ?? [])])
  for (const a of snap.agents ?? []) ids.add(a.companyId)
  const questions: CaseQuestion[] = snap.inbox?.questions ?? []
  for (const id of ids) {
    const before = floors[id] ?? emptyFeed(id)
    floors[id] = applySnapshot(before, {
      agents: (snap.agents ?? []).filter((a) => a.companyId === id),
      questions: questions.filter((q) => q.companyId === id),
    })
  }
  let next: BuildingFeedState = { ...state, floors }
  if (snap.inbox) {
    // 快照裡沒有的「待確認」關卡已經不在 inbox 裡 → 視為已處理（斷線期間被處理掉的）
    const openIds = new Set(snap.inbox.gates.map((g) => g.id))
    const gates = { ...next.gates }
    for (const [id, g] of Object.entries(gates)) {
      if (g.status === 'open' && !openIds.has(id)) gates[id] = { ...g, status: 'cancelled' }
    }
    next = { ...next, gates }
    for (const g of snap.inbox.gates) next = putGate(next, stripInboxExtras(g))
    // 問題同理：快照裡沒有的待回答問題視為已處理
    const openQ = new Set(snap.inbox.questions.map((q) => q.id))
    const fixed: Record<string, OfficeFeedState> = {}
    for (const [id, f] of Object.entries(next.floors)) {
      let changed = false
      const qs = { ...f.questions }
      for (const [qid, q] of Object.entries(qs)) {
        if (q.status === 'open' && !openQ.has(qid)) {
          qs[qid] = { ...q, status: 'cancelled' }
          changed = true
        }
      }
      fixed[id] = changed ? { ...f, questions: qs } : f
    }
    next = { ...next, floors: fixed }
  }
  for (const c of snap.cases ?? []) next = putCase(next, c)
  if (snap.quota) next = { ...next, quota: snap.quota }
  if (snap.slots) next = { ...next, slots: snap.slots }
  if (snap.companyIds) {
    const known = new Set(snap.companyIds)
    next = { ...next, unknownCompanies: next.unknownCompanies.filter((id) => !known.has(id)) }
  }
  return next
}

function stripInboxExtras(g: InboxResponse['gates'][number]): CaseGate {
  const { companyName: _n, caseTitle: _t, ...gate } = g
  void _n
  void _t
  return gate
}

/** 收集某家公司的 agent（依 /api/agents 給的部門順序；沒有順序資訊時依名稱） */
export function agentsOf(state: BuildingFeedState, companyId: string): AgentStatus[] {
  return Object.values(state.floors[companyId]?.agents ?? {})
}

export function allQuestions(state: BuildingFeedState): CaseQuestion[] {
  return Object.values(state.floors).flatMap((f) => Object.values(f.questions))
}
