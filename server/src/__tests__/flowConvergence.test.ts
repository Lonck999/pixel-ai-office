import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FlowCase } from '@pixel-ai-office/shared'
import { REPO_ROOT } from '../config.ts'
import { TEMPLATE_DIR, createHarness, script, settle, until } from './flowHarness.ts'
import type { Harness, RuleInput } from './flowHarness.ts'

/**
 * 看板 #96 文件與專案經理少跑：
 * - 文件部門每個案件只跑兩次：架構文件核准後（記錄需求與架構）、整體驗收結束後（最終交接文件＋檢查文件與實際對不上）
 * - 專案經理只跑開案與完成報告；派工（照排程開工作單）由平台以專案經理的名義做，不派 agent
 * - 升級路徑（文件對不上、退件太多次、需求中途改變）照舊
 */

/** #96 之前的預設設定（每一關一份文件副本、專案經理自己派工） */
const V3_TEMPLATE_DIR = join(REPO_ROOT, 'config', 'history', 'v3-17-agents')

const DB = { title: '資料表', doneWhen: 'migration 可以跑', role: 'db', priority: 'must' as const }
const API = {
  title: '清單 API',
  doneWhen: 'API 測試通過',
  role: 'backend',
  dependsOn: [1],
  priority: 'must' as const,
}
const MISMATCH = {
  document: '操作說明 第 2 節',
  says: '按「匯出」會下載 CSV',
  reality: '按「匯出」沒有反應',
  evidence: 'run:驗證報告截圖',
}

let h: Harness | null = null
afterEach(async () => {
  await h?.close()
  h = null
})

async function setup(template = TEMPLATE_DIR, maxRejects?: number): Promise<Harness> {
  const x = await createHarness(maxRejects !== undefined ? { maxRejects } : {})
  await x.companies.add('acme', { template })
  h = x
  return x
}

async function run(x: Harness, rules: RuleInput[] = []): Promise<FlowCase> {
  let c = await x.engine.createCase('acme', {
    title: '記帳工具',
    idea: '做一個記帳工具',
    fake: script(rules, { options: 0, workItems: [DB, API] as never }),
  })
  c = await settle(x, c.id)
  expect(c.status).toBe('waiting_architecture_approval')
  await x.engine.approvePlan(c.id, {})
  return settle(x, c.id, 30_000)
}

/** 各部門派了幾次 agent */
function runsPerDept(c: FlowCase): Record<string, number> {
  const out: Record<string, number> = {}
  for (const s of c.steps) {
    if (s.runIds.length > 0) out[s.departmentId] = (out[s.departmentId] ?? 0) + s.runIds.length
  }
  return out
}
const ran = (c: FlowCase, dept: string) =>
  c.steps.filter((s) => s.departmentId === dept && s.runIds.length > 0)
const idx = (c: FlowCase, type: string) => c.timeline.findIndex((t) => t.type === type)

