import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CompanyConfig, FlowCase } from '@pixel-ai-office/shared'
import { createHarness, nodePath, script, settle, until } from './flowHarness.ts'
import type { Harness, RuleInput } from './flowHarness.ts'

/**
 * 流程引擎的三條已確認規則（#64 第二批）：
 * 1. 需求中途改了：需求部門更新需求文件（版本紀錄）→ 專案經理評估影響 → 使用者點頭才改
 * 2. 退件太多次／卡太久：先改派給同部門同職能的 agent（一次），再不行才找使用者（有選項）
 * 3. 文件部門回報「文件與實際對不上」→ 專案經理判斷 → 改文件／開工作項目給開發／問使用者
 */

let h: Harness

beforeEach(async () => {
  h = await createHarness()
  await h.companies.add('acme')
})

afterEach(async () => {
  await h.close()
})

/** 需求部門先問一題（跟預設劇本一樣），其他照預設全部「過」 */
const ASK: RuleInput = {
  department: 'requirements',
  nth: 1,
  decision: 'question',
  question: '這個功能給誰用？',
}

/** 開發部門有兩個可以互相改派的 agent（同一個 skill 標籤） */
function twoDevs(cfg: CompanyConfig): void {
  const dev = cfg.departments.departments.find((d) => d.id === 'development')!
  dev.agents.push({
    id: 'development-2',
    name: '工程師 2',
    role: '寫程式與自動測試，交出程式改動與說明',
    skill: 'development',
  })
  const zone = cfg.layout.zones.find((z) => z.department === 'development')!
  zone.seats[1]!.agent = 'development-2'
}

async function openCase(companyId: string, rules: RuleInput[]): Promise<FlowCase> {
  const c = await h.engine.createCase(companyId, {
    title: '記帳小工具',
    idea: '做一個記帳的小工具',
    fake: script([ASK, ...rules]),
  })
  return settle(h, c.id)
}

async function toGate(rules: RuleInput[] = [], companyId = 'acme'): Promise<FlowCase> {
  let c = await openCase(companyId, rules)
  const q = c.questions.find((x) => x.status === 'open')!
  await h.engine.answerQuestion(q.id, { answer: '給家裡的人用' })
  c = await settle(h, c.id)
  expect(c.status).toBe('waiting_plan_approval')
  return c
}

async function toClose(rules: RuleInput[] = [], companyId = 'acme'): Promise<FlowCase> {
  const c = await toGate(rules, companyId)
  await h.engine.approvePlan(c.id, {})
  return settle(h, c.id)
}

function openGate(c: FlowCase, kind: 'plan' | 'close' | 'change') {
  const g = c.gates.find((x) => x.kind === kind && x.status === 'open')
  if (!g) throw new Error(`沒有開著的 ${kind} 關卡`)
  return g
}

function openQ(c: FlowCase) {
  const q = c.questions.find((x) => x.status === 'open')
  if (!q) throw new Error('沒有開著的問題')
  return q
}

/** 格式檢查是同步丟錯；包成 promise 才能用 rejects */
const later = <T>(fn: () => Promise<T>): Promise<T> => Promise.resolve().then(fn)

const lastPrompt = (c: FlowCase, pred: (s: FlowCase['steps'][number]) => boolean): string => {
  const s = c.steps.filter(pred).at(-1)!
  return h.manager.getRun(s.runIds.at(-1)!).prompt
}

