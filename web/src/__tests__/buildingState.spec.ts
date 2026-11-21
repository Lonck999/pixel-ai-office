import { describe, expect, it } from 'vitest'
import type {
  AgentState,
  AgentStatus,
  CaseGate,
  CaseQuestion,
  CaseSummary,
  CompanyRecord,
  QuotaStatus,
} from '@pixel-ai-office/shared'
import {
  agentsOf,
  allQuestions,
  applyBuildingSnapshot,
  emptyBuildingFeed,
  reduceBuilding,
} from '../building/buildingFeed'
import {
  casePhase,
  floorStatusText,
  floorSummary,
  orderFloors,
  windowStateOf,
} from '../building/floorState'
import { aggregateInbox, answerHref, gateTitle, waitedText } from '../building/inbox'
import { clampPercent, quotaBars, quotaLevel, quotaPauseText } from '../building/quota'
import { reconnectDelay } from '../building/useBuildingFeed'
import { emptyFeed, reduceFeed } from '../office/officeFeed'

// 大樓總覽的狀態對應、待你處理清單、額度條、SSE reducer（#67）

const T0 = '2026-11-19T00:00:00.000Z'
const T1 = '2026-11-19T00:01:00.000Z'
const T2 = '2026-11-19T00:02:00.000Z'

function company(id: string, over: Partial<CompanyRecord> = {}): CompanyRecord {
  return {
    schemaVersion: 1,
    id,
    name: `公司 ${id}`,
    floor: 1,
    status: 'active',
    priority: false,
    settings: { requireUserConfirmPlan: true, escalationPolicy: 'reassign-then-ask-user' },
    templateId: 'default',
    createdAt: T0,
    updatedAt: T0,
    container: { name: `pao-company-${id}`, state: 'running', lastError: null },
    source: null,
    timeline: [],
    environment: { envs: [], image: null, probe: null, detected: null },
    ...over,
  }
}

function agent(companyId: string, agentId: string, state: AgentState, at = T0): AgentStatus {
  return {
    companyId,
    departmentId: 'dev',
    agentId,
    departmentName: '開發部門',
    agentName: agentId,
    toolProfile: null,
    promptFile: null,
    sdkTools: [],
    state,
    queuePosition: state === 'queued' ? 1 : null,
    runId: null,
    activity: null,
    question: null,
    waitingFor: null,
    pausedReason: state === 'paused' ? 'quota' : null,
    lastOutcome: null,
    updatedAt: at,
  }
}

function question(
  companyId: string,
  id: string,
  status: CaseQuestion['status'] = 'open',
  createdAt = T0,
): CaseQuestion {
  return {
    id,
    caseId: `case-${companyId}`,
    companyId,
    kind: 'agent',
    askedBy: { departmentId: 'requirements', agentId: 'req-1' },
    via: { departmentId: 'pm', agentId: 'pm-1' },
    text: '這個功能給誰用？',
    status,
    answer: null,
    stepId: null,
    workItemId: null,
    note: null,
    choices: [],
    createdAt,
  } as unknown as CaseQuestion
}

function gate(
  companyId: string,
  id: string,
  status: CaseGate['status'] = 'open',
  createdAt = T1,
): CaseGate {
  return {
    id,
    caseId: `case-${companyId}`,
    companyId,
    kind: 'plan',
    flowId: 'requirement-to-plan',
    nodeId: 'user-confirm',
    handoffId: null,
    options: [],
    status,
    chosenOptionId: null,
    comment: null,
    auto: false,
    changeRequestId: null,
    skillId: null,
    skillVersion: null,
    detail: null,
    createdAt,
    resolvedAt: null,
    lastReminderAt: null,
    reminderCount: 0,
  }
}

function caseSummary(companyId: string, over: Partial<CaseSummary> = {}): CaseSummary {
  return {
    id: `case-${companyId}`,
    companyId,
    title: `案件 ${companyId}`,
    status: 'active',
    flowId: 'requirement-to-plan',
    openQuestions: 0,
    openGates: 0,
    workItems: { total: 0, done: 0 },
    requirementVersion: null,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  }
}

function quota(over: Partial<QuotaStatus> = {}): QuotaStatus {
  return {
    pauseAtPercent: 20,
    paused: null,
    snapshot: {
      source: 'fake',
      fiveHour: { remainingPercent: 63, resetsAt: null },
      weekly: { remainingPercent: 30, resetsAt: '2026-11-20T08:00:00.000Z' },
      updatedAt: T0,
    },
    ...over,
  }
}

