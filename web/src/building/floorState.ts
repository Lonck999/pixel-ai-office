import type {
  AgentState,
  AgentStatus,
  CaseGate,
  CaseQuestion,
  CaseSummary,
  CompanyRecord,
} from '@pixel-ai-office/shared'

/**
 * 每一層樓（一家公司）的狀態：窗戶、驚嘆號、暫停、排隊人數、目前做到哪一關。純函式，方便測試。
 *
 * 窗戶（一個 agent 一扇）：
 * - lit：工作中（running）或等你回答（waiting_user，有人在座位上等你）→ 亮燈
 * - soft：排隊（queued）、等別的部門交付（waiting_handoff）→ 只開檯燈，半亮
 * - off：閒置（idle）→ 暗
 * - blinds：暫停（agent 被暫停，或整家公司暫停）→ 拉下百葉窗
 */
export type WindowState = 'lit' | 'soft' | 'off' | 'blinds'

export function windowStateOf(state: AgentState, companyPaused: boolean): WindowState {
  if (companyPaused || state === 'paused') return 'blinds'
  switch (state) {
    case 'running':
    case 'waiting_user':
      return 'lit'
    case 'queued':
    case 'waiting_handoff':
      return 'soft'
    default:
      return 'off'
  }
}

/** 樓層上的暫停標示：company = 公司暫停；quota = 額度不足全部暫停 */
export type FloorPause = 'company' | 'quota' | null

export interface FloorSummary {
  companyId: string
  name: string
  priority: boolean
  status: CompanyRecord['status']
  /** 由下往上第幾層（1 起算；畫面順序，不是開公司時記的 floor 欄位） */
  level: number
  windows: Array<{ agentId: string; agentName: string; state: WindowState }>
  counts: Record<AgentState, number>
  /** 有沒有東西在等你：agent 等你回答、問題、確認關卡 */
  alert: boolean
  /** 等你處理的件數（問題＋確認關卡；沒有對應問題但 agent 在等你的也算一件） */
  alertCount: number
  pause: FloorPause
  /** 額度暫停是因為已達上限（SDK rejected）：文字寫「已達上限」而不是「額度不足」 */
  quotaHardLimit?: boolean
  queued: number
  openCases: number
  /** 最近在動的那個案件做到哪一關；沒有進行中的案件是 null */
  phase: string | null
  phaseCaseTitle: string | null
}

const OPEN_CASE = new Set<CaseSummary['status']>([
  'active',
  'waiting_plan_approval',
  'waiting_architecture_approval',
  'waiting_close_approval',
])

/** 流程 id → 給使用者看的名稱（預設流程；自訂流程顯示 id） */
const FLOW_LABEL: Record<string, string> = {
  'requirement-to-plan': '圖 1 需求到排程',
  'dispatch-to-done': '圖 2 分派到完成',
}

/** 案件做到哪一關（一句話） */
export function casePhase(c: CaseSummary): string {
  if (c.status === 'waiting_plan_approval') return '等你確認規劃書'
  if (c.status === 'waiting_architecture_approval') return '等你核准架構文件'
  if (c.status === 'waiting_close_approval') return '等你確認結案'
  if (c.status === 'closed') return '已結案'
  if (c.status === 'cancelled') return '已取消'
  if (c.openGates > 0) return '等你確認'
  if (c.openQuestions > 0) return '等你回答問題'
  const flow = FLOW_LABEL[c.flowId] ?? c.flowId
  if (c.workItems.total > 0) return `${flow}（工作項目 ${c.workItems.done}／${c.workItems.total}）`
  return flow
}

export function emptyCounts(): Record<AgentState, number> {
  return { idle: 0, queued: 0, running: 0, waiting_user: 0, waiting_handoff: 0, paused: 0 }
}

export interface FloorInput {
  company: CompanyRecord
  level: number
  /** 這家公司的 agent（依部門順序） */
  agents: AgentStatus[]
  cases: CaseSummary[]
  questions: CaseQuestion[]
  gates: CaseGate[]
  quotaPaused: boolean
  /** 額度暫停是因為已達上限（暫停紀錄的 hardLimit 不是空的） */
  quotaHardLimit?: boolean
}

export function floorSummary(input: FloorInput): FloorSummary {
  const { company, agents } = input
  const companyPaused = company.status === 'paused'
  const counts = emptyCounts()
  for (const a of agents) counts[a.state]++
  const openQuestions = input.questions.filter(
    (q) => q.status === 'open' && q.companyId === company.id,
  )
  const openGates = input.gates.filter((g) => g.status === 'open' && g.companyId === company.id)
  const items = openQuestions.length + openGates.length
  const alertCount = Math.max(items, counts.waiting_user)
  const live = input.cases
    .filter((c) => c.companyId === company.id && OPEN_CASE.has(c.status))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  const latest = live[0] ?? null
  return {
    companyId: company.id,
    name: company.name,
    priority: company.priority,
    status: company.status,
    level: input.level,
    windows: agents.map((a) => ({
      agentId: a.agentId,
      agentName: a.agentName,
      state: windowStateOf(a.state, companyPaused),
    })),
    counts,
    alert: alertCount > 0,
    alertCount,
    pause: companyPaused ? 'company' : input.quotaPaused ? 'quota' : null,
    quotaHardLimit: !companyPaused && input.quotaPaused && !!input.quotaHardLimit,
    queued: counts.queued,
    openCases: live.length,
    phase: latest ? casePhase(latest) : null,
    phaseCaseTitle: latest?.title ?? null,
  }
}

/** 樓層排列方式：created = 開公司順序（先開的在下面）；priority = 優先公司排在最上面幾層 */
export type FloorOrder = 'created' | 'priority'

/** 回傳由下（1 樓）往上的公司順序；封存的不顯示 */
export function orderFloors(companies: CompanyRecord[], order: FloorOrder): CompanyRecord[] {
  const visible = companies.filter((c) => c.status !== 'archived')
  const byCreated = (a: CompanyRecord, b: CompanyRecord): number =>
    a.createdAt.localeCompare(b.createdAt) || a.floor - b.floor || a.id.localeCompare(b.id)
  const sorted = [...visible].sort(byCreated)
  if (order === 'created') return sorted
  return [...sorted.filter((c) => !c.priority), ...sorted.filter((c) => c.priority)]
}

/** 給報讀器與提示用的一句話狀態 */
export function floorStatusText(f: FloorSummary): string {
  const parts: string[] = []
  if (f.status === 'paused') parts.push('公司暫停中')
  else if (f.pause === 'quota')
    parts.push(f.quotaHardLimit ? '額度已達上限暫停中' : '額度不足暫停中')
  if (f.alert) parts.push(`有 ${f.alertCount} 件等你處理`)
  if (f.counts.running) parts.push(`${f.counts.running} 位工作中`)
  if (f.counts.queued) parts.push(`${f.counts.queued} 位排隊`)
  if (f.counts.waiting_handoff) parts.push(`${f.counts.waiting_handoff} 位等交付`)
  if (!parts.length) parts.push('大家都閒著')
  return parts.join('、')
}
