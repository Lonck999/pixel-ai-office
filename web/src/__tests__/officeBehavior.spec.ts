import { describe, expect, it } from 'vitest'
import type { AgentStatus } from '@pixel-ai-office/shared'
import { behaviorFor, describeStatus } from '../office/behavior'

// agent 狀態 → 角色動作（#66）

function status(over: Partial<AgentStatus> = {}): AgentStatus {
  return {
    companyId: 'acme',
    departmentId: 'requirements',
    agentId: 'requirements-1',
    departmentName: '需求部門',
    agentName: '需求分析',
    toolProfile: null,
    promptFile: null,
    sdkTools: [],
    state: 'idle',
    queuePosition: null,
    runId: null,
    activity: null,
    question: null,
    waitingFor: null,
    pausedReason: null,
    lastOutcome: null,
    updatedAt: '2026-11-19T00:00:00.000Z',
    ...over,
  }
}

describe('狀態 → 動作', () => {
  it('running：回座位工作，工具種類決定動畫，螢幕亮', () => {
    const typing = behaviorFor(
      status({ state: 'running', activity: { tool: 'Edit', kind: 'typing', detail: null } }),
    )
    expect(typing).toMatchObject({
      kind: 'work',
      goal: 'seat',
      seatedAnim: 'type',
      screenOn: true,
      bubble: null,
    })
    const reading = behaviorFor(
      status({ state: 'running', activity: { tool: 'Read', kind: 'reading', detail: 'a.md' } }),
    )
    expect(reading.seatedAnim).toBe('read')
    const running = behaviorFor(
      status({ state: 'running', activity: { tool: 'Bash', kind: 'running', detail: 'npm test' } }),
    )
    expect(running.seatedAnim).toBe('type')
    expect(running.speed).toBeGreaterThan(1)
    // 還沒用工具：打字
    expect(behaviorFor(status({ state: 'running' })).seatedAnim).toBe('type')
  })

  it('waiting_handoff：坐在自己椅子上轉圈圈', () => {
    expect(behaviorFor(status({ state: 'waiting_handoff', waitingFor: 'planning' }))).toMatchObject(
      {
        kind: 'spin',
        goal: 'seat',
        spin: true,
        bubble: null,
      },
    )
  })

  it('waiting_user：在座位，頭上驚嘆號', () => {
    expect(behaviorFor(status({ state: 'waiting_user', question: '給誰用？' }))).toMatchObject({
      kind: 'alert',
      goal: 'seat',
      bubble: 'alert',
      spin: false,
    })
  })

  it('idle：閒晃', () => {
    expect(behaviorFor(status({ state: 'idle' }))).toMatchObject({
      kind: 'wander',
      goal: 'roam',
      bubble: null,
    })
  })

  it('queued：座位上「…」與排第幾位', () => {
    expect(behaviorFor(status({ state: 'queued', queuePosition: 2 }))).toMatchObject({
      kind: 'queue',
      bubble: 'waiting',
      bubbleText: '#2',
    })
  })

  it('paused：Zzz、變暗，標出原因', () => {
    expect(behaviorFor(status({ state: 'paused', pausedReason: 'quota' }))).toMatchObject({
      kind: 'sleep',
      bubble: 'sleep',
      dim: true,
      bubbleText: '額度',
    })
    expect(behaviorFor(status({ state: 'paused', pausedReason: 'company' })).bubbleText).toBe(
      '公司暫停',
    )
  })

  it('給人看的狀態說明', () => {
    const name = (id: string): string => ({ planning: '規劃部門' })[id] ?? id
    expect(describeStatus(status({ state: 'waiting_handoff', waitingFor: 'planning' }), name)).toBe(
      '等別的部門交付：等「規劃部門」',
    )
    expect(
      describeStatus(
        status({ state: 'running', activity: { tool: 'Read', kind: 'reading', detail: 'a.md' } }),
      ),
    ).toBe('工作中：看資料（Read a.md）')
    expect(describeStatus(status({ state: 'waiting_user', question: '給誰用？' }))).toBe(
      '等你回答：給誰用？',
    )
    expect(describeStatus(status({ state: 'queued', queuePosition: 3 }))).toBe('排隊中（第 3 位）')
    expect(describeStatus(status({ state: 'paused', pausedReason: 'quota' }))).toBe(
      '暫停（額度不足）',
    )
  })
})