describe('#96 文件與專案經理少跑', { timeout: 60_000 }, () => {
  it('預設流程：文件部門只跑 2 次、專案經理只跑開案與完成報告；派工由平台做', async () => {
    const x = await setup()
    const c = await run(x)
    expect(c.status).toBe('waiting_close_approval')
    expect(runsPerDept(c)).toEqual({
      pm: 2,
      requirements: 1,
      planning: 2,
      documentation: 2,
      development: 2,
      verification: 3,
      review: 2,
    })
    // 專案經理：開案、完成報告
    expect(ran(c, 'pm').map((s) => s.nodeId)).toEqual(['pm-intake', 'pm-report'])
    // 派工那一步平台做掉了：沒有派 agent、工作單一樣以專案經理的名義發出
    const dispatch = c.steps.find((s) => s.nodeId === 'pm-dispatch')!
    expect(dispatch).toMatchObject({ status: 'done', runIds: [] })
    const orders = c.handoffs.filter((k) => k.kind === 'work-order')
    expect(orders).toHaveLength(2)
    for (const o of orders) {
      expect(o.from).toMatchObject({ kind: 'department', departmentId: 'pm' })
      expect(o.runId).toBeNull()
      expect(o.sections.map((s) => s.title)).toEqual(
        expect.arrayContaining(['做什麼', '交給誰', '什麼時候算做完']),
      )
    }
    expect(c.timeline.find((t) => t.type === 'step.platform')?.message).toContain(
      '的派工由平台照排程處理（2 個工作項目），不另外派 agent',
    )
    expect(c.timeline.find((t) => t.type === 'work-items.created')?.message).toContain(
      '把排程的 2 個工作項目變成工作單，照角色派工',
    )
    // 文件部門第一次：架構核准之後，收到需求文件與架構文件
    const [first, last] = ran(c, 'documentation')
    expect(first).toMatchObject({ kind: 'copy', flowId: null, nodeId: null })
    const inputs = first!.inputHandoffIds.map((id) => c.handoffs.find((k) => k.id === id)!)
    expect(inputs.map((k) => k.formatId).sort()).toEqual(['architecture-doc', 'requirements-doc'])
    expect(idx(c, 'docs.milestone')).toBeGreaterThan(idx(c, 'gate.approved'))
    const p1 = x.launcher.launched.find((l) => l.job.runId === first!.runIds[0])!
    expect(p1.job.prompt).toContain('這是這個案件你第一次工作')
    // 第二次：整體驗收通過之後、完成報告之前；收到驗收結果
    expect(last).toMatchObject({ kind: 'copy', flowId: 'dispatch-to-done', nodeId: 'acceptance' })
    const summary = c.acceptanceRounds[0]!.summaryHandoffId!
    expect(last!.inputHandoffIds).toContain(summary)
    expect(idx(c, 'docs.final')).toBeGreaterThan(idx(c, 'acceptance.passed'))
    const reportAt = c.timeline.findIndex(
      (t) => t.type === 'step.dispatched' && t.message.includes('完成報告'),
    )
    const docsDone = c.timeline.map((t) => t.type).lastIndexOf('docs.updated')
    expect(reportAt).toBeGreaterThan(docsDone)
    const p2 = x.launcher.launched.find((l) => l.job.runId === last!.runIds[0])!
    expect(p2.job.prompt).toContain('第二次、也是最後一次工作')
    expect(p2.job.prompt).toContain('docs/README.md')
    // 完成報告看得到最終交接文件
    const docsOut = c.handoffs.filter((k) => k.kind === 'docs').at(-1)!
    expect(c.steps.find((s) => s.nodeId === 'pm-report')!.inputHandoffIds).toContain(docsOut.id)
    // 不再有每一關的文件副本；各關的交接單平台都還留著
    expect(c.handoffs.filter((k) => k.kind === 'copy')).toEqual([])
    expect(c.handoffs.filter((k) => k.kind === 'handoff').length).toBeGreaterThanOrEqual(8)
    expect((await x.engine.approveClose(c.id)).status).toBe('closed')
    // 結案後也不會再派文件
    const closed = await settle(x, c.id)
    expect(ran(closed, 'documentation')).toHaveLength(2)
  })

  it('舊設定（#96 之前）：每一關一份文件副本、專案經理自己派工，照舊', async () => {
    const x = await setup(V3_TEMPLATE_DIR)
    const c = await run(x)
    expect(c.status).toBe('waiting_close_approval')
    const per = runsPerDept(c)
    expect(per.pm).toBe(3)
    expect(per.documentation).toBeGreaterThan(2)
    expect(c.handoffs.filter((k) => k.kind === 'copy').length).toBeGreaterThan(5)
    expect(c.steps.find((s) => s.nodeId === 'pm-dispatch')!.runIds).toHaveLength(1)
    expect(c.timeline.some((t) => t.type === 'step.platform')).toBe(false)
  })

  it('最終交接文件回報對不上、專案經理判斷文件寫錯 → 文件修正後才寫完成報告', async () => {
    const x = await setup()
    const c = await run(x, [
      { department: 'documentation', stepKind: 'copy', nth: 2, mismatches: [MISMATCH] },
      { department: 'pm', stepKind: 'mismatch-triage', classify: 'doc-wrong' },
    ])
    expect(c.status).toBe('waiting_close_approval')
    expect(c.mismatches.map((m) => [m.status, m.classification])).toEqual([
      ['resolved', 'doc-wrong'],
    ])
    // 多的只有升級路徑：專案經理判斷一次、文件部門修正一次
    expect(ran(c, 'pm').map((s) => s.kind)).toEqual(['main', 'mismatch-triage', 'main'])
    expect(ran(c, 'documentation').map((s) => s.kind)).toEqual(['copy', 'copy', 'doc-fix'])
    expect(idx(c, 'docs.final-waiting')).toBeGreaterThan(0)
    const reportAt = c.timeline.findIndex(
      (t) => t.type === 'step.dispatched' && t.message.includes('完成報告'),
    )
    expect(reportAt).toBeGreaterThan(idx(c, 'mismatch.resolved'))
    expect(ran(c, 'pm').filter((s) => s.nodeId === 'pm-report')).toHaveLength(1)
  })

  it('最終交接文件回報對不上、判斷做錯了 → 開修正工作項目，做完重新整體驗收、重寫最終文件，再寫完成報告', async () => {
    const x = await setup()
    const c = await run(x, [
      { department: 'documentation', stepKind: 'copy', nth: 2, mismatches: [MISMATCH] },
      { department: 'pm', stepKind: 'mismatch-triage', classify: 'impl-wrong' },
    ])
    expect(c.status).toBe('waiting_close_approval')
    expect(c.workItems.at(-1)).toMatchObject({ source: 'mismatch', status: 'done' })
    expect(c.mismatches[0]).toMatchObject({ status: 'resolved', classification: 'impl-wrong' })
    expect(c.acceptanceRounds.map((r) => `${r.round}:${r.status}`)).toEqual([
      '1:superseded',
      '2:passed',
    ])
    // 文件：架構後一次＋兩次最終（第一次的被修正實作作廢、重做）
    expect(ran(c, 'documentation').map((s) => s.nodeId)).toEqual([null, 'acceptance', 'acceptance'])
    expect(ran(c, 'pm').filter((s) => s.nodeId === 'pm-report')).toHaveLength(1)
  })

  it('退件太多次照舊找使用者（平台用專案經理的名義問，不派專案經理）', async () => {
    const x = await setup(TEMPLATE_DIR, 2)
    // wi-2 依賴 wi-1，wi-1 停下來等使用者時 wi-2 還在等，所以不能用 settle
    let c = await x.engine.createCase('acme', {
      title: '記帳工具',
      idea: '做一個記帳工具',
      fake: script(
        [
          { department: 'verification', workItem: 1, nth: 1, decision: 'reject' },
          { department: 'verification', workItem: 1, nth: 2, decision: 'reject' },
        ],
        { options: 0, workItems: [DB, API] as never },
      ),
    })
    c = await settle(x, c.id)
    await x.engine.approvePlan(c.id, {})
    await until(
      x,
      () => x.engine.getCase(c.id).questions.some((k) => k.status === 'open'),
      '退件太多次找使用者',
      20_000,
    )
    c = x.engine.getCase(c.id)
    expect(c.status).toBe('active')
    const q = c.questions.find((k) => k.status === 'open')!
    expect(q.kind).toBe('escalation-reject')
    expect(q.askedBy.departmentId).toBe('pm')
    expect(ran(c, 'pm').map((s) => s.nodeId)).toEqual(['pm-intake'])
    await x.engine.answerQuestion(q.id, { choice: 'restart' })
    const done = await settle(x, c.id, 30_000)
    expect(done.status).toBe('waiting_close_approval')
    expect(runsPerDept(done)).toMatchObject({ pm: 2, documentation: 2 })
  })

  it('結案前使用者退回：新的工作單平台開，做完文件再寫一次最終文件、專案經理再寫一次完成報告', async () => {
    const x = await setup()
    let c = await run(x)
    await x.engine.returnClose(c.id, { comment: '匯出按鈕沒反應' })
    c = await settle(x, c.id, 30_000)
    expect(c.status).toBe('waiting_close_approval')
    expect(ran(c, 'pm').map((s) => s.nodeId)).toEqual(['pm-intake', 'pm-report', 'pm-report'])
    expect(ran(c, 'documentation').map((s) => s.nodeId)).toEqual([null, 'acceptance', 'acceptance'])
  })
})
