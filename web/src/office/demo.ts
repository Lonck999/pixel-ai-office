import type { AgentState, AgentStatus, OfficeDepartment, ToolKind } from '@pixel-ai-office/shared'
import type { Rng } from './world'

/**
 * 示範模式（網址加 ?demo=30）：不連 agent 執行層，前端自己產生 N 個假 agent，
 * 每隔幾秒隨機換狀態。用來測效能（10～30 個角色）與看各種動作，不會呼叫任何 AI。
 */

const STATES: AgentState[] = [
  'running',
  'running',
  'running',
  'idle',
  'idle',
  'waiting_handoff',
  'waiting_user',
  'queued',
  'paused',
]
const KINDS: ToolKind[] = ['reading', 'typing', 'running']
const TOOLS: Record<ToolKind, string> = { reading: 'Read', typing: 'Edit', running: 'Bash' }

export interface DemoAgent {
  status: AgentStatus
  name: string
  departmentName: string
}

export function makeDemoAgents(
  companyId: string,
  departments: OfficeDepartment[],
  count: number,
  rng: Rng,
  now = new Date(),
): DemoAgent[] {
  const out: DemoAgent[] = []
  if (!departments.length) return out
  for (let i = 0; i < count; i++) {
    const d = departments[i % departments.length]!
    const real = d.agents[Math.floor(i / departments.length)]
    const agentId = real?.id ?? `${d.id}-demo-${Math.floor(i / departments.length) + 1}`
    const name = real?.name ?? `${d.name} ${Math.floor(i / departments.length) + 1}`
    out.push({
      name,
      departmentName: d.name,
      status: randomStatus(companyId, d.id, d.name, agentId, name, rng, now),
    })
  }
  return out
}

export function randomStatus(
  companyId: string,
  departmentId: string,
  departmentName: string,
  agentId: string,
  agentName: string,
  rng: Rng,
  now = new Date(),
): AgentStatus {
  const state = STATES[Math.floor(rng() * STATES.length)]!
  const kind = KINDS[Math.floor(rng() * KINDS.length)]!
  return {
    companyId,
    departmentId,
    agentId,
    departmentName,
    agentName,
    toolProfile: null,
    promptFile: null,
    sdkTools: [],
    state,
    queuePosition: state === 'queued' ? 1 + Math.floor(rng() * 3) : null,
    runId: state === 'idle' ? null : `demo-run-${agentId}`,
    activity: state === 'running' ? { tool: TOOLS[kind], kind, detail: '示範用' } : null,
    question: state === 'waiting_user' ? '（示範）這個功能主要給誰用？' : null,
    waitingFor: state === 'waiting_handoff' ? 'planning' : null,
    pausedReason: state === 'paused' ? 'quota' : null,
    lastOutcome: null,
    updatedAt: now.toISOString(),
  }
}
