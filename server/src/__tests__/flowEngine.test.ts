import { readFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { deliverableSchema } from '@pixel-ai-office/shared'
import type { FlowCase } from '@pixel-ai-office/shared'
import { CaseStore } from '../flow/caseStore.ts'
import { agentStatuses, createHarness, nodePath, script, settle, until } from './flowHarness.ts'
import type { Harness, RuleInput } from './flowHarness.ts'

/**
 * 流程引擎（#64）：用 config/defaults 的 10 個部門與圖 1、圖 2，假 agent 照劇本交付。
 */

let h: Harness

beforeEach(async () => {
  h = await createHarness()
  await h.companies.add('acme')
})

afterEach(async () => {
  await h.close()
})

/** 預設劇本（跟 config/defaults/fake-scenario.json 同樣的走法） */
const HAPPY: RuleInput[] = [
  {
    department: 'requirements',
    nth: 1,
    decision: 'question' as const,
    question: '這個功能給誰用？',
  },
  {
    department: 'requirements',
    nth: 2,
    requests: [
      {
        kind: 'query' as const,
        to: 'research',
        agent: 'requirement-research',
        ask: '找類似產品比較',
      },
    ],
  },
  {
    department: 'requirements',
    nth: 3,
    needsUi: true,
    requests: [{ kind: 'notify' as const, to: 'design', ask: '要有畫面' }],
  },
  {
    department: 'planning',
    nth: 1,
    requests: [
      { kind: 'query' as const, to: 'research', agent: 'tech-research', ask: '查套件與費用' },
    ],
  },
  {
    department: 'planning',
    nth: 2,
    when: 'needsUi' as const,
    requests: [{ kind: 'discuss' as const, to: 'design', ask: '討論畫面' }],
  },
]

async function createCase(
  rules: RuleInput[] = HAPPY,
  over: Parameters<typeof script>[1] = {},
): Promise<FlowCase> {
  return h.engine.createCase('acme', {
    title: '記帳小工具',
    idea: '做一個記帳的小工具',
    fake: script(rules, over),
  })
}

function openQuestion(c: FlowCase) {
  const q = c.questions.find((x) => x.status === 'open')
  if (!q) throw new Error('沒有開著的問題')
  return q
}

async function toGate(rules: RuleInput[] = HAPPY): Promise<FlowCase> {
  let c = await createCase(rules)
  c = await settle(h, c.id)
  const q = openQuestion(c)
  await h.engine.answerQuestion(q.id, { answer: '給家裡的人用' })
  c = await settle(h, c.id)
  expect(c.status).toBe('waiting_plan_approval')
  return c
}

async function finish(c: FlowCase): Promise<FlowCase> {
  c = await settle(h, c.id)
  expect(c.status).toBe('waiting_close_approval')
  await h.engine.approveClose(c.id)
  return settle(h, c.id)
}

describe('流程引擎：完整流程', () => {
  it('圖 1 → 使用者確認規劃 → 圖 2 → 回報 → 使用者點頭結案', async () => {
    let c = await createCase()
    expect(c.status).toBe('active')
    expect(c.flowId).toBe('requirement-to-plan')

    // 專案經理開案 → 需求部門問使用者（需求部門可以直接問，不經專案經理）
    c = await settle(h, c.id)
    const q = openQuestion(c)
    expect(q.kind).toBe('agent')
    expect(q.askedBy).toEqual({ departmentId: 'requirements', agentId: 'requirements-1' })
    expect(q.via).toBeNull()
    expect(nodePath(c, null)).toEqual(['pm-intake', 'req'])
    const reqAgent = (await h.manager.listAgents('acme')).agents.find(
      (a) => a.agentId === 'requirements-1',
    )
    expect(reqAgent).toMatchObject({ state: 'waiting_user', question: '這個功能給誰用？' })

    // 使用者回答 → 需求部門用新對話繼續，發查詢單給需求資料蒐集（等的時候 waiting_handoff）
    c = await h.engine.answerQuestion(q.id, { answer: '給家裡的人用' })
    c = await settle(h, c.id)
    expect(
      agentStatuses(h).some(
        (a) =>
          a.agentId === 'requirements-1' &&
          a.state === 'waiting_handoff' &&
          a.waitingFor === 'research',
      ),
    ).toBe(true)
    expect(
      agentStatuses(h).some(
        (a) =>
          a.agentId === 'planning-1' && a.state === 'waiting_handoff' && a.waitingFor === 'design',
      ),
    ).toBe(true)

    // 走到使用者確認關卡：3 個方案、一個建議
    expect(c.status).toBe('waiting_plan_approval')
    expect(c.needsUi).toBe(true)
    const gate = c.gates.find((g) => g.status === 'open')!
    expect(gate.kind).toBe('plan')
    expect(gate.options).toHaveLength(3)
    expect(gate.options.filter((o) => o.recommended)).toHaveLength(1)
    // 圖 1 的路線：需求 ⇄ 需求資料蒐集、通知設計、規劃 ⇄ 技術資料蒐集、規劃 ⇄ 設計
    const requests = c.steps.filter((s) => s.kind === 'request')
    expect(requests.map((s) => [s.departmentId, s.agentId, s.requestKind])).toEqual([
      ['research', 'requirement-research', 'query'],
      ['research', 'tech-research', 'query'],
      ['design', 'design-1', 'discuss'],
    ])
    expect(c.handoffs.some((x) => x.kind === 'notify' && x.to.departmentId === 'design')).toBe(true)
    expect(nodePath(c, null)).toEqual(['pm-intake', 'req', 'plan'])
    const pmAgent = (await h.manager.listAgents('acme')).agents.find((a) => a.agentId === 'pm-1')
    expect(pmAgent?.state).toBe('waiting_user')

    // 使用者選方案 → 圖 2：專案經理把工作項目變成工作單派給開發
    c = await h.engine.approvePlan(c.id, { optionId: 'option-3' })
    expect(c.chosenOptionId).toBe('option-3')
    c = await settle(h, c.id)
    expect(c.status).toBe('waiting_close_approval')
    expect(c.flowId).toBe('dispatch-to-done')
    expect(c.workItems.map((w) => [w.id, w.title, w.status])).toEqual([
      ['wi-1', '登入功能', 'done'],
      ['wi-2', '報表頁', 'done'],
    ])
    const orders = c.handoffs.filter((x) => x.kind === 'work-order')
    expect(orders.map((o) => [o.from.departmentId, o.to.departmentId, o.workItemId])).toEqual([
      ['pm', 'development', 'wi-1'],
      ['pm', 'development', 'wi-2'],
    ])
    for (const wi of ['wi-1', 'wi-2']) expect(nodePath(c, wi)).toEqual(['dev', 'verify', 'review'])
    expect(nodePath(c, null)).toEqual(['pm-intake', 'req', 'plan', 'pm-dispatch', 'pm-report'])

    // 交接單都有三段與從誰到誰
    const handoff = c.handoffs.find(
      (x) => x.kind === 'handoff' && x.from.departmentId === 'verification',
    )!
    expect(handoff).toMatchObject({
      caseId: c.id,
      to: { departmentId: 'review', nodeId: 'review' },
      decision: 'pass',
      formatId: 'verification-report',
    })
    expect(handoff.done.length).toBeGreaterThan(0)
    expect(handoff.missing.length).toBeGreaterThan(0)
    expect(handoff.notes.length).toBeGreaterThan(0)
    expect(handoff.sections.map((s) => s.title)).toContain('每項測了什麼')
    expect(handoff.attachments[0]).toMatchObject({ kind: 'run' })

    // 文件部門每一關都收到副本，也真的跑了更新文件
    const copies = c.handoffs.filter((x) => x.kind === 'copy')
    expect(copies.length).toBeGreaterThan(10)
    expect(copies.every((x) => x.to.departmentId === 'documentation')).toBe(true)
    expect(c.handoffs.some((x) => x.kind === 'docs')).toBe(true)
    expect(c.steps.filter((s) => s.kind === 'copy').every((s) => s.status === 'done')).toBe(true)

    // 結案
    c = await finish(c)
    expect(c.status).toBe('closed')
    expect(c.closedAt).not.toBeNull()

    // #65：每份交付都通過各部門交付格式的檢查（details 結構化內容），交接單也帶著 details
    const formats = new Set<string>()
    for (const run of h.manager.listRuns({ companyId: 'acme' })) {
      for (const e of await h.manager.runEvents(run.id)) {
        if (e.type !== 'deliverable') continue
        const r = deliverableSchema.safeParse(e.deliverable)
        expect(r.success, `${run.departmentId} 的交付：${JSON.stringify(r.error?.issues)}`).toBe(
          true,
        )
        expect(e.deliverable.details).not.toBeNull()
        formats.add(e.deliverable.formatId)
      }
    }
    expect([...formats].sort()).toEqual([
      'change-note',
      'design-spec',
      'handover-doc',
      'plan',
      'requirements-doc',
      'research-report',
      'review-notes',
      'verification-report',
      'work-order',
    ])
    expect(
      c.handoffs
        .filter((x) => x.formatId === 'verification-report')
        .every((x) => x.details !== null),
    ).toBe(true)

    // 存檔：完整歷史
    const saved = await new CaseStore(h.tmp).loadAll()
    expect(saved).toHaveLength(1)
    expect(saved[0]!.handoffs).toHaveLength(c.handoffs.length)
    const raw = JSON.parse(
      await readFile(new CaseStore(h.tmp).file('acme', c.id), 'utf8'),
    ) as FlowCase
    expect(raw.timeline.map((t) => t.type)).toContain('case.closed')

    // SSE 事件
    const types = new Set(h.events.map((e) => e.type))
    for (const t of [
      'case.updated',
      'case.timeline',
      'handoff.created',
      'question.opened',
      'question.updated',
      'gate.opened',
      'gate.resolved',
    ]) {
      expect(types.has(t as never), t).toBe(true)
    }
    // 結束後 agent 都不在等
    await until(h, () => true)
    const agents = (await h.manager.listAgents('acme')).agents
    expect(
      agents.filter((a) => a.state === 'waiting_user' || a.state === 'waiting_handoff'),
    ).toEqual([])
  })
})

describe('流程引擎：圖 1 的退件與確認', () => {
  it('規劃部門有缺退回需求部門，需求補完再交規劃', async () => {
    const c0 = await toGate([
      ...HAPPY.slice(0, 1),
      { department: 'planning', nth: 1, decision: 'reject', rejectReason: '少了「不做什麼」' },
    ])
    const rej = c0.handoffs.find((x) => x.kind === 'reject')!
    expect(rej).toMatchObject({
      from: { departmentId: 'planning', nodeId: 'plan' },
      to: { departmentId: 'requirements', nodeId: 'req' },
      decision: 'reject',
      rejectReason: '少了「不做什麼」',
    })
    expect(nodePath(c0, null)).toEqual(['pm-intake', 'req', 'plan', 'req', 'plan'])
    expect(c0.rejectCounts['flow:requirement-to-plan']).toBe(1)
    // 需求部門重派時的提示裡有退件原因
    const reqRuns = c0.steps.filter((s) => s.nodeId === 'req').flatMap((s) => s.runIds)
    expect(h.manager.getRun(reqRuns.at(-1)!).prompt).toContain('少了「不做什麼」')
  })

  it('使用者把規劃書退回：規劃部門帶著意見用新對話重做，再確認一次', async () => {
    let c = await toGate(HAPPY.slice(0, 1))
    const firstGate = c.gates.find((g) => g.status === 'open')!
    c = await h.engine.returnPlan(c.id, { comment: '方案太貴，要更便宜的' })
    expect(c.gates.find((g) => g.id === firstGate.id)?.status).toBe('returned')
    c = await settle(h, c.id)
    expect(c.status).toBe('waiting_plan_approval')
    expect(c.gates.filter((g) => g.kind === 'plan')).toHaveLength(2)
    const planSteps = c.steps.filter((s) => s.nodeId === 'plan')
    expect(planSteps).toHaveLength(2)
    expect(h.manager.getRun(planSteps[1]!.runIds[0]!).prompt).toContain('方案太貴，要更便宜的')
    // 使用者退回不算退件
    expect(c.rejectCounts['flow:requirement-to-plan'] ?? 0).toBe(0)
    c = await h.engine.approvePlan(c.id, {})
    expect(c.chosenOptionId).toBe('option-2') // 沒指定就用建議方案
    c = await finish(c)
    expect(c.status).toBe('closed')
  })

  it('規劃書不合格式（只有 1 個方案）：平台自動退回規劃部門', async () => {
    let c = await createCase([...HAPPY.slice(0, 1), { department: 'planning', nth: 1, options: 1 }])
    c = await settle(h, c.id)
    await h.engine.answerQuestion(openQuestion(c).id, { answer: '自己用' })
    c = await settle(h, c.id)
    const auto = c.handoffs.find((x) => x.kind === 'reject' && x.from.kind === 'platform')!
    expect(auto.rejectReason).toContain('2～3 個方案')
    expect(c.status).toBe('waiting_plan_approval')
    expect(c.gates.find((g) => g.status === 'open')!.options).toHaveLength(3)
  })

  it('公司設定 requireUserConfirmPlan=false：不停在確認關卡，自動採用建議方案', async () => {
    await h.companies.add('acme', { settings: { requireUserConfirmPlan: false } })
    let c = await createCase(HAPPY.slice(0, 1))
    c = await settle(h, c.id)
    await h.engine.answerQuestion(openQuestion(c).id, { answer: '自己用' })
    c = await settle(h, c.id)
    expect(c.status).toBe('waiting_close_approval')
    const gate = c.gates.find((g) => g.kind === 'plan')!
    expect(gate).toMatchObject({ auto: true, status: 'approved', chosenOptionId: 'option-2' })
    expect(h.events.some((e) => e.type === 'gate.opened' && e.gate.kind === 'plan')).toBe(false)
    expect(c.timeline.some((t) => t.type === 'gate.auto')).toBe(true)
  })
})

describe('流程引擎：圖 2 的退件迴圈', () => {
  it('驗證不過 → 開發 → 回到驗證', async () => {
    let c = await toGate([
      ...HAPPY.slice(0, 1),
      {
        department: 'verification',
        workItem: 1,
        nth: 1,
        decision: 'reject',
        rejectReason: '登出沒反應',
      },
    ])
    c = await h.engine.approvePlan(c.id, {})
    c = await settle(h, c.id)
    expect(nodePath(c, 'wi-1')).toEqual(['dev', 'verify', 'dev', 'verify', 'review'])
    expect(nodePath(c, 'wi-2')).toEqual(['dev', 'verify', 'review'])
    const rej = c.handoffs.find((x) => x.kind === 'reject')!
    expect(rej).toMatchObject({
      from: { departmentId: 'verification' },
      to: { departmentId: 'development' },
      workItemId: 'wi-1',
      rejectReason: '登出沒反應',
    })
    expect(c.workItems.find((w) => w.id === 'wi-1')?.rejects).toBe(1)
    expect(c.status).toBe('waiting_close_approval')
  })

  it('審查不過 → 開發 → 改完從驗證重測（不是直接回審查）', async () => {
    let c = await toGate([
      ...HAPPY.slice(0, 1),
      {
        department: 'review',
        workItem: 2,
        nth: 1,
        decision: 'reject',
        rejectReason: '密碼寫在程式裡',
      },
    ])
    c = await h.engine.approvePlan(c.id, {})
    c = await settle(h, c.id)
    expect(nodePath(c, 'wi-2')).toEqual(['dev', 'verify', 'review', 'dev', 'verify', 'review'])
    expect(nodePath(c, 'wi-1')).toEqual(['dev', 'verify', 'review'])
  })

  it('同一個工作項目第 3 次退件：先停下來，由專案經理找使用者；回答後才繼續', async () => {
    let c = await toGate([
      ...HAPPY.slice(0, 1),
      ...[1, 2, 3].map((nth) => ({
        department: 'verification',
        workItem: 1,
        nth,
        decision: 'reject' as const,
        rejectReason: `第 ${nth} 次不過`,
      })),
    ])
    c = await h.engine.approvePlan(c.id, {})
    c = await settle(h, c.id)
    expect(c.status).toBe('active')
    const q = openQuestion(c)
    expect(q.kind).toBe('escalation-reject')
    expect(q.askedBy.departmentId).toBe('pm')
    expect(q.text).toContain('退件 3 次')
    expect(q.text).toContain('第 3 次不過')
    const held = c.steps.find((s) => s.id === q.stepId)!
    expect(held).toMatchObject({ status: 'held', nodeId: 'dev', workItemId: 'wi-1' })
    expect(nodePath(c, 'wi-1')).toEqual(['dev', 'verify', 'dev', 'verify', 'dev', 'verify', 'dev'])
    // 另一個工作項目照常走完
    expect(c.workItems.find((w) => w.id === 'wi-2')?.status).toBe('done')
    const pm = (await h.manager.listAgents('acme')).agents.find((a) => a.agentId === 'pm-1')
    expect(pm).toMatchObject({ state: 'waiting_user' })

    c = await h.engine.answerQuestion(q.id, { answer: '先拿掉登出功能，其他照做' })
    c = await settle(h, c.id)
    const devRun = h.manager.getRun(held.runIds[0]!)
    expect(devRun.prompt).toContain('先拿掉登出功能')
    expect(c.status).toBe('waiting_close_approval')
    expect(c.rejectCounts['wi-1']).toBe(0)
  })

  it('開發部門的問題由專案經理轉給使用者；回答經專案經理轉回開發', async () => {
    let c = await toGate([
      ...HAPPY.slice(0, 1),
      {
        department: 'development',
        workItem: 1,
        nth: 1,
        decision: 'question',
        question: '金額要不要含稅？',
      },
    ])
    c = await h.engine.approvePlan(c.id, {})
    c = await settle(h, c.id)
    const q = openQuestion(c)
    expect(q).toMatchObject({
      kind: 'agent',
      askedBy: { departmentId: 'development', agentId: 'development-1' },
      via: { departmentId: 'pm', agentId: 'pm-1' },
      text: '金額要不要含稅？',
    })
    const ask = c.handoffs.filter((x) => x.kind === 'question').at(-1)!
    expect(ask.from.departmentId).toBe('development')
    expect(ask.to.departmentId).toBe('pm')
    expect(c.handoffs.find((x) => x.kind === 'relay')).toMatchObject({
      from: { departmentId: 'pm' },
      to: { kind: 'user' },
    })
    const agents = (await h.manager.listAgents('acme')).agents
    expect(agents.find((a) => a.agentId === 'pm-1')).toMatchObject({
      state: 'waiting_user',
      question: '金額要不要含稅？',
    })
    expect(agents.find((a) => a.agentId === 'development-1')).toMatchObject({
      state: 'waiting_handoff',
      waitingFor: 'pm',
    })

    c = await h.engine.answerQuestion(q.id, { answer: '要含稅' })
    expect(c.handoffs.filter((x) => x.kind === 'relay').at(-1)).toMatchObject({
      from: { departmentId: 'pm' },
      to: { departmentId: 'development' },
      answer: '要含稅',
    })
    c = await settle(h, c.id)
    const devStep = c.steps.find((s) => s.id === q.stepId)!
    expect(devStep.runIds).toHaveLength(2)
    const second = h.manager.getRun(devStep.runIds[1]!)
    expect(second.prompt).toContain('要含稅')
    expect(second.attempt).toBe(1) // 新的一件工作＝新對話
    expect(c.status).toBe('waiting_close_approval')
  })

  it('技能部門任何部門都能找：開發發技能需求單，等技能部門交回再繼續', async () => {
    let c = await toGate([
      ...HAPPY.slice(0, 1),
      {
        department: 'development',
        workItem: 1,
        nth: 1,
        requests: [{ kind: 'skill', to: 'skills', ask: '不會做匯出 Excel' }],
      },
    ])
    c = await h.engine.approvePlan(c.id, {})
    c = await settle(h, c.id)
    const sk = c.steps.find((s) => s.departmentId === 'skills')!
    expect(sk).toMatchObject({
      kind: 'request',
      requestKind: 'skill',
      status: 'done',
      nodeId: null,
    })
    expect(
      c.handoffs.find((x) => x.kind === 'reply' && x.from.departmentId === 'skills')?.to
        .departmentId,
    ).toBe('development')
    expect(
      agentStatuses(h).some(
        (a) =>
          a.agentId === 'development-1' &&
          a.state === 'waiting_handoff' &&
          a.waitingFor === 'skills',
      ),
    ).toBe(true)
    expect(c.status).toBe('waiting_close_approval')
  })

  it('結案前使用者試用發現問題：開新工作單給開發，從驗證重走', async () => {
    let c = await toGate(HAPPY.slice(0, 1))
    c = await h.engine.approvePlan(c.id, {})
    c = await settle(h, c.id)
    c = await h.engine.returnClose(c.id, { comment: '手機上按鈕太小' })
    c = await settle(h, c.id)
    const extra = c.workItems.find((w) => w.fromUserReturn)!
    expect(extra.id).toBe('wi-3')
    expect(nodePath(c, 'wi-3')).toEqual(['dev', 'verify', 'review'])
    expect(c.status).toBe('waiting_close_approval')
    expect(c.steps.filter((s) => s.nodeId === 'pm-report')).toHaveLength(2)
  })
})

describe('流程引擎：卡住、提醒、取消', () => {
  it('執行中 30 分鐘沒進度 → 專案經理找使用者；等使用者回答的不算卡住', async () => {
    // 開發的工作卡住（只送 session.started）
    h.launcher.hold = (spec) => spec.job.prompt.includes('開發部門：照規劃與設計稿做')
    let c = await toGate(HAPPY.slice(0, 1))
    c = await h.engine.approvePlan(c.id, {})
    await until(h, () => h.launcher.live().length >= 1, '開發開始')
    h.clock.minutes(29)
    await h.engine.tick()
    expect(
      h.engine.getCase(c.id).questions.filter((q) => q.kind === 'escalation-stuck'),
    ).toHaveLength(0)
    h.clock.minutes(2)
    await h.engine.tick()
    c = h.engine.getCase(c.id)
    const stuck = c.questions.filter((q) => q.kind === 'escalation-stuck')
    // 兩個工作項目都派給同一個開發 agent：一次只有一件在跑，所以只有一件卡住
    expect(stuck).toHaveLength(1)
    expect(stuck[0]!.text).toContain('31 分鐘沒有進度')
    // 同一次 run 不重複找
    h.clock.minutes(60)
    await h.engine.tick()
    expect(
      h.engine.getCase(c.id).questions.filter((q) => q.kind === 'escalation-stuck'),
    ).toHaveLength(1)

    // 使用者回答：停掉卡住的工作，帶著回答用新對話重做
    h.launcher.hold = () => false
    const stuckStep = c.steps.find((s) => s.id === stuck[0]!.stepId)!
    await h.engine.answerQuestion(stuck[0]!.id, { answer: '換個做法，先做最簡單的版本' })
    c = await settle(h, c.id)
    const runs = stuckStep.runIds.map((id) => h.manager.getRun(id))
    expect(runs[0]!.status).toBe('cancelled')
    expect(
      h.manager.getRun(c.steps.find((s) => s.id === stuckStep.id)!.runIds[1]!).prompt,
    ).toContain('換個做法')
    expect(c.status).toBe('waiting_close_approval')
  })

  it('等使用者回答（waiting_user）好幾個小時也不算卡住', async () => {
    let c = await createCase(HAPPY.slice(0, 1))
    c = await settle(h, c.id)
    expect(openQuestion(c).kind).toBe('agent')
    h.clock.hours(5)
    await h.engine.tick()
    c = h.engine.getCase(c.id)
    expect(c.questions.filter((q) => q.kind === 'escalation-stuck')).toHaveLength(0)
    expect(c.questions.filter((q) => q.status === 'open')).toHaveLength(1)
  })

  it('等交付（waiting_handoff）也不算卡住', async () => {
    // 需求資料蒐集卡住前，需求部門在等它；只會有一個卡住的問題（資料蒐集那件），不會算到需求部門
    h.launcher.hold = (spec) => spec.job.prompt.includes('發來的查詢單')
    let c = await createCase(HAPPY.slice(0, 2))
    c = await settle(h, c.id)
    await h.engine.answerQuestion(openQuestion(c).id, { answer: '自己用' })
    await until(h, () => h.launcher.live().length === 1, '查詢單開始')
    h.clock.minutes(45)
    await h.engine.tick()
    c = h.engine.getCase(c.id)
    const stuck = c.questions.filter((q) => q.kind === 'escalation-stuck')
    expect(stuck).toHaveLength(1)
    expect(c.steps.find((s) => s.id === stuck[0]!.stepId)?.departmentId).toBe('research')
    expect(c.steps.find((s) => s.nodeId === 'req' && s.status === 'waiting_handoff')).toBeTruthy()
  })

  it('等使用者的問題每天提醒一次（reminder.due）', async () => {
    let c = await createCase(HAPPY.slice(0, 1))
    c = await settle(h, c.id)
    const q = openQuestion(c)
    const reminders = () => h.events.filter((e) => e.type === 'reminder.due')
    h.clock.hours(23)
    await h.engine.tick()
    expect(reminders()).toHaveLength(0)
    h.clock.hours(1)
    await h.engine.tick()
    expect(reminders()).toHaveLength(1)
    expect(reminders()[0]).toMatchObject({
      itemKind: 'question',
      itemId: q.id,
      count: 1,
      text: q.text,
    })
    await h.engine.tick()
    h.clock.hours(12)
    await h.engine.tick()
    expect(reminders()).toHaveLength(1)
    h.clock.hours(12)
    await h.engine.tick()
    expect(reminders()).toHaveLength(2)
    expect(reminders()[1]).toMatchObject({ count: 2 })
    // 回答後就不再提醒
    await h.engine.answerQuestion(q.id, { answer: '自己用' })
    expect((await settle(h, c.id)).status).toBe('waiting_plan_approval')
    const before = reminders().filter((e) => e.type === 'reminder.due' && e.itemId === q.id).length
    h.clock.hours(48)
    await h.engine.tick()
    expect(reminders().filter((e) => e.type === 'reminder.due' && e.itemId === q.id)).toHaveLength(
      before,
    )
    // 規劃書確認關卡也會提醒
    expect(reminders().some((e) => e.type === 'reminder.due' && e.itemKind === 'gate')).toBe(true)
  })

  it('取消案件：停掉進行中的工作、問題與關卡都取消', async () => {
    h.launcher.hold = (spec) => spec.job.prompt.includes('專案經理：收件、開案')
    let c = await createCase(HAPPY.slice(0, 1))
    await until(h, () => h.launcher.live().length === 1, '開案中')
    c = await h.engine.cancelCase(c.id)
    c = await settle(h, c.id)
    expect(c.status).toBe('cancelled')
    expect(c.steps.every((s) => s.status === 'cancelled' || s.status === 'done')).toBe(true)
    expect(h.launcher.live()).toHaveLength(0)
    await expect(h.engine.cancelCase(c.id)).rejects.toMatchObject({ code: 'CASE_FINISHED' })
  })
})

describe('流程引擎：重新啟動', () => {
  it('停在確認關卡時重啟：案件、關卡都還在，確認後照常走完', async () => {
    let c = await toGate(HAPPY.slice(0, 1))
    await h.restart()
    c = h.engine.getCase(c.id)
    expect(c.status).toBe('waiting_plan_approval')
    c = await h.engine.approvePlan(c.id, {})
    c = await finish(c)
    expect(c.status).toBe('closed')
  })

  it('有工作在跑時重啟：重新排隊、用新對話重跑，案件接著走', async () => {
    h.launcher.hold = (spec) => spec.job.prompt.includes('開發部門：照規劃與設計稿做')
    let c = await toGate(HAPPY.slice(0, 1))
    c = await h.engine.approvePlan(c.id, {})
    await until(h, () => h.launcher.live().length >= 1, '開發開始')
    const runId = h.engine
      .getCase(c.id)
      .steps.find((s) => s.status === 'dispatched' && s.nodeId === 'dev')!.currentRunId!
    await h.restart()
    c = await settle(h, c.id)
    expect(h.manager.getRun(runId).attempt).toBe(2)
    expect(c.status).toBe('waiting_close_approval')
    expect(c.timeline.some((t) => t.type === 'engine.restarted')).toBe(true)
  })

  it('問題還沒回答時重啟：問題還在，回答後繼續', async () => {
    let c = await createCase(HAPPY.slice(0, 1))
    c = await settle(h, c.id)
    const q = openQuestion(c)
    await h.restart()
    expect(h.engine.listQuestions({ status: 'open' }).map((x) => x.id)).toEqual([q.id])
    await h.engine.answerQuestion(q.id, { answer: '自己用' })
    c = await settle(h, c.id)
    expect(c.status).toBe('waiting_plan_approval')
  })
})

describe('流程引擎：照設定，不寫死部門', () => {
  it('加一個資安部門在審查與回報之間：資安不過 → 開發 → 驗證 → 審查 → 資安', async () => {
    await h.companies.add('acme', {
      mutate: (cfg) => {
        cfg.departments.departments.push({
          id: 'security',
          name: '資安',
          description: '碰到個資或對外服務才參與',
          agents: [{ id: 'security-1', name: '資安員', role: '檢查資安' }],
          tools: [],
          // 新增部門 = 設定＋工作說明檔：沿用審查的工具權限與工作說明（不用改程式）
          toolProfile: 'review',
          prompt: 'prompts/review.md',
          permissions: {
            canContactUser: false,
            reachableFromAnyDepartment: false,
            receivesAllDeliverables: false,
            documentsAtMilestones: false,
            canMerge: false,
            maintainsRequirements: false,
            reviewsSkills: false,
            verifiesSkills: false,
          },
          deliverableFormat: 'review-notes',
        })
        cfg.layout.grid.width = 49
        cfg.layout.zones.push({
          id: 'zone-security',
          name: '資安部門',
          kind: 'department',
          department: 'security',
          x: 41,
          y: 1,
          w: 7,
          h: 6,
          seats: [{ x: 42, y: 4, agent: 'security-1' }],
        })
        const f = cfg.flows.flows[1]!
        f.nodes.push({ type: 'department', id: 'sec', label: '資安部門', department: 'security' })
        const merge = f.edges.find((e) => e.id === 'e-review-merge')!
        merge.to = 'sec'
        f.edges.push(
          { id: 'e-sec-reject', from: 'sec', to: 'dev', kind: 'reject', bidirectional: false },
          { id: 'e-sec-ok', from: 'sec', to: 'pm-report', kind: 'handoff', bidirectional: false },
        )
      },
    })
    let c = await toGate([
      ...HAPPY.slice(0, 1),
      {
        department: 'security',
        workItem: 1,
        nth: 1,
        decision: 'reject',
        rejectReason: '個資沒加密',
      },
    ])
    c = await h.engine.approvePlan(c.id, {})
    c = await settle(h, c.id)
    expect(nodePath(c, 'wi-1')).toEqual([
      'dev',
      'verify',
      'review',
      'sec',
      'dev',
      'verify',
      'review',
      'sec',
    ])
    expect(nodePath(c, 'wi-2')).toEqual(['dev', 'verify', 'review', 'sec'])
    expect(c.status).toBe('waiting_close_approval')
  })

  it('只有三個部門的公司：收件 → 製作 → 檢查（檢查可退回），沒有確認關卡也能結案', async () => {
    await h.companies.add('tiny', {
      mutate: (cfg) => {
        const keep = new Set(['pm', 'development', 'verification'])
        cfg.departments.departments = cfg.departments.departments.filter((d) => keep.has(d.id))
        cfg.layout.zones = cfg.layout.zones.filter(
          (z) => z.kind !== 'department' || keep.has(z.department ?? ''),
        )
        cfg.flows = {
          schemaVersion: 1,
          entryFlow: 'simple',
          flows: [
            {
              id: 'simple',
              name: '簡單流程',
              description: '',
              nodes: [
                { type: 'start', id: 'start', label: '開始' },
                { type: 'department', id: 'intake', label: '收件', department: 'pm' },
                { type: 'department', id: 'make', label: '製作', department: 'development' },
                { type: 'department', id: 'check', label: '檢查', department: 'verification' },
                { type: 'end', id: 'end', label: '完成' },
              ],
              edges: [
                { id: 'a', from: 'start', to: 'intake', kind: 'handoff', bidirectional: false },
                { id: 'b', from: 'intake', to: 'make', kind: 'handoff', bidirectional: false },
                { id: 'c', from: 'make', to: 'check', kind: 'handoff', bidirectional: false },
                { id: 'd', from: 'check', to: 'make', kind: 'reject', bidirectional: false },
                { id: 'e', from: 'check', to: 'end', kind: 'handoff', bidirectional: false },
              ],
            },
          ],
        }
      },
    })
    let c = await h.engine.createCase('tiny', {
      idea: '小東西',
      fake: script([
        { department: 'verification', nth: 1, decision: 'reject', rejectReason: '不對' },
      ]),
    })
    c = await settle(h, c.id)
    expect(nodePath(c, null)).toEqual(['intake', 'make', 'check', 'make', 'check'])
    expect(c.status).toBe('waiting_close_approval')
    // 沒有文件部門就不送副本
    expect(c.handoffs.some((x) => x.kind === 'copy')).toBe(false)
  })

  it('假劇本引用不存在的部門：開案被擋下並說明', async () => {
    await expect(
      h.engine.createCase('acme', { idea: 'x', fake: script([{ department: 'marketing' }]) }),
    ).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      message: expect.stringContaining('marketing'),
    })
    await expect(h.engine.createCase('nope', { idea: 'x' })).rejects.toMatchObject({
      code: 'COMPANY_NOT_FOUND',
    })
  })

  it('不合流程圖的請求會被略過並記在時間軸（例如需求部門想直接找技術資料蒐集）', async () => {
    let c = await createCase([
      {
        department: 'requirements',
        nth: 1,
        requests: [{ kind: 'query', to: 'research', agent: 'tech-research', ask: '查技術' }],
      },
    ])
    c = await settle(h, c.id)
    expect(c.timeline.some((t) => t.type === 'request.invalid')).toBe(true)
    expect(c.steps.some((s) => s.agentId === 'tech-research' && s.kind === 'request')).toBe(false)
    expect(c.status).toBe('waiting_plan_approval')
  })
})