describe('需求中途改了＋需求文件版本紀錄', () => {
  it('圖 1 的需求變更（同意）：草稿 v2 → 專案經理評估 → 你同意 → 回到規劃重做、規劃書再確認', async () => {
    let c = await toGate()
    // 需求部門交出需求文件時留第一版
    expect(c.requirementVersions).toHaveLength(1)
    expect(c.requirementVersions[0]).toMatchObject({
      version: 1,
      status: 'current',
      reason: '初版需求文件',
      departmentId: 'requirements',
      agentId: 'requirements-1',
      diffSummary: '第一版',
      changeRequestId: null,
    })
    const firstPlanGate = openGate(c, 'plan')

    c = await h.engine.submitChangeRequest(c.id, {
      change: '要多一個匯出 Excel 的功能',
      reason: '會計要用',
    })
    c = await settle(h, c.id)
    const cr = c.changeRequests[0]!
    expect(cr).toMatchObject({
      status: 'waiting_user',
      proposedVersion: 2,
      flowId: 'requirement-to-plan',
    })
    // 需求部門更新需求文件 → 專案經理評估影響（兩個新步驟）
    expect(c.steps.filter((s) => s.kind === 'change-draft')).toMatchObject([
      { departmentId: 'requirements', status: 'done' },
    ])
    expect(c.steps.filter((s) => s.kind === 'change-impact')).toMatchObject([
      { departmentId: 'pm', status: 'done' },
    ])
    expect(lastPrompt(c, (s) => s.kind === 'change-draft')).toContain('要多一個匯出 Excel 的功能')
    expect(c.requirementVersions[1]).toMatchObject({
      version: 2,
      status: 'proposed',
      changeRequestId: cr.id,
      departmentId: 'requirements',
    })
    expect(c.requirementVersions[1]!.reason).toContain('會計要用')
    expect(c.requirementVersions[1]!.diffSummary).toContain('跟 v1 比')
    const gate = openGate(c, 'change')
    expect(gate.changeRequestId).toBe(cr.id)
    expect(gate.detail).toContain('規劃書要依新版需求重做')
    expect(gate.detail).toMatch(/估計多花：\d+ 小時、\d+ TWD/)
    // 規劃確認關卡還開著（使用者還沒決定變更前不動）
    expect(openGate(c, 'plan').id).toBe(firstPlanGate.id)
    expect((await h.engine.inbox()).gates.map((g) => g.kind).sort()).toEqual(['change', 'plan'])

    c = await h.engine.approveChange(cr.id, { comment: '好，改' })
    c = await settle(h, c.id)
    // 舊的規劃確認取消；規劃部門依 v2 重做，再開一個規劃確認
    expect(c.gates.find((g) => g.id === firstPlanGate.id)?.status).toBe('cancelled')
    expect(c.status).toBe('waiting_plan_approval')
    expect(c.gates.filter((g) => g.kind === 'plan' && g.status === 'open')).toHaveLength(1)
    expect(nodePath(c, null)).toEqual(['pm-intake', 'req', 'plan', 'plan'])
    expect(lastPrompt(c, (s) => s.nodeId === 'plan')).toContain('要多一個匯出 Excel 的功能')
    expect(c.requirementVersions.map((v) => [v.version, v.status])).toEqual([
      [1, 'superseded'],
      [2, 'current'],
    ])
    expect(c.changeRequests[0]!.status).toBe('approved')
    expect(c.timeline.map((t) => t.type)).toEqual(
      expect.arrayContaining([
        'change.requested',
        'change.drafted',
        'change.assessed',
        'change.approved',
        'change.applied',
      ]),
    )
    // API 看得到版本
    expect(h.engine.requirementVersions(c.id)).toMatchObject({ current: 2 })
    // 之後照常確認、結案
    await h.engine.approvePlan(c.id, {})
    c = await settle(h, c.id)
    expect(c.status).toBe('waiting_close_approval')
  })

  it('圖 1 的需求變更（不同意）：舊版維持現行，草稿標成不採用，規劃確認照舊', async () => {
    let c = await toGate()
    c = await h.engine.submitChangeRequest(c.id, { change: '改成手機 App' })
    c = await settle(h, c.id)
    const cr = c.changeRequests[0]!
    await expect(h.engine.submitChangeRequest(c.id, { change: '再改一次' })).rejects.toMatchObject({
      code: 'CHANGE_REQUEST_OPEN',
    })
    c = await h.engine.declineChange(cr.id, { comment: '先不要' })
    c = await settle(h, c.id)
    expect(c.changeRequests[0]).toMatchObject({ status: 'declined', comment: '先不要' })
    expect(c.requirementVersions.map((v) => [v.version, v.status])).toEqual([
      [1, 'current'],
      [2, 'declined'],
    ])
    expect(c.requirementVersions[1]!.decidedAt).not.toBeNull()
    expect(
      c.timeline.some((t) => t.type === 'change.declined' && t.message.includes('維持 v1')),
    ).toBe(true)
    // 規劃沒有重做，規劃確認還是原本那個
    expect(nodePath(c, null)).toEqual(['pm-intake', 'req', 'plan'])
    expect(c.status).toBe('waiting_plan_approval')
    await expect(h.engine.approveChange(cr.id, {})).rejects.toMatchObject({ code: 'NO_OPEN_GATE' })
    // 不同意後可以再提新的變更
    await h.engine.submitChangeRequest(c.id, { change: '再改一次' })
  })

  it('圖 2 的需求變更只影響工作項目 2：正在做的停掉，只有它從開發重做（→ 驗證 → 審查），工作項目 1 照常', async () => {
    // 工作項目 2 的開發第一次卡著不動（模擬「正在做」）
    let held = 0
    h.launcher.hold = (spec) =>
      spec.job.prompt.includes('開發部門：照規劃與設計稿做') &&
      spec.job.prompt.includes('工作項目：報表頁') &&
      held++ === 0
    let c = await toGate([
      {
        department: 'pm',
        stepKind: 'change-impact',
        impact: { workItems: [2], hours: 6, cost: 3000 },
      },
    ])
    await h.engine.approvePlan(c.id, {})
    await until(
      h,
      () =>
        h.engine
          .getCase(c.id)
          .steps.some(
            (s) => s.nodeId === 'dev' && s.workItemId === 'wi-2' && s.status === 'dispatched',
          ) && h.launcher.live().length === 1,
      '工作項目 2 開發中',
    )
    const runningDev = h.engine
      .getCase(c.id)
      .steps.find((s) => s.nodeId === 'dev' && s.workItemId === 'wi-2')!.currentRunId!
    c = await h.engine.submitChangeRequest(c.id, {
      change: '報表要能依月份篩選',
      reason: '老闆要看月報',
    })
    await until(
      h,
      () => h.engine.getCase(c.id).gates.some((g) => g.kind === 'change' && g.status === 'open'),
      '變更關卡',
    )
    c = h.engine.getCase(c.id)
    const cr = c.changeRequests[0]!
    expect(cr.impact).toMatchObject({
      affectedWorkItemIds: ['wi-2'],
      extraHours: 6,
      extraCost: 3000,
    })
    expect(openGate(c, 'change').detail).toContain('要重做的工作項目：報表頁')
    expect(openGate(c, 'change').detail).toContain('6 小時、3000 TWD')
    // 影響評估交給使用者（impact 交接單）
    expect(c.handoffs.find((x) => x.kind === 'impact')).toMatchObject({
      from: { departmentId: 'pm' },
      to: { kind: 'user' },
    })

    await h.engine.approveChange(cr.id, {})
    c = await settle(h, c.id)
    // 正在做的那次工作被取消（runner 收到取消、自己結束）
    expect(h.manager.getRun(runningDev).status).toBe('cancelled')
    expect(c.status).toBe('waiting_close_approval')
    expect(nodePath(c, 'wi-1')).toEqual(['dev', 'verify', 'review'])
    expect(nodePath(c, 'wi-2')).toEqual(['dev', 'dev', 'verify', 'review'])
    expect(
      c.steps.filter((s) => s.workItemId === 'wi-2' && s.nodeId === 'dev').map((s) => s.status),
    ).toEqual(['cancelled', 'done'])
    expect(c.workItems.find((w) => w.id === 'wi-2')).toMatchObject({ status: 'done', redoCount: 1 })
    expect(c.workItems.find((w) => w.id === 'wi-1')).toMatchObject({ redoCount: 0 })
    // 重做的工作單寫著新版需求
    const wo = c.handoffs.filter((x) => x.kind === 'work-order' && x.workItemId === 'wi-2').at(-1)!
    expect(wo.sections.find((s) => s.title === '做什麼')?.body).toContain('v2')
    expect(lastPrompt(c, (s) => s.nodeId === 'dev' && s.workItemId === 'wi-2')).toContain(
      '報表要能依月份篩選',
    )
    expect(c.requirementVersions.map((v) => [v.version, v.status])).toEqual([
      [1, 'superseded'],
      [2, 'current'],
    ])
  })

  it('已經在等結案時才改需求：結案確認取消，受影響的工作項目重做完再回報一次', async () => {
    let c = await toClose([
      { department: 'pm', stepKind: 'change-impact', impact: { workItems: [1] } },
    ])
    expect(c.status).toBe('waiting_close_approval')
    c = await h.engine.submitChangeRequest(c.id, { change: '登入要加記住我' })
    c = await settle(h, c.id)
    await h.engine.approveChange(c.changeRequests[0]!.id, {})
    c = await settle(h, c.id)
    expect(c.gates.filter((g) => g.kind === 'close').map((g) => g.status)).toEqual([
      'cancelled',
      'open',
    ])
    expect(nodePath(c, 'wi-1')).toEqual(['dev', 'verify', 'review', 'dev', 'verify', 'review'])
    expect(nodePath(c, 'wi-2')).toEqual(['dev', 'verify', 'review'])
    expect(c.steps.filter((s) => s.nodeId === 'pm-report')).toHaveLength(2)
  })

  it('需求文件版本紀錄：規劃退件後需求部門改的那一版寫明原因與改了什麼', async () => {
    const c = await toGate([
      { department: 'planning', nth: 1, decision: 'reject', rejectReason: '少了「不做什麼」' },
    ])
    expect(c.requirementVersions.map((v) => [v.version, v.status])).toEqual([
      [1, 'superseded'],
      [2, 'current'],
    ])
    const v2 = c.requirementVersions[1]!
    expect(v2.reason).toBe('退件後修改：少了「不做什麼」')
    expect(v2.diffSummary).toMatch(/^跟 v1 比/)
    expect(c.handoffs.find((x) => x.id === v2.handoffId)).toMatchObject({
      kind: 'handoff',
      from: { departmentId: 'requirements' },
      to: { departmentId: 'planning' },
    })
    expect(c.timeline.filter((t) => t.type === 'requirements.version')).toHaveLength(2)
  })

  it('等需求變更決定時平台重新啟動：關卡還在，同意後照常回到規劃', async () => {
    let c = await toGate()
    c = await h.engine.submitChangeRequest(c.id, { change: '加上多幣別' })
    c = await settle(h, c.id)
    const cr = c.changeRequests[0]!
    expect(cr.status).toBe('waiting_user')
    await h.restart()
    c = h.engine.getCase(c.id)
    expect(openGate(c, 'change').changeRequestId).toBe(cr.id)
    expect(c.requirementVersions.map((v) => v.status)).toEqual(['current', 'proposed'])
    expect((await h.engine.inbox()).gates.some((g) => g.kind === 'change')).toBe(true)
    await h.engine.approveChange(cr.id, {})
    c = await settle(h, c.id)
    expect(c.status).toBe('waiting_plan_approval')
    expect(c.requirementVersions.map((v) => v.status)).toEqual(['superseded', 'current'])
    expect(nodePath(c, null)).toEqual(['pm-intake', 'req', 'plan', 'plan'])
  })

  it('結案或取消的案件不能再改需求；找不到變更單回 404', async () => {
    let c = await toGate()
    c = await h.engine.cancelCase(c.id)
    await expect(h.engine.submitChangeRequest(c.id, { change: 'x' })).rejects.toMatchObject({
      code: 'CASE_FINISHED',
    })
    await expect(h.engine.approveChange('nope', {})).rejects.toMatchObject({
      code: 'CHANGE_REQUEST_NOT_FOUND',
    })
    await expect(
      later(() => h.engine.submitChangeRequest(c.id, { change: '' })),
    ).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    })
  })
})

