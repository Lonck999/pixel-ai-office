import type {
  DepartmentConfig,
  DepartmentsFile,
  FlowConfig,
  FlowEdge,
  FlowNode,
  FlowsFile,
  HandoffRequest,
} from '@pixel-ai-office/shared'

/**
 * 流程圖的查詢（純函式）。流程引擎所有「下一關是誰」都從 flows.json＋departments.json 算，
 * 不寫死任何部門 id。
 */

export type DepartmentNode = Extract<FlowNode, { type: 'department' }>

export function findFlow(flows: FlowsFile, flowId: string): FlowConfig | undefined {
  return flows.flows.find((f) => f.id === flowId)
}

export function findNode(flow: FlowConfig, nodeId: string): FlowNode | undefined {
  return flow.nodes.find((n) => n.id === nodeId)
}

export function outEdges(flow: FlowConfig, nodeId: string, kind?: FlowEdge['kind']): FlowEdge[] {
  return flow.edges.filter((e) => e.from === nodeId && (kind === undefined || e.kind === kind))
}

export function startNode(flow: FlowConfig): FlowNode | undefined {
  return flow.nodes.find((n) => n.type === 'start')
}

export function findDepartment(
  departments: DepartmentsFile,
  id: string,
): DepartmentConfig | undefined {
  return departments.departments.find((d) => d.id === id)
}

/**
 * 案件負責部門（收件、開案、轉問題給使用者、找使用者處理退件太多次／卡住、回報）：
 * 開案流程起點之後的第一個部門節點（預設就是專案經理）
 */
export function ownerDepartmentId(flows: FlowsFile): string | null {
  const flow = findFlow(flows, flows.entryFlow)
  if (!flow) return null
  const start = startNode(flow)
  if (!start) return null
  for (const e of outEdges(flow, start.id, 'handoff')) {
    const n = findNode(flow, e.to)
    if (n?.type === 'department') return n.department
  }
  return null
}

/** 這個節點做完是不是交給使用者確認關卡（規劃書） */
export function feedsGate(flow: FlowConfig, nodeId: string): boolean {
  return outEdges(flow, nodeId, 'handoff').some((e) => findNode(flow, e.to)?.type === 'userGate')
}

/** 工作項目拆分節點與它交出去的下一個部門節點（使用者結案前退回時，新工作項目從這裡開始） */
export function splitTarget(
  flow: FlowConfig,
): { split: DepartmentNode; target: DepartmentNode } | null {
  const split = flow.nodes.find(
    (n): n is DepartmentNode => n.type === 'department' && n.workItems === 'split',
  )
  if (!split) return null
  for (const e of outEdges(flow, split.id, 'handoff')) {
    const t = findNode(flow, e.to)
    if (t?.type === 'department') return { split, target: t }
  }
  return null
}

export interface ResolvedRequest {
  request: HandoffRequest
  departmentId: string
  agentId: string | null
  /** 流程圖上的目標節點；技能需求單不在圖上 → null */
  nodeId: string | null
}

/**
 * 檢查交付裡的請求合不合流程圖：
 * - query／discuss／notify：這個節點要有同種類的邊連到該部門（雙向邊反過來也算）
 * - skill：對方部門要有 reachableFromAnyDepartment（任何部門都能找）
 * 回傳解析後的目標，或中文錯誤。
 */
export function resolveRequest(
  departments: DepartmentsFile,
  flow: FlowConfig | undefined,
  fromNodeId: string | null,
  req: HandoffRequest,
): ResolvedRequest | { error: string } {
  const dept = findDepartment(departments, req.to)
  if (!dept) return { error: `沒有部門「${req.to}」` }
  if (req.agent && !dept.agents.some((a) => a.id === req.agent)) {
    return { error: `部門「${dept.name}」沒有 agent「${req.agent}」` }
  }
  if (req.kind === 'skill') {
    if (!dept.permissions.reachableFromAnyDepartment) {
      return { error: `「${dept.name}」不是任何部門都能直接找的部門，不能發技能需求單` }
    }
    return { request: req, departmentId: dept.id, agentId: req.agent ?? null, nodeId: null }
  }
  if (!flow || !fromNodeId) {
    return { error: `${req.kind} 要照流程圖的邊，但這一步不在流程圖上` }
  }
  for (const e of flow.edges) {
    if (e.kind !== req.kind) continue
    const other =
      e.from === fromNodeId ? e.to : e.bidirectional && e.to === fromNodeId ? e.from : null
    if (!other) continue
    const n = findNode(flow, other)
    if (n?.type !== 'department' || n.department !== dept.id) continue
    if (req.agent && n.agent && n.agent !== req.agent) continue
    return {
      request: req,
      departmentId: dept.id,
      agentId: req.agent ?? n.agent ?? null,
      nodeId: n.id,
    }
  }
  return {
    error: `流程「${flow.id}」上節點「${fromNodeId}」沒有 ${req.kind} 的邊連到「${dept.name}」${req.agent ? `（${req.agent}）` : ''}`,
  }
}
