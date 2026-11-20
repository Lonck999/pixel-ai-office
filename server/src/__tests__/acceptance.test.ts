import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { describeAcceptance } from '@pixel-ai-office/shared'
import type { CaseGate, FlowCase } from '@pixel-ai-office/shared'
import { REPO_ROOT } from '../config.ts'
import { formatGate } from '../telegram/format.ts'
import { TEMPLATE_DIR, createHarness, script, settle } from './flowHarness.ts'
import type { Harness, RuleInput } from './flowHarness.ts'

/**
 * 看板 #94 整體驗收：所有工作項目（含優化）都合併進 main 之後、完成報告之前，
 * 驗證部門在主線工作樹跑完整測試、逐項檢查需求文件的驗收條件，交出 acceptance-report。
 * 假 agent 的需求文件有 3 項驗收條件（ac-1～ac-3）。
 */

/** #94 之前的預設設定（17 個 agent、沒有整體驗收）：舊公司照常跑 */
const V3_TEMPLATE_DIR = join(REPO_ROOT, 'config', 'history', 'v3-17-agents')

const DB = { title: '資料表', doneWhen: 'migration 可以跑', role: 'db', priority: 'must' as const }
const API = {
  title: '清單 API',
  doneWhen: 'API 測試通過',
  role: 'backend',
  dependsOn: [1],
  priority: 'must' as const,
}
const WEB = {
  title: '清單頁',
  doneWhen: '畫面可以操作',
  role: 'frontend',
  dependsOn: [2],
  priority: 'must' as const,
}

let h: Harness | null = null
afterEach(async () => {
  await h?.close()
  h = null
})

async function setup(opts: { template?: string; maxRejects?: number } = {}) {
  const harness = await createHarness(
    opts.maxRejects !== undefined ? { maxRejects: opts.maxRejects } : {},
  )
  await harness.companies.add('acme', { template: opts.template ?? TEMPLATE_DIR })
  h = harness
  return harness
}

const UI: RuleInput = { department: 'requirements', nth: 1, needsUi: true }

/** 開案 → 核准架構文件 → 一路做到停下來（等結案，或等使用者回答） */
async function run(
  x: Harness,
  rules: RuleInput[],
  items: Array<Record<string, unknown>> = [DB, API],
): Promise<FlowCase> {
  let c = await x.engine.createCase('acme', {
    title: '記帳網頁',
    idea: '做一個記帳網頁',
    fake: script(rules, { options: 0, workItems: items as never }),
  })
  c = await settle(x, c.id)
  expect(c.status).toBe('waiting_architecture_approval')
  await x.engine.approvePlan(c.id, {})
  return settle(x, c.id, 30_000)
}

const types = (c: FlowCase, type: string) => c.timeline.filter((t) => t.type === type)
const acceptanceRuns = (c: FlowCase) =>
  c.steps.filter((s) => s.kind === 'acceptance' && s.runIds.length > 0).map((s) => s.agentId)
const closeGate = (c: FlowCase): CaseGate =>
  c.gates.find((g) => g.kind === 'close' && g.status === 'open')!
/** 時間軸上兩件事的先後 */
const order = (c: FlowCase, a: string, b: string) => {
  const i = c.timeline.findIndex((t) => t.type === a)
  const j = c.timeline.findIndex((t) => t.type === b)
  return i >= 0 && j >= 0 && i < j
}

