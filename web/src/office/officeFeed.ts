import type {
  AgentEvent,
  AgentStatus,
  CaseQuestion,
  CaseStatus,
  FlowCase,
  PlatformEvent,
} from '@pixel-ai-office/shared'
import { describeEvent } from '@/stores/agents'

/**
 * 辦公室畫面的即時資料（SSE reducer）。純函式：輸入舊狀態＋一個事件，回傳新狀態。
 *
 * 處理的狀況：
 * - 事件順序亂掉：agent.status 依 updatedAt，比現在舊的直接丟掉
 * - 重新連線：連上（ready）後重抓一次快照；快照比已收到的事件舊就不覆蓋
 * - 同一個 run.event 收兩次（重連重送）：依 runId＋seq 去重
 * - 問題：已回答／取消的問題，晚到的 question.opened 不會把它變回「待回答」
 */

export interface EventLine {
  /** runId:seq 或 kind:id，用來去重 */
  key: string
  at: string
  text: string
}

export interface CaseRef {
  caseId: string
  workItemId: string | null
}

export interface CaseInfo {
  id: string
  title: string
  status: CaseStatus
}

export interface OfficeFeedState {
  companyId: string
  agents: Record<string, AgentStatus>
  /** 每個 agent 最近的事件（新的在前） */
  events: Record<string, EventLine[]>
  questions: Record<string, CaseQuestion>
  cases: Record<string, CaseInfo>
  /** runId → 屬於哪個案件、哪個工作項目 */
  runs: Record<string, CaseRef>
  /** `${caseId}/${workItemId}` → 工作項目名稱 */
  workItems: Record<string, string>
}

export const MAX_EVENTS_PER_AGENT = 30

export function emptyFeed(companyId: string): OfficeFeedState {
  return { companyId, agents: {}, events: {}, questions: {}, cases: {}, runs: {}, workItems: {} }
}

function newer(a: AgentStatus | undefined, b: AgentStatus): boolean {
  if (!a) return true
  return Date.parse(b.updatedAt) >= Date.parse(a.updatedAt)
}

function addLine(state: OfficeFeedState, agentId: string, line: EventLine): OfficeFeedState {
  const list = state.events[agentId] ?? []
  if (list.some((l) => l.key === line.key)) return state
  const next = [...list, line]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, MAX_EVENTS_PER_AGENT)
  return { ...state, events: { ...state.events, [agentId]: next } }
}

const QUESTION_RANK: Record<CaseQuestion['status'], number> = {
  open: 0,
  answered: 1,
  resolved: 1,
  cancelled: 1,
}

function putQuestion(state: OfficeFeedState, q: CaseQuestion): OfficeFeedState {
  const prev = state.questions[q.id]
  // 已經結束的問題不會因為晚到的事件變回 open
  if (prev && QUESTION_RANK[prev.status] > QUESTION_RANK[q.status]) return state
  return { ...state, questions: { ...state.questions, [q.id]: q } }
}

/** 套用一個 SSE 事件 */
export function reduceFeed(state: OfficeFeedState, e: PlatformEvent): OfficeFeedState {
  switch (e.type) {
    case 'agent.status': {
      const a = e.agent
      if (a.companyId !== state.companyId) return state
      if (!newer(state.agents[a.agentId], a)) return state
      return { ...state, agents: { ...state.agents, [a.agentId]: a } }
    }
    case 'run.event': {
      if (e.companyId !== state.companyId) return state
      return addLine(state, e.agentId, {
        key: `${e.runId}:${e.event.seq}`,
        at: e.event.ts,
        text: describeEvent(e.event),
      })
    }
    case 'question.opened':
    case 'question.updated': {
      const q = e.question
      if (q.companyId !== state.companyId) return state
      return putQuestion(state, q)
    }
    case 'case.updated': {
      const c = e.case
      if (c.companyId !== state.companyId) return state
      return {
        ...state,
        cases: { ...state.cases, [c.id]: { id: c.id, title: c.title, status: c.status } },
      }
    }
    case 'case.timeline': {
      if (e.companyId !== state.companyId) return state
      const runId = e.entry.runId
      if (!runId || state.runs[runId]) return state
      return { ...state, runs: { ...state.runs, [runId]: { caseId: e.caseId, workItemId: null } } }
    }
    case 'handoff.created': {
      const h = e.handoff
      if (h.companyId !== state.companyId || h.from.kind !== 'department' || !h.from.agentId) {
        return state
      }
      const to =
        h.to.kind === 'user'
          ? '使用者'
          : h.to.kind === 'platform'
            ? '平台'
            : (h.to.departmentId ?? '')
      let next = addLine(state, h.from.agentId, {
        key: `handoff:${h.id}`,
        at: h.createdAt,
        text: `交出（${h.kind}／${h.decision}）給 ${to}：${h.done.slice(0, 80)}`,
      })
      if (h.runId && !next.runs[h.runId]) {
        next = {
          ...next,
          runs: { ...next.runs, [h.runId]: { caseId: h.caseId, workItemId: h.workItemId } },
        }
      }
      return next
    }
    default:
      return state
  }
}

