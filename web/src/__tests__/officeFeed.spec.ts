import { describe, expect, it } from 'vitest'
import type { AgentStatus, CaseQuestion, FlowCase, PlatformEvent } from '@pixel-ai-office/shared'
import {
  applySnapshot,
  currentWork,
  emptyFeed,
  hasUnknownRuns,
  mergeRunEvents,
  openQuestionsFor,
  reduceFeed,
} from '../office/officeFeed'

// SSE reducer（#66）：亂序、重連、去重、問題狀態

function agent(over: Partial<AgentStatus> = {}): AgentStatus {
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

function question(over: Partial<CaseQuestion> = {}): CaseQuestion {
  return {
    id: 'q1',
    caseId: 'case-1',
    companyId: 'acme',
    kind: 'requirement',
    askedBy: { departmentId: 'requirements', agentId: 'requirements-1' },
    via: null,
    text: '給誰用？',
    status: 'open',
    answer: null,
    stepId: null,
    workItemId: null,
    note: null,
    choices: [],
    choice: null,
    createdAt: '2026-11-19T00:00:00.000Z',
    answeredAt: null,
    lastReminderAt: null,
    reminderCount: 0,
    ...over,
  } as CaseQuestion
}

const statusEv = (a: AgentStatus): PlatformEvent => ({ type: 'agent.status', agent: a })

describe('officeFeed reducer', () => {
  it('agent.status 依 updatedAt：晚到的舊事件不會蓋掉新狀態', () => {
    let s = emptyFeed('acme')
    s = reduceFeed(s, statusEv(agent({ state: 'running', updatedAt: '2026-11-19T00:00:05.000Z' })))
    s = reduceFeed(s, statusEv(agent({ state: 'queued', updatedAt: '2026-11-19T00:00:03.000Z' })))
    expect(s.agents['requirements-1']!.state).toBe('running')
    s = reduceFeed(
      s,
      statusEv(agent({ state: 'waiting_user', updatedAt: '2026-11-19T00:00:06.000Z' })),
    )
    expect(s.agents['requirements-1']!.state).toBe('waiting_user')
  })

  it('別家公司的事件不收', () => {
    const s = reduceFeed(emptyFeed('acme'), statusEv(agent({ companyId: 'other' })))
    expect(s.agents).toEqual({})
  })

  it('重新連線：快照比已收到的事件舊就不覆蓋，比較新就覆蓋', () => {
    let s = reduceFeed(
      emptyFeed('acme'),
      statusEv(agent({ state: 'running', updatedAt: '2026-11-19T00:00:10.000Z' })),
    )
    s = applySnapshot(s, {
      agents: [
        agent({ state: 'idle', updatedAt: '2026-11-19T00:00:01.000Z' }),
        agent({ agentId: 'planning-1', departmentId: 'planning', state: 'waiting_handoff' }),
      ],
    })
    expect(s.agents['requirements-1']!.state).toBe('running')
    expect(s.agents['planning-1']!.state).toBe('waiting_handoff')
    s = applySnapshot(s, {
      agents: [agent({ state: 'idle', updatedAt: '2026-11-19T00:01:00.000Z' })],
    })
    expect(s.agents['requirements-1']!.state).toBe('idle')
  })

  it('run.event 依 runId＋seq 去重、新的在前；補抓的歷史也不重複', () => {
    let s = emptyFeed('acme')
    const ev = (seq: number, ts: string): PlatformEvent =>
      ({
        type: 'run.event',
        runId: 'r1',
        companyId: 'acme',
        departmentId: 'requirements',
        agentId: 'requirements-1',
        event: { v: 1, seq, ts, type: 'notice', message: `第 ${seq} 個` },
      }) as PlatformEvent
    s = reduceFeed(s, ev(2, '2026-11-19T00:00:02.000Z'))
    s = reduceFeed(s, ev(1, '2026-11-19T00:00:01.000Z'))
    s = reduceFeed(s, ev(2, '2026-11-19T00:00:02.000Z'))
    expect(s.events['requirements-1']!.map((l) => l.key)).toEqual(['r1:2', 'r1:1'])
    s = mergeRunEvents(s, 'requirements-1', 'r1', [
      { v: 1, seq: 1, ts: '2026-11-19T00:00:01.000Z', type: 'notice', message: '第 1 個' },
      { v: 1, seq: 3, ts: '2026-11-19T00:00:03.000Z', type: 'notice', message: '第 3 個' },
    ] as never)
    expect(s.events['requirements-1']!.map((l) => l.key)).toEqual(['r1:3', 'r1:2', 'r1:1'])
    expect(s.events['requirements-1']![0]!.text).toContain('第 3 個')
  })

  it('問題：回答後，晚到的 question.opened 不會變回待回答', () => {
    let s = emptyFeed('acme')
    s = reduceFeed(s, { type: 'question.updated', question: question({ status: 'answered' }) })
    s = reduceFeed(s, { type: 'question.opened', question: question({ status: 'open' }) })
    expect(s.questions.q1!.status).toBe('answered')
    expect(openQuestionsFor(s, 'requirements-1')).toEqual([])
  })

  it('專案經理轉給使用者的問題也算在專案經理身上', () => {
    let s = emptyFeed('acme')
    s = reduceFeed(s, {
      type: 'question.opened',
      question: question({
        id: 'q2',
        askedBy: { departmentId: 'development', agentId: 'development-1' },
        via: { departmentId: 'pm', agentId: 'pm-1' },
      }),
    })
    expect(openQuestionsFor(s, 'pm-1').map((q) => q.id)).toEqual(['q2'])
    expect(openQuestionsFor(s, 'development-1').map((q) => q.id)).toEqual(['q2'])
  })

  it('從案件快照與時間軸知道 agent 在做哪個案件、哪個工作項目', () => {
    let s = reduceFeed(emptyFeed('acme'), statusEv(agent({ state: 'running', runId: 'run-9' })))
    expect(hasUnknownRuns(s)).toBe(true)
    expect(hasUnknownRuns(s, new Set(['run-9']))).toBe(false)
    s = applySnapshot(s, {
      cases: [
        {
          id: 'case-1',
          companyId: 'acme',
          title: '記帳工具',
          status: 'active',
          workItems: [{ id: 'w1', title: '工作項目 1：主要功能' }],
          steps: [{ runIds: ['run-9'], workItemId: 'w1' }],
        } as unknown as FlowCase,
      ],
    })
    expect(hasUnknownRuns(s)).toBe(false)
    expect(currentWork(s, 'requirements-1')).toEqual({
      caseId: 'case-1',
      caseTitle: '記帳工具',
      workItem: '工作項目 1：主要功能',
    })
    // 案件改名
    s = reduceFeed(s, {
      type: 'case.updated',
      case: { id: 'case-1', companyId: 'acme', title: '記帳工具 v2', status: 'active' },
    } as PlatformEvent)
    expect(currentWork(s, 'requirements-1')!.caseTitle).toBe('記帳工具 v2')
  })

  it('時間軸帶 runId：記下 run 屬於哪個案件', () => {
    const s = reduceFeed(emptyFeed('acme'), {
      type: 'case.timeline',
      caseId: 'case-7',
      companyId: 'acme',
      entry: {
        at: '2026-11-19T00:00:00.000Z',
        type: 'dispatch',
        message: '派給需求部門',
        handoffId: null,
        questionId: null,
        gateId: null,
        stepId: 's1',
        runId: 'run-1',
      },
    })
    expect(s.runs['run-1']).toEqual({ caseId: 'case-7', workItemId: null })
  })
})
