import { describe, expect, it } from 'vitest'
import type { AgentRun } from '@pixel-ai-office/shared'
import { computeAgentStatuses, orderQueue, pickRunsToStart } from '../agents/scheduler.ts'
import type { CompanyInfo } from '../agents/scheduler.ts'
import { DEPTS } from './fakeAgents.ts'

const T = '2026-11-18T00:00:00.000Z'

function run(id: string, companyId: string, seq: number, over: Partial<AgentRun> = {}): AgentRun {
  return {
    id,
    companyId,
    departmentId: 'research',
    agentId: `a${seq}`,
    prompt: 'p',
    mode: 'fake',
    fake: null,
    claude: null,
    workdir: null,
    status: 'queued',
    seq,
    attempt: 0,
    pausedReason: null,
    createdAt: T,
    startedAt: null,
    finishedAt: null,
    outcome: null,
    summary: null,
    question: null,
    error: null,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    eventCount: 0,
    ...over,
  }
}

function companies(
  ...list: Array<Partial<CompanyInfo> & { id: string }>
): Map<string, CompanyInfo> {
  return new Map(
    list.map((c) => [
      c.id,
      { name: c.id, status: 'active', priority: false, containerName: `pao-company-${c.id}`, ...c },
    ]),
  )
}

describe('排隊順序（純函式）', () => {
  const cs = companies(
    { id: 'a' },
    { id: 'b' },
    { id: 'p1', priority: true },
    { id: 'p2', priority: true },
  )

  it('先來先跑；優先公司插到最前面，優先公司之間先來先跑', () => {
    const runs = [
      run('1', 'a', 1),
      run('2', 'p2', 2),
      run('3', 'b', 3),
      run('4', 'p1', 4),
      run('5', 'a', 5),
    ]
    expect(orderQueue(runs, cs).map((r) => r.id)).toEqual(['2', '4', '1', '3', '5'])
  })

  it('只排 queued；running／paused／已結束的不算', () => {
    const runs = [
      run('1', 'a', 1, { status: 'running' }),
      run('2', 'a', 2, { status: 'paused', pausedReason: 'quota' }),
      run('3', 'a', 3),
      run('4', 'a', 4, { status: 'succeeded' }),
    ]
    expect(orderQueue(runs, cs).map((r) => r.id)).toEqual(['3'])
  })

  it('最多填滿 3 個名額', () => {
    const runs = [1, 2, 3, 4, 5].map((i) => run(String(i), 'a', i))
    expect(pickRunsToStart(runs, cs, 0, 3, false).map((r) => r.id)).toEqual(['1', '2', '3'])
    expect(pickRunsToStart(runs, cs, 2, 3, false).map((r) => r.id)).toEqual(['1'])
    expect(pickRunsToStart(runs, cs, 3, 3, false)).toEqual([])
  })

  it('暫停中的公司跳過（不擋後面的）；額度暫停時一個都不挑', () => {
    const cs2 = companies({ id: 'a', status: 'paused' }, { id: 'b' })
    const runs = [run('1', 'a', 1), run('2', 'b', 2), run('3', 'a', 3), run('4', 'b', 4)]
    expect(pickRunsToStart(runs, cs2, 0, 3, false).map((r) => r.id)).toEqual(['2', '4'])
    expect(pickRunsToStart(runs, cs2, 0, 3, true)).toEqual([])
  })
})

describe('agent 狀態（純函式）', () => {
  it('依公司設定列出所有 agent，閒置為預設；排隊位置只算能開始的', () => {
    const cs = companies({ id: 'a' }, { id: 'z', status: 'archived' })
    const runs = [
      run('1', 'a', 1, {
        departmentId: 'research',
        agentId: 'requirement-research',
        status: 'running',
      }),
      run('2', 'a', 2, { departmentId: 'research', agentId: 'tech-research' }),
      run('3', 'a', 3, { departmentId: 'development', agentId: 'developer' }),
    ]
    const list = computeAgentStatuses({
      companies: cs,
      departments: new Map([
        ['a', DEPTS],
        ['z', DEPTS],
      ]),
      runs,
      meta: new Map([
        [
          'a/verification/verifier',
          {
            state: 'waiting_user',
            question: 'Q？',
            waitingFor: null,
            lastOutcome: 'ok',
            lastRunId: 'r0',
            updatedAt: T,
          },
        ],
      ]),
      activities: new Map([['1', { tool: 'Bash', kind: 'running', detail: 'npm test' }]]),
      quotaPaused: false,
      now: T,
    })
    // 封存公司不列
    expect(list.every((s) => s.companyId === 'a')).toBe(true)
    expect(list).toHaveLength(4)
    const by = (agentId: string) => list.find((s) => s.agentId === agentId)!
    expect(by('requirement-research')).toMatchObject({
      state: 'running',
      activity: { tool: 'Bash' },
      departmentName: '資料蒐集',
    })
    expect(by('tech-research')).toMatchObject({ state: 'queued', queuePosition: 1 })
    expect(by('developer')).toMatchObject({ state: 'queued', queuePosition: 2 })
    expect(by('verifier')).toMatchObject({ state: 'waiting_user', question: 'Q？' })
  })
})