/** 打開面板時補抓這個 run 之前的事件（依 runId＋seq 去重，跟 SSE 收到的不會重複） */
export function mergeRunEvents(
  state: OfficeFeedState,
  agentId: string,
  runId: string,
  events: AgentEvent[],
): OfficeFeedState {
  let next = state
  for (const ev of events) {
    next = addLine(next, agentId, { key: `${runId}:${ev.seq}`, at: ev.ts, text: describeEvent(ev) })
  }
  return next
}

export interface FeedSnapshot {
  agents?: AgentStatus[]
  questions?: CaseQuestion[]
  cases?: FlowCase[]
}

/** 套用 REST 快照（第一次載入、重新連線後）；比已收到的事件舊的部分不覆蓋 */
export function applySnapshot(state: OfficeFeedState, snap: FeedSnapshot): OfficeFeedState {
  let next = state
  if (snap.agents) {
    const agents = { ...next.agents }
    for (const a of snap.agents) {
      if (a.companyId === next.companyId && newer(agents[a.agentId], a)) agents[a.agentId] = a
    }
    next = { ...next, agents }
  }
  for (const q of snap.questions ?? [])
    if (q.companyId === next.companyId) next = putQuestion(next, q)
  if (snap.cases) {
    const cases = { ...next.cases }
    const runs = { ...next.runs }
    const workItems = { ...next.workItems }
    for (const c of snap.cases) {
      if (c.companyId !== next.companyId) continue
      cases[c.id] = { id: c.id, title: c.title, status: c.status }
      for (const w of c.workItems) workItems[`${c.id}/${w.id}`] = w.title
      for (const s of c.steps) {
        for (const r of s.runIds) runs[r] = { caseId: c.id, workItemId: s.workItemId }
      }
    }
    next = { ...next, cases, runs, workItems }
  }
  return next
}

/** 某個 agent 現在在做哪個案件／工作項目（依它目前或最後一次的 run） */
export function currentWork(
  state: OfficeFeedState,
  agentId: string,
): { caseId: string; caseTitle: string; workItem: string | null } | null {
  const runId = state.agents[agentId]?.runId
  if (!runId) return null
  const ref = state.runs[runId]
  if (!ref) return null
  const c = state.cases[ref.caseId]
  return {
    caseId: ref.caseId,
    caseTitle: c?.title ?? ref.caseId,
    workItem: ref.workItemId
      ? (state.workItems[`${ref.caseId}/${ref.workItemId}`] ?? ref.workItemId)
      : null,
  }
}

/** 這個 agent 還沒回答的問題（自己問的，或由它轉給使用者的） */
export function openQuestionsFor(state: OfficeFeedState, agentId: string): CaseQuestion[] {
  return Object.values(state.questions)
    .filter(
      (q) => q.status === 'open' && (q.askedBy.agentId === agentId || q.via?.agentId === agentId),
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
}

/** 還沒對應到案件的 run（要不要重抓案件）；checked 是已經查過、確定不屬於任何案件的 */
export function unknownRuns(
  state: OfficeFeedState,
  checked: ReadonlySet<string> = new Set(),
): string[] {
  return Object.values(state.agents)
    .map((a) => a.runId)
    .filter((r): r is string => !!r && !state.runs[r] && !checked.has(r))
}

export function hasUnknownRuns(state: OfficeFeedState, checked?: ReadonlySet<string>): boolean {
  return unknownRuns(state, checked).length > 0
}