describe('#94 整體驗收', { timeout: 60_000 }, () => {
  it('全部通過：沒有畫面的案件只有測試工程師驗，在所有工作項目合併之後、完成報告之前；結案確認附驗收結果', async () => {
    const x = await setup()
    const c = await run(x, [])
    expect(c.status).toBe('waiting_close_approval')
    expect(c.needsUi).toBe(false)
    expect(acceptanceRuns(c)).toEqual(['test-engineer'])
    expect(c.acceptanceRounds).toHaveLength(1)
    const r = c.acceptanceRounds[0]!
    expect(r).toMatchObject({ round: 1, status: 'passed', requirementVersion: 1 })
    expect(r.criteria.map((k) => k.id)).toEqual(['ac-1', 'ac-2', 'ac-3'])
    expect(r.results.map((k) => `${k.id}:${k.result}`)).toEqual([
      'ac-1:pass',
      'ac-2:pass',
      'ac-3:pass',
    ])
    expect(r.fullTests).toEqual([
      expect.objectContaining({ agentId: 'test-engineer', command: 'npm test', passed: true }),
    ])
    expect(r.fixWorkItemIds).toEqual([])
    // 順序：工作項目都做完 → 整體驗收 → 完成報告 → 結案確認
    const tl = c.timeline.map((t) => t.type)
    const lastDone = tl.lastIndexOf('work-item.done')
    const started = tl.indexOf('acceptance.started')
    const passed = tl.indexOf('acceptance.passed')
    const report = c.timeline.findIndex(
      (t) => t.type === 'step.dispatched' && t.message.includes('完成報告'),
    )
    const gate = tl.indexOf('gate.close')
    expect(lastDone).toBeGreaterThan(0)
    expect(started).toBeGreaterThan(lastDone)
    expect(passed).toBeGreaterThan(started)
    expect(report).toBeGreaterThan(passed)
    expect(gate).toBeGreaterThan(report)
    // 驗收是在主線工作樹做的（沒有工作項目、不在 worktree）、交 acceptance-report
    const step = c.steps.find((s) => s.kind === 'acceptance')!
    expect(step).toMatchObject({
      workItemId: null,
      nodeId: 'acceptance',
      departmentId: 'verification',
    })
    const spec = x.launcher.launched.find((l) => l.job.runId === step.runIds[0])!
    expect(spec.job.cwd).toBe('/workspace')
    expect(spec.job.fake?.result?.formatId).toBe('acceptance-report')
    expect(spec.job.prompt).toContain('## 整體驗收（第 1 輪')
    expect(spec.job.prompt).toContain('`ac-3`：重新整理頁面後資料還在')
    expect(spec.job.prompt).toContain('只能寫 `verification/` 底下')
    // 專案經理的完成報告收到驗收結果；交給使用者的完成報告多一段「整體驗收」
    const pm = c.steps.find((s) => s.nodeId === 'pm-report')!
    const sum = c.handoffs.find((k) => k.id === r.summaryHandoffId)!
    expect(pm.inputHandoffIds).toContain(sum.id)
    expect(sum.sections[0]!.body).toContain('ac-1【通過】')
    const g = closeGate(c)
    expect(g.detail).toContain(
      '整體驗收通過（第 1 輪）：3 項驗收條件，3 項通過、0 項不過、0 項無法驗證',
    )
    expect(g.detail).toContain('完整測試（test-engineer）：npm test → 通過')
    const done = c.handoffs.find((k) => k.id === g.handoffId)!
    expect(done.sections.find((s) => s.title === '整體驗收')?.body).toBe(g.detail)
    // Telegram 的結案確認也有
    const tg = formatGate(g, {
      ref: 1,
      companyName: '公司',
      caseTitle: c.title,
      companyId: 'acme',
      caseId: c.id,
      webBaseUrl: 'http://127.0.0.1:5999',
    } as never)
    expect(tg.text).toContain('整體驗收通過（第 1 輪）')
    // 案件可以照常結案
    const closed = await x.engine.approveClose(c.id)
    expect(closed.status).toBe('closed')
  })

  it('有畫面的案件：測試工程師驗完換畫面驗證員（依序），兩份報告合起來', async () => {
    const x = await setup()
    const c = await run(
      x,
      [
        UI,
        // 測試工程師驗不了第 3 項（要看畫面），畫面驗證員驗得到
        {
          department: 'verification',
          agent: 'test-engineer',
          stepKind: 'acceptance',
          acceptance: { notVerifiable: [3] },
        },
      ],
      [DB, API, WEB],
    )
    expect(c.status).toBe('waiting_close_approval')
    expect(c.needsUi).toBe(true)
    expect(acceptanceRuns(c)).toEqual(['test-engineer', 'ui-verifier'])
    const r = c.acceptanceRounds.at(-1)!
    expect(r.status).toBe('passed')
    expect(r.verifiers.map((v) => v.agentId)).toEqual(['test-engineer', 'ui-verifier'])
    expect(r.verifiers.every((v) => v.handoffId)).toBe(true)
    // 有人驗過就算過
    expect(r.results.find((k) => k.id === 'ac-3')).toMatchObject({ result: 'pass' })
    expect(r.results.find((k) => k.id === 'ac-1')?.by).toEqual(['test-engineer', 'ui-verifier'])
    expect(r.fullTests.map((t) => t.agentId)).toEqual(['test-engineer', 'ui-verifier'])
    // 依序：畫面驗證員在測試工程師交出之後才派，而且看得到測試工程師的報告
    const [first, second] = c.steps.filter((s) => s.kind === 'acceptance')
    expect(second!.inputHandoffIds).toContain(r.verifiers[0]!.handoffId)
    expect(first!.inputHandoffIds).not.toContain(r.verifiers[0]!.handoffId)
    // 整體優化（必要的工作項目都合併後）也在整體驗收之前做完
    expect(c.workItems.some((w) => w.role === 'optimization' && w.status === 'done')).toBe(true)
    expect(order(c, 'optimization.created', 'acceptance.started')).toBe(true)
    expect(types(c, 'acceptance.started')).toHaveLength(1)
  })

  it('一項不過 → 平台開修正工作項目給報告寫的角色 → 照常開發、驗證、審查 → 再驗一次通過', async () => {
    const x = await setup()
    const c = await run(x, [
      {
        department: 'verification',
        stepKind: 'acceptance',
        nth: 1,
        acceptance: { fail: [{ criterion: 2, role: 'backend', reason: '清單是舊的在上面' }] },
      },
    ])
    expect(c.status).toBe('waiting_close_approval')
    expect(c.acceptanceRounds.map((r) => `${r.round}:${r.status}`)).toEqual([
      '1:failed',
      '2:passed',
    ])
    const r1 = c.acceptanceRounds[0]!
    expect(r1.results.find((k) => k.id === 'ac-2')).toMatchObject({
      result: 'fail',
      fixRole: 'backend',
      evidence: '清單是舊的在上面',
    })
    expect(r1.fixWorkItemIds).toEqual(['wi-3'])
    const fix = c.workItems.find((w) => w.id === 'wi-3')!
    expect(fix).toMatchObject({ source: 'acceptance', role: 'backend', status: 'done' })
    expect(fix.title).toContain('整體驗收修正（第 1 輪）：ac-2')
    // 修正工作項目走正常的路：後端工程師 → 測試工程師 → 審查
    expect(
      c.steps
        .filter((s) => s.workItemId === 'wi-3' && s.kind === 'main' && s.runIds.length > 0)
        .map((s) => `${s.nodeId}:${s.agentId}`),
    ).toEqual(['dev:backend-engineer', 'verify:test-engineer', 'review:review-1'])
    const wo = c.handoffs.find((k) => k.kind === 'work-order' && k.workItemId === 'wi-3')!
    expect(wo.from.kind).toBe('platform')
    expect(wo.sections.find((s) => s.title.startsWith('不過的項目'))?.body).toContain(
      '清單是舊的在上面',
    )
    // 第二輪的提示提到上一輪不過的項目
    const second = c.steps.filter((s) => s.kind === 'acceptance').at(-1)!
    const spec = x.launcher.launched.find((l) => l.job.runId === second.runIds[0])!
    expect(spec.job.prompt).toContain('## 整體驗收（第 2 輪')
    expect(spec.job.prompt).toContain('上一輪（第 1 輪）不過、已經修過的項目')
    // 完成報告只有一次（第二輪通過之後）
    expect(c.steps.filter((s) => s.nodeId === 'pm-report' && s.runIds.length > 0)).toHaveLength(1)
    expect(closeGate(c).detail).toContain('整體驗收通過（第 2 輪）')
    expect(types(c, 'acceptance.fix-created')).toHaveLength(1)
  })

  it('兩個角色各有不過的項目：照角色各開一個修正工作項目', async () => {
    const x = await setup()
    const c = await run(
      x,
      [
        UI,
        {
          department: 'verification',
          agent: 'ui-verifier',
          stepKind: 'acceptance',
          nth: 2,
          acceptance: {
            fail: [
              { criterion: 1, role: 'frontend', reason: '按鈕按了沒反應' },
              { criterion: 3, role: 'db', reason: '重新整理後資料不見' },
            ],
          },
        },
      ],
      [DB, API, WEB],
    )
    expect(c.status).toBe('waiting_close_approval')
    const r1 = c.acceptanceRounds[0]!
    expect(r1.status).toBe('failed')
    const fixes = r1.fixWorkItemIds.map((id) => c.workItems.find((w) => w.id === id)!)
    expect(fixes.map((w) => w.role).sort()).toEqual(['db', 'frontend'])
    expect(fixes.every((w) => w.status === 'done' && w.source === 'acceptance')).toBe(true)
    // 前端的修正由畫面驗證員驗證、資料庫的由測試工程師
    const verifier = (id: string) =>
      c.steps.find((s) => s.workItemId === id && s.nodeId === 'verify' && s.runIds.length > 0)
        ?.agentId
    expect(verifier(fixes.find((w) => w.role === 'frontend')!.id)).toBe('ui-verifier')
    expect(verifier(fixes.find((w) => w.role === 'db')!.id)).toBe('test-engineer')
    expect(c.acceptanceRounds.at(-1)).toMatchObject({ round: 2, status: 'passed' })
  })

  it('報告少了一項驗收條件 → 平台自動退回請同一個人重交（不開修正工作項目、不找使用者）', async () => {
    const x = await setup()
    const c = await run(x, [
      { department: 'verification', stepKind: 'acceptance', nth: 1, acceptance: { omit: [2] } },
    ])
    expect(c.status).toBe('waiting_close_approval')
    const invalid = types(c, 'acceptance.invalid')
    expect(invalid).toHaveLength(1)
    expect(invalid[0]!.message).toContain('少了驗收條件 ac-2')
    expect(acceptanceRuns(c)).toEqual(['test-engineer', 'test-engineer'])
    expect(c.acceptanceRounds.map((r) => `${r.round}:${r.status}`)).toEqual(['1:passed'])
    expect(c.workItems.filter((w) => w.source === 'acceptance')).toEqual([])
    expect(c.questions).toEqual([])
    const rej = c.handoffs.find((k) => k.kind === 'reject' && k.from.kind === 'platform')!
    expect(rej.rejectReason).toContain('每一項都要有結果')
    // 重交的那一次看得到退回的原因
    const again = c.steps.filter((s) => s.kind === 'acceptance').at(-1)!
    expect(again.inputHandoffIds).toContain(rej.id)
  })

  it('不過的項目寫了不存在的角色 → 一樣自動退回重交', async () => {
    const x = await setup()
    const c = await run(x, [
      {
        department: 'verification',
        stepKind: 'acceptance',
        nth: 1,
        acceptance: { fail: [{ criterion: 1, role: 'devops', reason: '部署失敗' }] },
      },
    ])
    expect(c.status).toBe('waiting_close_approval')
    const invalid = types(c, 'acceptance.invalid')
    expect(invalid).toHaveLength(1)
    expect(invalid[0]!.message).toContain('fixRole「devops」沒有 agent 負責')
    expect(c.acceptanceRounds.map((r) => r.status)).toEqual(['passed'])
    expect(c.workItems.filter((w) => w.source === 'acceptance')).toEqual([])
  })

  it('無法驗證的項目不算不過：列在完成報告與結案確認給使用者', async () => {
    const x = await setup()
    const c = await run(x, [
      { department: 'verification', stepKind: 'acceptance', acceptance: { notVerifiable: [3] } },
    ])
    expect(c.status).toBe('waiting_close_approval')
    const r = c.acceptanceRounds[0]!
    expect(r.status).toBe('passed')
    expect(r.results.find((k) => k.id === 'ac-3')?.result).toBe('not-verifiable')
    expect(c.workItems.filter((w) => w.source === 'acceptance')).toEqual([])
    const g = closeGate(c)
    expect(g.detail).toContain('2 項通過、0 項不過、1 項無法驗證')
    expect(g.detail).toContain('無法驗證、請你自己確認的項目：')
    expect(g.detail).toContain('- ac-3 重新整理頁面後資料還在：')
    expect(describeAcceptance(r)).toBe(g.detail)
    expect(types(c, 'acceptance.passed')[0]!.message).toContain('1 項無法驗證（完成報告會列給你）')
  })

  it('連續 3 輪沒過 → 第 3 次照退件規則找使用者；選「再修一輪」→ 修好通過', async () => {
    const x = await setup()
    const fail = (nth: number): RuleInput => ({
      department: 'verification',
      stepKind: 'acceptance',
      nth,
      acceptance: { fail: [{ criterion: 1, role: 'backend', reason: `第 ${nth} 輪還是不行` }] },
    })
    let c = await run(x, [fail(1), fail(2), fail(3)])
    expect(c.status).toBe('active')
    expect(c.acceptanceRounds.map((r) => `${r.round}:${r.status}`)).toEqual([
      '1:failed',
      '2:failed',
      '3:failed',
    ])
    // 前兩輪平台自己開修正工作項目；第三輪先停下來問使用者
    expect(c.workItems.filter((w) => w.source === 'acceptance')).toHaveLength(2)
    const q = c.questions.find((k) => k.status === 'open')!
    expect(q).toMatchObject({ kind: 'acceptance', stepId: null })
    expect(q.text).toContain('整體驗收已經 3 輪沒過')
    expect(q.text).toContain('第 3 輪還是不行')
    expect(q.choices.map((k) => k.id)).toEqual(['restart', 'accept-anyway', 'instruct'])
    expect(q.askedBy.departmentId).toBe('pm')
    // 等使用者時不會自己再跑
    expect(c.steps.some((s) => s.status === 'pending' || s.status === 'dispatched')).toBe(false)
    await x.engine.answerQuestion(q.id, { choice: 'restart' })
    c = await settle(x, c.id, 30_000)
    expect(c.status).toBe('waiting_close_approval')
    expect(c.acceptanceRounds.at(-1)).toMatchObject({ round: 4, status: 'passed' })
    expect(c.workItems.filter((w) => w.source === 'acceptance')).toHaveLength(3)
    expect(c.rejectCounts.acceptance).toBe(0)
  })

  it('連續 3 輪沒過，使用者選「不修了」→ 照現在的結果寫完成報告，沒過的項目列在結案確認', async () => {
    const x = await setup()
    const fail = (nth: number): RuleInput => ({
      department: 'verification',
      stepKind: 'acceptance',
      nth,
      acceptance: { fail: [{ criterion: 2, role: 'backend', reason: '排序相反' }] },
    })
    let c = await run(x, [fail(1), fail(2), fail(3)])
    const q = c.questions.find((k) => k.status === 'open')!
    await x.engine.answerQuestion(q.id, { choice: 'accept-anyway' })
    c = await settle(x, c.id, 30_000)
    expect(c.status).toBe('waiting_close_approval')
    expect(c.acceptanceRounds.at(-1)).toMatchObject({ round: 3, status: 'accepted' })
    expect(c.workItems.filter((w) => w.source === 'acceptance')).toHaveLength(2)
    const g = closeGate(c)
    expect(g.detail).toContain('還有 1 項不過，你決定照現在的結果結案')
    expect(g.detail).toContain('- ac-2 清單依日期排序，最新的在最上面：排序相反')
    expect(types(c, 'acceptance.accepted')).toHaveLength(1)
  })

  it('報告一直不合格 3 次 → 找使用者；回答後用新對話重交', async () => {
    const x = await setup()
    const bad = (nth: number): RuleInput => ({
      department: 'verification',
      stepKind: 'acceptance',
      nth,
      acceptance: { omit: [1] },
    })
    let c = await run(x, [bad(1), bad(2), bad(3)])
    expect(c.status).toBe('active')
    expect(types(c, 'acceptance.invalid')).toHaveLength(3)
    const q = c.questions.find((k) => k.status === 'open')!
    expect(q.kind).toBe('acceptance')
    expect(q.text).toContain('整體驗收報告已經 3 次不合格')
    expect(q.choices.map((k) => k.id)).toEqual(['restart', 'instruct'])
    await x.engine.answerQuestion(q.id, { choice: 'instruct', answer: 'ac-1 也要驗' })
    c = await settle(x, c.id, 30_000)
    expect(c.status).toBe('waiting_close_approval')
    expect(c.acceptanceRounds.map((r) => r.status)).toEqual(['passed'])
  })

  it('驗收通過、等結案時使用者試用退回 → 開新工作項目，做完再整體驗收一次、再寫一次完成報告', async () => {
    const x = await setup()
    let c = await run(x, [])
    expect(c.status).toBe('waiting_close_approval')
    await x.engine.returnClose(c.id, { comment: '匯出按鈕沒反應' })
    c = await settle(x, c.id, 30_000)
    expect(c.status).toBe('waiting_close_approval')
    expect(c.acceptanceRounds.map((r) => `${r.round}:${r.status}`)).toEqual([
      '1:superseded',
      '2:passed',
    ])
    expect(c.workItems.at(-1)).toMatchObject({ source: 'user-return', status: 'done' })
    expect(c.steps.filter((s) => s.nodeId === 'pm-report' && s.runIds.length > 0)).toHaveLength(2)
    expect(closeGate(c).detail).toContain('整體驗收通過（第 2 輪）')
  })

  it('驗收中途使用者改需求 → 這一輪不算，受影響的工作項目重做後照新版需求文件再驗', async () => {
    const x = await setup()
    // 讓整體驗收卡住（不交報告），這時提出需求變更
    let held = false
    x.launcher.hold = (spec) => {
      const isAcc = spec.job.fake?.result?.formatId === 'acceptance-report'
      if (isAcc && !held) {
        held = true
        return true
      }
      return false
    }
    let c = await x.engine.createCase('acme', {
      title: '記帳網頁',
      idea: '做一個記帳網頁',
      fake: script(
        [
          {
            department: 'pm',
            stepKind: 'change-impact',
            impact: { workItems: [2], hours: 2, cost: 100 },
          },
        ],
        { options: 0, workItems: [DB, API] as never },
      ),
    })
    c = await settle(x, c.id)
    await x.engine.approvePlan(c.id, {})
    const { until } = await import('./flowHarness.ts')
    await until(
      x,
      () => held && x.engine.getCase(c.id).acceptanceRounds.length === 1,
      '整體驗收開始',
    )
    await x.engine.submitChangeRequest(c.id, {
      change: '清單要能依月份篩選',
      reason: '老闆要看月報',
    })
    await until(
      x,
      () => x.engine.getCase(c.id).gates.some((g) => g.kind === 'change' && g.status === 'open'),
      '需求變更等決定',
      20_000,
    )
    const cr = x.engine.getCase(c.id).changeRequests[0]!
    await x.engine.approveChange(cr.id, {})
    c = await settle(x, c.id, 30_000)
    expect(c.status).toBe('waiting_close_approval')
    expect(
      c.acceptanceRounds.map((r) => `${r.round}:${r.status}:v${r.requirementVersion}`),
    ).toEqual(['1:cancelled:v1', '2:passed:v2'])
    expect(types(c, 'acceptance.cancelled')).toHaveLength(1)
    expect(c.workItems.find((w) => w.id === 'wi-2')?.redoCount).toBe(1)
  })

  it('舊公司（#94 之前的 17 個 agent 設定，沒有整體驗收節點）照常走到結案', async () => {
    const x = await setup({ template: V3_TEMPLATE_DIR })
    const c = await run(x, [])
    expect(c.status).toBe('waiting_close_approval')
    expect(c.acceptanceRounds).toEqual([])
    expect(c.steps.filter((s) => s.kind === 'acceptance')).toEqual([])
    expect(closeGate(c).detail).toBeNull()
    expect(c.steps.some((s) => s.nodeId === 'pm-report' && s.runIds.length > 0)).toBe(true)
    expect((await x.engine.approveClose(c.id)).status).toBe('closed')
  })

  it('重新啟動後整體驗收的紀錄還在（存在案件檔裡）', async () => {
    const x = await setup()
    const c = await run(x, [
      { department: 'verification', stepKind: 'acceptance', acceptance: { notVerifiable: [1] } },
    ])
    await x.restart()
    await x.companies.add('acme', { template: TEMPLATE_DIR })
    const again = x.engine.getCase(c.id)
    expect(again.acceptanceRounds).toHaveLength(1)
    expect(again.acceptanceRounds[0]!.results.find((k) => k.id === 'ac-1')?.result).toBe(
      'not-verifiable',
    )
    expect((await x.engine.approveClose(c.id)).status).toBe('closed')
  })
})