/** 驗證部門對工作項目 1 退件 n 次 */
const rejects = (from: number, to: number): RuleInput[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({
    department: 'verification',
    workItem: 1,
    nth: from + i,
    decision: 'reject' as const,
    rejectReason: `第 ${from + i} 次不過`,
  }))

describe('退件太多次或卡太久時改派', () => {
  it('第 3 次退件：改派給另一個開發 agent（全新對話、帶完整歷史）；再退 3 次就找使用者', async () => {
    await h.companies.add('duo', { mutate: twoDevs })
    const c = await toClose(rejects(1, 6), 'duo')
    const q = openQ(c)
    expect(q.kind).toBe('escalation-reject')
    expect(c.reassignments).toHaveLength(1)
    const r = c.reassignments[0]!
    expect(r).toMatchObject({
      departmentId: 'development',
      workItemId: 'wi-1',
      trigger: 'reject',
      key: 'wi-1',
    })
    expect(r.fromAgentId).not.toBe(r.toAgentId)
    // 改派前三次是原本的人，改派後都是新的人
    const devAgents = c.steps
      .filter((s) => s.nodeId === 'dev' && s.workItemId === 'wi-1')
      .map((s) => s.agentId)
    expect(devAgents.slice(0, 3)).toEqual([r.fromAgentId, r.fromAgentId, r.fromAgentId])
    expect(devAgents.slice(3, 6)).toEqual([r.toAgentId, r.toAgentId, r.toAgentId])
    // 改派後那一步：全新對話，提示帶完整的交接歷史（含開發自己交出去的與每次退件）
    const s = c.steps.find((x) => x.id === r.stepId)!
    expect(s.fullHistory).toBe(true)
    const run = h.manager.getRun(s.runIds[0]!)
    expect(run.attempt).toBe(1)
    expect(run.agentId).toBe(r.toAgentId)
    expect(run.prompt).toContain('專案經理改派')
    expect(run.prompt).toContain('第 1 次不過')
    expect(run.prompt).toContain('第 3 次不過')
    expect(run.prompt).toContain('交接：開發 → 驗證')
    expect(c.handoffs.find((x) => x.id === r.handoffId)).toMatchObject({
      kind: 'reassign',
      from: { departmentId: 'pm' },
      to: { departmentId: 'development', agentId: r.toAgentId },
    })
    expect(c.timeline.some((t) => t.type === 'step.reassigned')).toBe(true)
    // 第二次到門檻：已經改派過一次 → 找使用者，選項有改派（換回另一個人）、重做、取消、文字指示
    expect(q.text).toContain('退件 3 次')
    expect(q.choices.map((x) => x.id)).toEqual(['reassign', 'restart', 'cancel-item', 'instruct'])
    expect(q.choices[0]!.agentId).toBe(r.fromAgentId)
    expect(c.steps.find((x) => x.id === q.stepId)).toMatchObject({
      status: 'held',
      agentId: r.toAgentId,
    })
  })

  it("公司政策 escalationPolicy='ask-user'：有其他 agent 也不自動改派，直接找使用者（選項裡可以改派）", async () => {
    await h.companies.add('duo', {
      mutate: twoDevs,
      settings: { escalationPolicy: 'ask-user' },
    })
    const c = await toClose(rejects(1, 3), 'duo')
    expect(c.reassignments).toHaveLength(0)
    const q = openQ(c)
    expect(q.kind).toBe('escalation-reject')
    expect(q.choices.filter((x) => x.id === 'reassign')).toHaveLength(1)
  })

  it('只有一個 agent 的部門（預設設定）：不會改派，直接找使用者，選項沒有改派', async () => {
    const c = await toClose(rejects(1, 3))
    expect(c.reassignments).toHaveLength(0)
    expect(openQ(c).choices.map((x) => x.id)).toEqual(['restart', 'cancel-item', 'instruct'])
  })

  it('資料蒐集部兩個 agent 角色不同：查詢卡住不會跨角色改派，找使用者', async () => {
    h.launcher.hold = (spec) => spec.job.prompt.includes('發來的查詢單')
    let c = await openCase('acme', [
      {
        department: 'requirements',
        nth: 2,
        requests: [
          { kind: 'query', to: 'research', agent: 'requirement-research', ask: '找類似產品' },
        ],
      },
    ])
    await h.engine.answerQuestion(openQ(c).id, { answer: '自己用' })
    await until(h, () => h.launcher.live().length === 1, '查詢單開始')
    h.clock.minutes(31)
    await h.engine.tick()
    c = h.engine.getCase(c.id)
    expect(c.reassignments).toHaveLength(0)
    const q = c.questions.find((x) => x.kind === 'escalation-stuck')!
    expect(c.steps.find((s) => s.id === q.stepId)).toMatchObject({
      departmentId: 'research',
      agentId: 'requirement-research',
    })
    expect(q.choices.map((x) => x.id)).toEqual(['restart', 'instruct'])
    h.launcher.hold = () => false
    await h.engine.answerQuestion(q.id, { choice: 'restart' })
    c = await settle(h, c.id)
    expect(c.status).toBe('waiting_plan_approval')
  })

  it('開發卡住 30 分鐘、有另一個開發 agent：停掉這次、改派（不用問使用者），新的人做完照常往下', async () => {
    await h.companies.add('duo', { mutate: twoDevs })
    let first = true
    h.launcher.hold = (spec) => {
      if (
        first &&
        spec.job.prompt.includes('開發部門：照規劃與設計稿做') &&
        spec.job.prompt.includes('登入功能')
      ) {
        first = false
        return true
      }
      return false
    }
    let c = await toGate([], 'duo')
    await h.engine.approvePlan(c.id, {})
    await until(h, () => h.launcher.live().length === 1 && !first, '工作項目 1 開發卡住')
    await until(
      h,
      () => h.engine.getCase(c.id).workItems.find((w) => w.id === 'wi-2')?.status === 'done',
      '工作項目 2 做完',
    )
    h.clock.minutes(31)
    await h.engine.tick()
    c = await settle(h, c.id)
    expect(c.questions.filter((q) => q.kind === 'escalation-stuck')).toHaveLength(0)
    expect(c.reassignments).toMatchObject([
      { trigger: 'stuck', workItemId: 'wi-1', departmentId: 'development' },
    ])
    const dev = c.steps.find((s) => s.nodeId === 'dev' && s.workItemId === 'wi-1')!
    expect(dev.runIds).toHaveLength(2)
    expect(h.manager.getRun(dev.runIds[0]!).status).toBe('cancelled')
    expect(h.manager.getRun(dev.runIds[1]!).agentId).toBe(c.reassignments[0]!.toAgentId)
    expect(c.status).toBe('waiting_close_approval')
  })
})

