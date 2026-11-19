import type { AgentState, AgentStatus, QuotaPause, ToolKind } from '@pixel-ai-office/shared'
import { agentQuotaPauseLabel } from '@/building/quota'
import type { CharacterAnimName } from './assetPack'

/**
 * agent 狀態 → 角色動作（docs/00「角色動作」與 docs/07 的對照表）。純函式，好測。
 *
 * - running：回自己座位工作；工具種類決定動作（reading 看資料、typing 打字、running 打字較快）
 * - waiting_handoff：坐在自己椅子上轉圈圈（等別的部門交付）
 * - waiting_user：坐在座位，頭上「!」（等使用者回答）
 * - idle：在公司閒晃（茶水間、會議桌、貓窩），偶爾逗貓
 * - queued：坐在座位等，頭上「…」與第幾位
 * - paused：坐在座位打瞌睡「Zzz」，整個角色變暗
 */

export type BehaviorKind = 'work' | 'spin' | 'alert' | 'wander' | 'queue' | 'sleep'
export type Bubble = 'alert' | 'waiting' | 'sleep' | null

export interface Behavior {
  kind: BehaviorKind
  /** 要去哪裡：自己的座位，或在公司裡閒晃 */
  goal: 'seat' | 'roam'
  /** 到了座位之後用哪個動畫 */
  seatedAnim: CharacterAnimName
  /** 動畫速度倍數（running 的工具打字比較快） */
  speed: number
  /** 坐著時一直轉方向（轉椅子） */
  spin: boolean
  bubble: Bubble
  /** 泡泡旁的小字（例如排第幾位） */
  bubbleText: string | null
  /** 變暗（暫停） */
  dim: boolean
  /** 螢幕要不要亮 */
  screenOn: boolean
}

export const STATE_LABEL: Record<AgentState, string> = {
  idle: '閒置',
  queued: '排隊中',
  running: '工作中',
  waiting_user: '等你回答',
  waiting_handoff: '等別的部門交付',
  paused: '暫停',
}

export const TOOL_KIND_LABEL: Record<ToolKind, string> = {
  reading: '看資料',
  typing: '寫東西',
  running: '跑指令',
}

type StatusLike = Pick<AgentStatus, 'state' | 'activity' | 'queuePosition' | 'pausedReason'>

export function behaviorFor(status: StatusLike): Behavior {
  const base: Behavior = {
    kind: 'wander',
    goal: 'seat',
    seatedAnim: 'sit',
    speed: 1,
    spin: false,
    bubble: null,
    bubbleText: null,
    dim: false,
    screenOn: false,
  }
  switch (status.state) {
    case 'running': {
      const kind = status.activity?.kind ?? 'typing'
      return {
        ...base,
        kind: 'work',
        seatedAnim: kind === 'reading' ? 'read' : 'type',
        speed: kind === 'running' ? 1.8 : 1,
        screenOn: true,
      }
    }
    case 'waiting_handoff':
      return { ...base, kind: 'spin', spin: true }
    case 'waiting_user':
      return { ...base, kind: 'alert', bubble: 'alert', screenOn: true }
    case 'queued':
      return {
        ...base,
        kind: 'queue',
        bubble: 'waiting',
        bubbleText: status.queuePosition ? `#${status.queuePosition}` : null,
      }
    case 'paused':
      return {
        ...base,
        kind: 'sleep',
        bubble: 'sleep',
        bubbleText:
          status.pausedReason === 'quota'
            ? '額度'
            : status.pausedReason === 'company'
              ? '公司暫停'
              : null,
        dim: true,
      }
    case 'idle':
    default:
      return { ...base, kind: 'wander', goal: 'roam' }
  }
}

/**
 * 給人看的狀態說明（tooltip、側邊面板、清單）。
 * quotaPause = 目前的額度暫停紀錄：已達上限時額度暫停寫「額度已達上限（重置 …）」，否則寫「額度不足」。
 */
export function describeStatus(
  status: StatusLike & Pick<AgentStatus, 'question' | 'waitingFor'>,
  departmentName?: (id: string) => string,
  quotaPause?: Pick<QuotaPause, 'hardLimit' | 'snapshot'> | null,
): string {
  const label = STATE_LABEL[status.state]
  switch (status.state) {
    case 'running':
      return status.activity
        ? `${label}：${TOOL_KIND_LABEL[status.activity.kind]}（${status.activity.tool}${status.activity.detail ? ` ${status.activity.detail}` : ''}）`
        : label
    case 'waiting_handoff':
      return status.waitingFor
        ? `${label}：等「${departmentName?.(status.waitingFor) ?? status.waitingFor}」`
        : label
    case 'waiting_user':
      return status.question ? `${label}：${status.question}` : label
    case 'queued':
      return status.queuePosition ? `${label}（第 ${status.queuePosition} 位）` : label
    case 'paused':
      if (status.pausedReason === 'quota') {
        const q = agentQuotaPauseLabel(quotaPause)
        // 已達上限的標籤本身有括號（重置時間），改用冒號避免括號套括號
        return q === '額度不足' ? `${label}（額度不足）` : `${label}：${q}`
      }
      return status.pausedReason === 'company' ? `${label}（公司暫停）` : label
    default:
      return label
  }
}