describe('窗戶與標示的對應', () => {
  it('工作中／等你 → 亮；排隊／等交付 → 半亮；閒置 → 暗；暫停 → 百葉窗', () => {
    expect(windowStateOf('running', false)).toBe('lit')
    expect(windowStateOf('waiting_user', false)).toBe('lit')
    expect(windowStateOf('queued', false)).toBe('soft')
    expect(windowStateOf('waiting_handoff', false)).toBe('soft')
    expect(windowStateOf('idle', false)).toBe('off')
    expect(windowStateOf('paused', false)).toBe('blinds')
    // 公司暫停：整層拉下百葉窗
    for (const s of ['running', 'idle', 'queued'] as const)
      expect(windowStateOf(s, true)).toBe('blinds')
  })

  it('樓層摘要：各狀態人數、驚嘆號（agent 等你、問題、確認關卡）、排隊數、目前階段', () => {
    const f = floorSummary({
      company: company('a', { priority: true }),
      level: 2,
      agents: [
        agent('a', 'x', 'running'),
        agent('a', 'y', 'queued'),
        agent('a', 'z', 'waiting_user'),
        agent('a', 'w', 'idle'),
      ],
      cases: [
        caseSummary('a', { id: 'old', updatedAt: T0, status: 'active' }),
        caseSummary('a', {
          id: 'new',
          title: '新案',
          updatedAt: T2,
          status: 'waiting_plan_approval',
        }),
        caseSummary('a', { id: 'done', updatedAt: T2, status: 'closed' }),
        caseSummary('b', { id: 'other', updatedAt: T2 }),
      ],
      questions: [question('a', 'q1'), question('a', 'q2', 'answered'), question('b', 'q3')],
      gates: [gate('a', 'g1'), gate('a', 'g2', 'approved')],
      quotaPaused: false,
    })
    expect(f.windows.map((w) => w.state)).toEqual(['lit', 'soft', 'lit', 'off'])
    expect(f.counts).toMatchObject({ running: 1, queued: 1, waiting_user: 1, idle: 1 })
    expect(f.alert).toBe(true)
    expect(f.alertCount).toBe(2) // q1＋g1
    expect(f.queued).toBe(1)
    expect(f.pause).toBeNull()
    expect(f.openCases).toBe(2)
    expect(f.phase).toBe('等你確認規劃書')
    expect(f.phaseCaseTitle).toBe('新案')
    expect(f.priority).toBe(true)
    expect(f.level).toBe(2)
  })

  it('沒有問題紀錄但 agent 在等你，也算驚嘆號；什麼都沒有就沒有', () => {
    const base = { level: 1, cases: [], questions: [], gates: [], quotaPaused: false }
    const waiting = floorSummary({
      ...base,
      company: company('a'),
      agents: [agent('a', 'x', 'waiting_user')],
    })
    expect(waiting).toMatchObject({ alert: true, alertCount: 1 })
    const calm = floorSummary({ ...base, company: company('a'), agents: [agent('a', 'x', 'idle')] })
    expect(calm).toMatchObject({ alert: false, alertCount: 0, phase: null })
    expect(floorStatusText(calm)).toBe('大家都閒著')
  })

  it('暫停標示：公司暫停優先於額度暫停', () => {
    const base = { level: 1, agents: [], cases: [], questions: [], gates: [] }
    expect(floorSummary({ ...base, company: company('a'), quotaPaused: true }).pause).toBe('quota')
    const paused = floorSummary({
      ...base,
      company: company('a', { status: 'paused' }),
      quotaPaused: true,
    })
    expect(paused.pause).toBe('company')
    expect(floorStatusText(paused)).toContain('公司暫停中')
  })

  it('額度暫停的一句話：已達上限寫「已達上限」，% 暫停才寫「額度不足」', () => {
    const base = {
      level: 1,
      agents: [],
      cases: [],
      questions: [],
      gates: [],
      company: company('a'),
    }
    expect(floorStatusText(floorSummary({ ...base, quotaPaused: true }))).toContain(
      '額度不足暫停中',
    )
    const hard = floorStatusText(floorSummary({ ...base, quotaPaused: true, quotaHardLimit: true }))
    expect(hard).toContain('額度已達上限暫停中')
    expect(hard).not.toContain('額度不足')
  })

  it('案件階段的說法', () => {
    expect(casePhase(caseSummary('a', { status: 'waiting_close_approval' }))).toBe('等你確認結案')
    expect(casePhase(caseSummary('a', { status: 'waiting_architecture_approval' }))).toBe(
      '等你核准架構文件',
    )
    expect(casePhase(caseSummary('a', { openQuestions: 1 }))).toBe('等你回答問題')
    expect(casePhase(caseSummary('a'))).toBe('圖 1 需求到排程')
    expect(
      casePhase(caseSummary('a', { flowId: 'dispatch-to-done', workItems: { total: 3, done: 1 } })),
    ).toBe('圖 2 分派到完成（工作項目 1／3）')
    expect(casePhase(caseSummary('a', { flowId: 'my-flow' }))).toBe('my-flow')
  })

  it('樓層順序：開公司順序（先開的在下面）；優先公司放最上面；封存的不顯示', () => {
    const list = [
      company('c', { createdAt: '2026-11-19T03:00:00.000Z', priority: true }),
      company('a', { createdAt: '2026-11-19T01:00:00.000Z' }),
      company('x', { createdAt: '2026-11-19T00:30:00.000Z', status: 'archived' }),
      company('b', { createdAt: '2026-11-19T02:00:00.000Z', priority: true }),
      company('d', { createdAt: '2026-11-19T04:00:00.000Z' }),
    ]
    expect(orderFloors(list, 'created').map((c) => c.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(orderFloors(list, 'priority').map((c) => c.id)).toEqual(['a', 'd', 'b', 'c'])
  })
})

describe('大樓的 SSE reducer（沿用辦公室畫面的 reduceFeed）', () => {
  it('agent.status 分到各公司那一層；舊的事件不蓋新的（跟 reduceFeed 一樣）', () => {
    let s = applyBuildingSnapshot(emptyBuildingFeed(), { companyIds: ['a', 'b'] })
    s = reduceBuilding(s, { type: 'agent.status', agent: agent('a', 'x', 'running', T1) })
    s = reduceBuilding(s, { type: 'agent.status', agent: agent('b', 'y', 'queued', T1) })
    s = reduceBuilding(s, { type: 'agent.status', agent: agent('a', 'x', 'idle', T0) })
    expect(agentsOf(s, 'a').map((a) => a.state)).toEqual(['running'])
    expect(agentsOf(s, 'b').map((a) => a.state)).toEqual(['queued'])
    // 每一層的狀態就是 reduceFeed 的結果
    const direct = reduceFeed(emptyFeed('a'), {
      type: 'agent.status',
      agent: agent('a', 'x', 'running', T1),
    })
    expect(s.floors.a!.agents).toEqual(direct.agents)
    expect(s.unknownCompanies).toEqual([])
  })

  it('不認得的公司 → 記下來讓畫面重抓公司清單；快照帶到它之後就移除', () => {
    let s = applyBuildingSnapshot(emptyBuildingFeed(), { companyIds: ['a'] })
    s = reduceBuilding(s, { type: 'agent.status', agent: agent('new', 'x', 'idle') })
    expect(s.unknownCompanies).toEqual(['new'])
    s = applyBuildingSnapshot(s, { companyIds: ['a', 'new'] })
    expect(s.unknownCompanies).toEqual([])
  })

  it('問題：已回答的不會被晚到的 question.opened 變回待回答', () => {
    let s = emptyBuildingFeed()
    s = reduceBuilding(s, { type: 'question.updated', question: question('a', 'q1', 'answered') })
    s = reduceBuilding(s, { type: 'question.opened', question: question('a', 'q1', 'open') })
    expect(allQuestions(s).map((q) => q.status)).toEqual(['answered'])
  })

  it('確認關卡：opened → resolved；晚到的 opened 不會蓋掉', () => {
    let s = emptyBuildingFeed()
    s = reduceBuilding(s, { type: 'gate.opened', gate: gate('a', 'g1') })
    expect(s.gates.g1?.status).toBe('open')
    s = reduceBuilding(s, { type: 'gate.resolved', gate: gate('a', 'g1', 'approved') })
    s = reduceBuilding(s, { type: 'gate.opened', gate: gate('a', 'g1') })
    expect(s.gates.g1?.status).toBe('approved')
  })

  it('案件摘要依 updatedAt，舊的不蓋新的', () => {
    let s = emptyBuildingFeed()
    s = reduceBuilding(s, {
      type: 'case.updated',
      case: caseSummary('a', { updatedAt: T2, title: '新' }),
    })
    s = reduceBuilding(s, {
      type: 'case.updated',
      case: caseSummary('a', { updatedAt: T1, title: '舊' }),
    })
    expect(s.cases['case-a']?.title).toBe('新')
  })

  it('額度與名額事件：更新、暫停、恢復', () => {
    let s = applyBuildingSnapshot(emptyBuildingFeed(), { quota: quota() })
    const snap = { ...quota().snapshot!, fiveHour: { remainingPercent: 15, resetsAt: null } }
    s = reduceBuilding(s, { type: 'quota.updated', snapshot: snap })
    expect(s.quota?.snapshot?.fiveHour?.remainingPercent).toBe(15)
    s = reduceBuilding(s, {
      type: 'quota.paused',
      pause: {
        reason: '額度不足',
        windows: ['fiveHour'],
        at: T1,
        snapshot: snap,
        interruptedRunIds: [],
      },
    })
    expect(s.quota?.paused?.windows).toEqual(['fiveHour'])
    expect(s.quota?.pauseAtPercent).toBe(20)
    s = reduceBuilding(s, { type: 'quota.resumed', at: T2 })
    expect(s.quota?.paused).toBeNull()
    s = reduceBuilding(s, { type: 'slots.updated', used: 2, max: 3, queued: 4 })
    expect(s.slots).toEqual({ used: 2, max: 3, queued: 4 })
  })

  it('重新連線的快照：斷線期間被處理掉的問題與關卡（快照裡沒有）不再算待處理', () => {
    let s = emptyBuildingFeed()
    s = reduceBuilding(s, { type: 'question.opened', question: question('a', 'q1') })
    s = reduceBuilding(s, { type: 'gate.opened', gate: gate('a', 'g1') })
    s = applyBuildingSnapshot(s, {
      companyIds: ['a'],
      inbox: {
        questions: [{ ...question('a', 'q2'), companyName: '公司 a', caseTitle: '案' }],
        gates: [],
      },
    })
    expect(allQuestions(s).find((q) => q.id === 'q1')?.status).toBe('cancelled')
    expect(allQuestions(s).find((q) => q.id === 'q2')?.status).toBe('open')
    expect(s.gates.g1?.status).toBe('cancelled')
  })

  it('重連間隔：1、2、4…秒，最多 30 秒', () => {
    expect([0, 1, 2, 3, 10].map(reconnectDelay)).toEqual([1000, 2000, 4000, 8000, 30_000])
  })
})

describe('待你處理清單', () => {
  it('集中所有公司的問題與確認關卡，等最久的在前；封存的公司不列；連到案件頁', () => {
    let s = emptyBuildingFeed()
    s = reduceBuilding(s, { type: 'question.opened', question: question('a', 'qa', 'open', T2) })
    s = reduceBuilding(s, { type: 'question.opened', question: question('b', 'qb', 'open', T0) })
    s = reduceBuilding(s, { type: 'question.opened', question: question('z', 'qz', 'open', T0) })
    s = reduceBuilding(s, { type: 'question.updated', question: question('a', 'done', 'answered') })
    s = reduceBuilding(s, { type: 'gate.opened', gate: gate('a', 'ga', 'open', T1) })
    s = reduceBuilding(s, { type: 'case.updated', case: caseSummary('a', { title: '甲案' }) })
    const items = aggregateInbox(s, [
      company('a', { name: '甲公司', priority: true }),
      company('b', { name: '乙公司' }),
      company('z', { status: 'archived' }),
    ])
    expect(items.map((i) => i.id)).toEqual(['qb', 'ga', 'qa'])
    const ga = items[1]!
    expect(ga).toMatchObject({
      kind: 'gate',
      companyName: '甲公司',
      caseTitle: '甲案',
      title: '確認規劃書（選方案）',
      priority: true,
      href: '/cases?company=a&case=case-a',
    })
    expect(items[0]!.detail).toBe('requirements（由 pm 轉）：這個功能給誰用？')
    // 沒給公司清單時全部列出（公司名用 id）
    expect(aggregateInbox(s, null).map((i) => i.id)).toContain('qz')
  })

  it('外來技能關卡（#69）：標成「外來技能確認」、連到技能庫；不認得的關卡種類不會被當成結案', () => {
    let s = emptyBuildingFeed()
    s = reduceBuilding(s, {
      type: 'gate.opened',
      gate: {
        ...gate('a', 'gs'),
        kind: 'skill',
        skillId: 'pdf-tools',
        skillVersion: '1.2.0',
        options: [],
      },
    })
    s = reduceBuilding(s, {
      type: 'gate.opened',
      gate: { ...gate('a', 'gx', 'open', T2), kind: 'future-kind' as never },
    })
    const items = aggregateInbox(s, [company('a')])
    expect(items.find((i) => i.id === 'gs')).toMatchObject({
      title: '外來技能確認',
      href: '/skills',
      detail: '技能「pdf-tools v1.2.0」等你點頭才放進共用技能庫',
    })
    const unknown = items.find((i) => i.id === 'gx')!
    expect(unknown.title).toBe('等你確認')
    expect(unknown.title).not.toContain('結案')
    expect(unknown.href).toBe('/cases?company=a&case=case-a')
    expect(gateTitle('close')).toBe('確認結案')
  })

  it('同一時間：優先公司在前', () => {
    let s = emptyBuildingFeed()
    s = reduceBuilding(s, { type: 'question.opened', question: question('a', 'q-a', 'open', T0) })
    s = reduceBuilding(s, { type: 'question.opened', question: question('b', 'q-b', 'open', T0) })
    const items = aggregateInbox(s, [company('a'), company('b', { priority: true })])
    expect(items.map((i) => i.id)).toEqual(['q-b', 'q-a'])
  })

  it('連結與等了多久', () => {
    expect(answerHref('a b', 'c/1')).toBe('/cases?company=a%20b&case=c%2F1')
    const now = Date.parse(T0)
    expect(waitedText(T0, now + 10_000)).toBe('剛剛')
    expect(waitedText(T0, now + 5 * 60_000)).toBe('5 分鐘')
    expect(waitedText(T0, now + 3 * 3600_000)).toBe('3 小時')
    expect(waitedText(T0, now + 50 * 3600_000)).toBe('2 天')
  })
})

describe('額度條', () => {
  it('長度 = 剩下的 %；20% 暫停線；快到（35% 以內）與到了的顏色', () => {
    const [five, week] = quotaBars(quota())
    expect(five).toMatchObject({
      key: 'fiveHour',
      remaining: 63,
      fill: 63,
      line: 20,
      level: 'ok',
      text: '剩 63%',
      resetsText: null,
      triggered: false,
    })
    expect(week).toMatchObject({ remaining: 30, level: 'warn' })
    expect(week!.resetsText).toMatch(/^11\/20 \d\d:00$/)
    expect(quotaLevel(20, 20)).toBe('low')
    expect(quotaLevel(35, 20)).toBe('warn')
    expect(quotaLevel(35.1, 20)).toBe('ok')
    expect(quotaLevel(null, 20)).toBe('unknown')
  })

  it('超出範圍夾在 0～100；讀不到額度顯示「不知道」', () => {
    expect(clampPercent(140)).toBe(100)
    expect(clampPercent(-3)).toBe(0)
    expect(clampPercent(Number.NaN)).toBe(0)
    const bars = quotaBars(null)
    expect(bars.map((b) => b.text)).toEqual(['不知道', '不知道'])
    expect(bars.every((b) => b.fill === 0 && b.line === 20)).toBe(true)
    const odd = quotaBars(
      quota({
        pauseAtPercent: 25,
        snapshot: {
          source: 'fake',
          fiveHour: { remainingPercent: 12.345, resetsAt: null },
          weekly: null,
          updatedAt: T0,
        },
      }),
    )
    expect(odd[0]).toMatchObject({ remaining: 12.3, level: 'low', line: 25 })
    expect(odd[1]).toMatchObject({ remaining: null, level: 'unknown' })
  })

  it('暫停時標出是哪個額度觸發，並有暫停說明', () => {
    const q = quota({
      paused: {
        reason: 'x',
        windows: ['weekly'],
        at: T1,
        snapshot: quota().snapshot!,
        interruptedRunIds: [],
      },
    })
    expect(quotaBars(q).map((b) => b.triggered)).toEqual([false, true])
    expect(quotaPauseText(q)).toContain('每週額度剩 20% 以下')
    expect(quotaPauseText(quota())).toBeNull()
  })
})