describe('找使用者時的每個選項', () => {
  async function escalated(): Promise<{ c: FlowCase; q: FlowCase['questions'][number] }> {
    await h.companies.add('duo', { mutate: twoDevs, settings: { escalationPolicy: 'ask-user' } })
    const c = await toClose(rejects(1, 3), 'duo')
    return { c, q: openQ(c) }
  }

  it('改派：交給另一個開發 agent，用新對話、帶完整歷史，做完照常往下', async () => {
    const { c: c0, q } = await escalated()
    const held = c0.steps.find((s) => s.id === q.stepId)!
    const to = q.choices.find((x) => x.id === 'reassign')!.agentId!
    let c = await h.engine.answerQuestion(q.id, { choice: 'reassign' })
    c = await settle(h, c.id)
    expect(c.reassignments).toMatchObject([{ trigger: 'user', toAgentId: to }])
    const s = c.steps.find((x) => x.id === held.id)!
    expect(s.agentId).toBe(to)
    expect(h.manager.getRun(s.runIds[0]!).prompt).toContain('第 1 次不過')
    expect(c.questions.find((x) => x.id === q.id)).toMatchObject({
      choice: 'reassign',
      status: 'answered',
    })
    expect(c.status).toBe('waiting_close_approval')
  })

  it('用新對話重做：同一個 agent 重派', async () => {
    const { c: c0, q } = await escalated()
    const held = c0.steps.find((s) => s.id === q.stepId)!
    const prevAgent = c0.steps
      .filter((s) => s.nodeId === 'dev' && s.workItemId === 'wi-1')
      .at(-2)!.agentId
    let c = await h.engine.answerQuestion(q.id, { choice: 'restart' })
    c = await settle(h, c.id)
    expect(c.reassignments).toHaveLength(0)
    const s = c.steps.find((x) => x.id === held.id)!
    expect(s.runIds).toHaveLength(1)
    expect(h.manager.getRun(s.runIds[0]!).prompt).toContain('用新的對話重做')
    expect(s.agentId).toBe(prevAgent)
    expect(c.status).toBe('waiting_close_approval')
  })

  it('取消這個工作項目：它的工作都停掉，其他工作項目做完就回報', async () => {
    const { q } = await escalated()
    let c = await h.engine.answerQuestion(q.id, { choice: 'cancel-item' })
    c = await settle(h, c.id)
    expect(c.workItems.find((w) => w.id === 'wi-1')?.status).toBe('cancelled')
    expect(c.steps.find((s) => s.id === q.stepId)?.status).toBe('cancelled')
    expect(c.status).toBe('waiting_close_approval')
    expect(c.timeline.some((t) => t.type === 'work-item.cancelled')).toBe(true)
  })

  it('文字指示：交給開發繼續；選文字指示但沒寫內容會被擋', async () => {
    const { q } = await escalated()
    await expect(
      later(() => h.engine.answerQuestion(q.id, { choice: 'instruct' })),
    ).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    })
    await expect(h.engine.answerQuestion(q.id, { choice: 'doc-fix' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    })
    let c = await h.engine.answerQuestion(q.id, { choice: 'instruct', answer: '先拿掉登出功能' })
    c = await settle(h, c.id)
    const s = c.steps.find((x) => x.id === q.stepId)!
    expect(h.manager.getRun(s.runIds[0]!).prompt).toContain('先拿掉登出功能')
    expect(c.status).toBe('waiting_close_approval')
  })
})

