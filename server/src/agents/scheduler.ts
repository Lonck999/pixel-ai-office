import type {
  AgentKey,
  AgentRun,
  AgentStatus,
  CompanyEnvId,
  EnvProbe,
  PauseReason,
  SessionOutcome,
  ToolActivity,
} from '@pixel-ai-office/shared'

/**
 * 排隊規則（純函式，方便單元測試；使用者 2026-11-18 確認）：
 * 1. 只有 running 佔名額；全平台最多 maxConcurrent 個
 * 2. 先來先跑（seq 小的先）；優先公司的工作插到最前面，優先公司之間也是先來先跑
 * 3. 插隊不打斷正在跑的，只搶下一個空出來的名額
 * 4. 暫停中的公司、額度暫停中：排隊的不會開始
 */

export interface CompanyInfo {
  id: string
  name: string
  status: 'active' | 'paused' | 'archived'
  priority: boolean
  containerName: string
  /** #103：這家公司容器的環境（選了哪些、平台查到的版本）；有給，每次派工都會附「這家公司的環境」 */
  environment?: { envs: CompanyEnvId[]; probe: EnvProbe | null }
}

export interface DepartmentInfo {
  id: string
  name: string
  agents: Array<{
    id: string
    name: string
    promptFile?: string | null
    /** agent 自己的工具權限設定（#88；沒有就用部門的） */
    toolProfile?: string | null
    sdkTools?: string[]
  }>
  /** 工具權限設定 id 與 claude 模式可用的工具（#65，除錯頁顯示） */
  toolProfile?: string | null
  sdkTools?: string[]
}

export function agentKeyOf(k: AgentKey): string {
  return `${k.companyId}/${k.departmentId}/${k.agentId}`
}

/** 排隊順序：優先公司在前，其餘依 seq（先來先跑） */
export function orderQueue(
  runs: readonly AgentRun[],
  companies: ReadonlyMap<string, CompanyInfo>,
): AgentRun[] {
  return runs
    .filter((r) => r.status === 'queued')
    .sort((a, b) => {
      const pa = companies.get(a.companyId)?.priority ? 1 : 0
      const pb = companies.get(b.companyId)?.priority ? 1 : 0
      if (pa !== pb) return pb - pa
      return a.seq - b.seq
    })
}

/** 這件排隊中的工作現在能不能開始（公司要是營運中） */
export function isEligible(run: AgentRun, companies: ReadonlyMap<string, CompanyInfo>): boolean {
  return run.status === 'queued' && companies.get(run.companyId)?.status === 'active'
}

/**
 * 挑出接下來要開始的工作（最多填滿空名額）。
 * usedSlots = 目前 running 的數量。額度暫停中一律不挑。
 */
export function pickRunsToStart(
  runs: readonly AgentRun[],
  companies: ReadonlyMap<string, CompanyInfo>,
  usedSlots: number,
  maxConcurrent: number,
  quotaPaused: boolean,
): AgentRun[] {
  if (quotaPaused) return []
  const free = Math.max(0, maxConcurrent - usedSlots)
  if (free === 0) return []
  return orderQueue(runs, companies)
    .filter((r) => isEligible(r, companies))
    .slice(0, free)
}

/** 平台記錄的 agent 狀態（不是從工作算出來的部分）：等使用者、等交付、最後結果 */
export interface AgentMeta {
  state: 'idle' | 'waiting_user' | 'waiting_handoff'
  question: string | null
  waitingFor: string | null
  lastOutcome: SessionOutcome | null
  lastRunId: string | null
  updatedAt: string
}

export interface StatusInput {
  companies: ReadonlyMap<string, CompanyInfo>
  departments: ReadonlyMap<string, readonly DepartmentInfo[]>
  runs: readonly AgentRun[]
  meta: ReadonlyMap<string, AgentMeta>
  activities: ReadonlyMap<string, ToolActivity | null>
  quotaPaused: boolean
  now: string
}

/**
 * 算出每個 agent 的狀態。優先順序：
 * running > paused（工作被中斷）> queued（公司暫停時顯示 paused/company；額度暫停時仍顯示排第幾）
 * > waiting_user／waiting_handoff > idle
 */
export function computeAgentStatuses(input: StatusInput): AgentStatus[] {
  const { companies, departments, runs, meta, activities } = input
  const byAgent = new Map<string, AgentRun[]>()
  for (const r of runs) {
    const k = agentKeyOf(r)
    const list = byAgent.get(k) ?? []
    list.push(r)
    byAgent.set(k, list)
  }
  // 排第幾位：只算能開始的（公司營運中）
  const positions = new Map<string, number>()
  orderQueue(runs, companies)
    .filter((r) => isEligible(r, companies))
    .forEach((r, i) => positions.set(r.id, i + 1))

  const out: AgentStatus[] = []
  for (const [companyId, depts] of departments) {
    const company = companies.get(companyId)
    if (!company || company.status === 'archived') continue
    for (const d of depts) {
      for (const a of d.agents) {
        const key = { companyId, departmentId: d.id, agentId: a.id }
        const k = agentKeyOf(key)
        const list = byAgent.get(k) ?? []
        const m = meta.get(k)
        const running = list.find((r) => r.status === 'running')
        const paused = list.find((r) => r.status === 'paused')
        const queued = list.find((r) => r.status === 'queued')
        let state: AgentStatus['state'] = m?.state ?? 'idle'
        let runId: string | null = m?.lastRunId ?? null
        let pausedReason: PauseReason | null = null
        let queuePosition: number | null = null
        let activity: ToolActivity | null = null
        if (running) {
          state = 'running'
          runId = running.id
          activity = activities.get(running.id) ?? null
        } else if (paused) {
          state = 'paused'
          runId = paused.id
          pausedReason = paused.pausedReason
        } else if (queued) {
          runId = queued.id
          if (company.status !== 'active') {
            state = 'paused'
            pausedReason = 'company'
          } else {
            state = 'queued'
            queuePosition = positions.get(queued.id) ?? null
          }
        }
        out.push({
          ...key,
          departmentName: d.name,
          agentName: a.name,
          toolProfile: a.toolProfile ?? d.toolProfile ?? null,
          promptFile: a.promptFile ?? null,
          sdkTools: a.sdkTools ?? d.sdkTools ?? [],
          state,
          queuePosition,
          runId,
          activity,
          question: state === 'waiting_user' ? (m?.question ?? null) : null,
          waitingFor: state === 'waiting_handoff' ? (m?.waitingFor ?? null) : null,
          pausedReason,
          lastOutcome: m?.lastOutcome ?? null,
          updatedAt: m?.updatedAt ?? input.now,
        })
      }
    }
  }
  return out
}
