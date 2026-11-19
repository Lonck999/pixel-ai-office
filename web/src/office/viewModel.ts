import type { AgentStatus, QuotaPause } from '@pixel-ai-office/shared'
import { describeStatus } from './behavior'
import { currentWork } from './officeFeed'
import type { OfficeFeedState } from './officeFeed'
import { departmentColor } from './palette'

/** 畫面元件（提示、清單）要顯示的資料，從即時狀態整理出來 */

export interface TooltipInfo {
  name: string
  departmentName: string
  stateText: string
  work: string | null
  lastEvent: string | null
  color: string
}

export interface AgentListItem {
  agentId: string
  name: string
  departmentName: string
  stateText: string
  state: string
  color: string
}

/** 目前的額度暫停紀錄（沒有暫停是 null）：分辨「額度已達上限」與「額度不足」 */
export type QuotaPauseLike = Pick<QuotaPause, 'hardLimit' | 'snapshot'> | null | undefined

export function stateTextOf(
  agent: AgentStatus,
  departmentName: (id: string) => string,
  quotaPause?: QuotaPauseLike,
): string {
  return describeStatus(agent, departmentName, quotaPause)
}

export function tooltipInfo(
  state: OfficeFeedState,
  agentId: string,
  departmentName: (id: string) => string,
  quotaPause?: QuotaPauseLike,
): TooltipInfo | null {
  const a = state.agents[agentId]
  if (!a) return null
  const work = currentWork(state, agentId)
  return {
    name: a.agentName,
    departmentName: a.departmentName,
    stateText: stateTextOf(a, departmentName, quotaPause),
    work: work ? `${work.caseTitle}${work.workItem ? `／${work.workItem}` : ''}` : null,
    lastEvent: state.events[agentId]?.[0]?.text ?? null,
    color: departmentColor(a.departmentId),
  }
}

/** 清單依部門順序、再依名字排 */
export function listItems(
  state: OfficeFeedState,
  departmentOrder: string[],
  departmentName: (id: string) => string,
  quotaPause?: QuotaPauseLike,
): AgentListItem[] {
  const rank = (id: string): number => {
    const i = departmentOrder.indexOf(id)
    return i === -1 ? 999 : i
  }
  return Object.values(state.agents)
    .sort(
      (a, b) =>
        rank(a.departmentId) - rank(b.departmentId) || a.agentName.localeCompare(b.agentName),
    )
    .map((a) => ({
      agentId: a.agentId,
      name: a.agentName,
      departmentName: a.departmentName,
      stateText: stateTextOf(a, departmentName, quotaPause),
      state: a.state,
      color: departmentColor(a.departmentId),
    }))
}