const MISMATCH = {
  document: '操作說明 第 2 節',
  says: '按「匯出」會下載 CSV',
  reality: '按「匯出」沒有反應',
  evidence: 'run:驗證報告截圖',
}

describe('文件部門回報「文件與實際對不上」', () => {
  it('專案經理判斷文件寫錯：文件部門修正文件', async () => {
    const c = await toGate([
      { department: 'documentation', stepKind: 'copy', once: true, mismatches: [MISMATCH] },
      { department: 'pm', stepKind: 'mismatch-triage', classify: 'doc-wrong' },
    ])
    expect(c.mismatches).toHaveLength(1)
    const m = c.mismatches[0]!
    expect(m).toMatchObject({
      ...MISMATCH,
      status: 'resolved',
      classification: 'doc-wrong',
      reportedBy: { departmentId: 'documentation', agentId: 'documentation-1' },
    })
    expect(c.handoffs.find((x) => x.id === m.handoffId)).toMatchObject({
      kind: 'mismatch',
      from: { departmentId: 'documentation' },
      to: { departmentId: 'pm' },
    })
    expect(
      c.steps.filter((s) => s.mismatchId === m.id).map((s) => [s.kind, s.departmentId, s.status]),
    ).toEqual([
      ['mismatch-triage', 'pm', 'done'],
      ['doc-fix', 'documentation', 'done'],
    ])
    expect(lastPrompt(c, (s) => s.kind === 'doc-fix')).toContain('按「匯出」沒有反應')
    expect(c.timeline.map((t) => t.type)).toEqual(
      expect.arrayContaining([
        'mismatch.reported',
        'mismatch.classified',
        'mismatch.doc-fix',
        'mismatch.resolved',
      ]),
    )
  })

  it('專案經理判斷實作錯：開新的工作項目給開發，照常驗證、審查，做完才算處理完', async () => {
    let c = await toGate([
      {
        department: 'documentation',
        stepKind: 'copy',
        flow: 'dispatch-to-done',
        once: true,
        mismatches: [MISMATCH],
      },
      { department: 'pm', stepKind: 'mismatch-triage', classify: 'impl-wrong' },
    ])
    await h.engine.approvePlan(c.id, {})
    c = await settle(h, c.id)
    const m = c.mismatches[0]!
    expect(m).toMatchObject({
      classification: 'impl-wrong',
      status: 'resolved',
      workItemId: 'wi-3',
    })
    expect(c.workItems.find((w) => w.id === 'wi-3')).toMatchObject({
      source: 'mismatch',
      status: 'done',
      title: '文件對不上：操作說明 第 2 節',
    })
    expect(nodePath(c, 'wi-3')).toEqual(['dev', 'verify', 'review'])
    expect(c.handoffs.find((x) => x.kind === 'work-order' && x.workItemId === 'wi-3')).toBeTruthy()
    expect(c.status).toBe('waiting_close_approval')
  })

  it('專案經理判斷不了：問使用者（選項：改文件／開工作項目／文字指示），選改文件', async () => {
    let c = await toGate([
      {
        department: 'documentation',
        stepKind: 'copy',
        flow: 'dispatch-to-done',
        once: true,
        mismatches: [MISMATCH],
      },
      { department: 'pm', stepKind: 'mismatch-triage', classify: 'unclear' },
    ])
    await h.engine.approvePlan(c.id, {})
    c = await settle(h, c.id)
    const q = c.questions.find((x) => x.kind === 'mismatch' && x.status === 'open')!
    expect(q.askedBy.departmentId).toBe('pm')
    expect(q.text).toContain('按「匯出」會下載 CSV')
    expect(q.choices.map((x) => x.id)).toEqual(['doc-fix', 'dev-fix', 'instruct'])
    expect(c.mismatches[0]).toMatchObject({ status: 'asked-user', questionId: q.id })
    c = await h.engine.answerQuestion(q.id, { choice: 'doc-fix' })
    c = await settle(h, c.id)
    expect(c.mismatches[0]).toMatchObject({ status: 'resolved' })
    expect(c.steps.some((s) => s.kind === 'doc-fix' && s.status === 'done')).toBe(true)
  })

  it('問使用者時寫文字指示：專案經理帶著回答再判斷一次', async () => {
    let c = await toGate([
      { department: 'documentation', stepKind: 'copy', once: true, mismatches: [MISMATCH] },
      { department: 'pm', stepKind: 'mismatch-triage', nth: 1, classify: 'unclear' },
      { department: 'pm', stepKind: 'mismatch-triage', nth: 2, classify: 'doc-wrong' },
    ])
    const q = c.questions.find((x) => x.kind === 'mismatch' && x.status === 'open')!
    // 圖 1 還不能開工作項目：選項沒有 dev-fix
    expect(q.choices.map((x) => x.id)).toEqual(['doc-fix', 'instruct'])
    c = await h.engine.answerQuestion(q.id, { answer: '以實際為準，改文件' })
    c = await settle(h, c.id)
    const triage = c.steps.filter((s) => s.kind === 'mismatch-triage')
    expect(triage).toHaveLength(2)
    expect(h.manager.getRun(triage[1]!.runIds[0]!).prompt).toContain('以實際為準，改文件')
    expect(c.mismatches[0]).toMatchObject({ status: 'resolved', classification: 'doc-wrong' })
  })
})

describe('整合試跑（#70）發現的問題', () => {
  it('同一份文件的對不上還沒處理完，文件部門又回報：不重複開判斷步驟', async () => {
    // 專案經理判斷不了 → 問使用者（還沒回答 = 還沒處理完）；文件部門之後每次更新都回報同一件事
    const c = await toGate([
      { department: 'documentation', stepKind: 'copy', mismatches: [MISMATCH] },
      { department: 'pm', stepKind: 'mismatch-triage', classify: 'unclear' },
    ])
    expect(c.mismatches).toHaveLength(1)
    expect(c.steps.filter((x) => x.kind === 'mismatch-triage')).toHaveLength(1)
    expect(c.timeline.filter((t) => t.type === 'mismatch.duplicate').length).toBeGreaterThan(0)
  })

  it('回答問題後重派新的一次，問問題的那次工作收掉（不再一直掛著「等使用者」）', async () => {
    let c = await toClose([
      { department: 'verification', nth: 1, decision: 'question', question: '測哪個瀏覽器？' },
    ])
    for (let i = 0; i < 5 && c.questions.some((q) => q.status === 'open'); i++) {
      await h.engine.answerQuestion(openQ(c).id, { answer: 'Chromium 就好' })
      c = await settle(h, c.id)
    }
    expect(c.status).toBe('waiting_close_approval')
    // 需求部門（直接問）與驗證部門（經專案經理轉）各問了一題，都回答過了
    const asked = c.steps.filter((x) => x.runIds.length > 1)
    expect(asked.length).toBeGreaterThan(0)
    const runs = c.steps.flatMap((x) => x.runIds).map((id) => h.manager.peekRun(id))
    expect(runs.filter((r) => r?.status === 'waiting_user')).toEqual([])
    for (const s of asked) {
      expect(h.manager.peekRun(s.runIds[0]!)?.status).toBe('cancelled')
    }
  })

  it('結案時還沒派出的步驟直接取消，不留下永遠等著的步驟', async () => {
    const c = await toClose()
    const live = h.engine.getCase(c.id)
    // 模擬「結案當下還有一件專案經理的判斷在等派出」（實測：文件對不上的判斷與修正排在後面）
    const template = live.steps.find((x) => x.kind === 'main' && x.departmentId === 'pm')!
    live.steps.push({
      ...template,
      id: `${c.id}-pending-test`,
      kind: 'mismatch-triage',
      flowId: null,
      nodeId: null,
      status: 'pending',
      runIds: [],
      currentRunId: null,
    })
    await h.engine.approveClose(c.id)
    const after = await settle(h, c.id)
    expect(after.status).toBe('closed')
    expect(after.steps.find((x) => x.id === `${c.id}-pending-test`)?.status).toBe('cancelled')
    expect(after.timeline.map((t) => t.type)).toContain('steps.dropped')
    expect(after.steps.filter((x) => x.status === 'pending')).toEqual([])
    expect(after.questions.filter((q) => q.status === 'open')).toEqual([])
  })
})
