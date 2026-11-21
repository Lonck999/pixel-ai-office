import { afterEach, describe, expect, it } from 'vitest'
import type { FlowCase } from '@pixel-ai-office/shared'
import { script, settle } from './flowHarness.ts'
import type { RuleInput } from './flowHarness.ts'
import { createGitWorld, timelineOf } from './gitWorld.ts'
import type { GitWorld } from './gitWorld.ts'

/**
 * 看板 #101：現有專案的流程（現況、基準、跟基準比）與優化案件。
 * 用主機上真的 git 跑流程引擎，假 agent 照劇本真的寫檔、commit、合併。
 */

let w: GitWorld | null = null
afterEach(async () => {
  await w?.close()
  w = null
})

type Items = Array<Record<string, unknown>>

const OLD = 'test/report.test.js > 月報表四捨五入'
const NEW = 'test/sum.test.js > 加總'

const ONE: Items = [{ title: 'API', doneWhen: 'API 可以用', role: 'backend', priority: 'must' }]
const THREE: Items = [
  { title: '資料表', doneWhen: '資料表建好', role: 'db', priority: 'must' },
  { title: 'API', doneWhen: 'API 可以用', role: 'backend', priority: 'must', dependsOn: [1] },
  { title: '匯出', doneWhen: '可以匯出', role: 'backend', priority: 'must', dependsOn: [2] },
]

async function open(
  x: GitWorld,
  rules: RuleInput[],
  items: Items,
  body: Record<string, unknown> = { title: '記帳工具', idea: '把匯出改成 CSV' },
): Promise<FlowCase> {
  const c = await x.h.engine.createCase('acme', {
    ...body,
    fake: script(rules, { options: 0, workItems: items as never }),
  })
  return await settle(x.h, c.id, 60_000)
}

async function run(
  x: GitWorld,
  rules: RuleInput[],
  items: Items,
  body?: Record<string, unknown>,
): Promise<FlowCase> {
  const c = await open(x, rules, items, body)
  expect(c.status).toBe('waiting_architecture_approval')
  await x.h.engine.approvePlan(c.id, {})
  return await settle(x.h, c.id, 120_000)
}

const prompts = (x: GitWorld): string[] => x.launcher.launched.map((s) => s.job.prompt)
const indexOf = (x: GitWorld, text: string): number => prompts(x).findIndex((p) => p.includes(text))

describe('現有專案：基準與各角色的工作內容（真的 git）', { timeout: 240_000 }, () => {
  it('工作區已經有專案 → 測試工程師先跑基準、架構師等基準跑完才開始；工作內容有「現有專案」與基準；完成報告附基準', async () => {
    w = await createGitWorld()
    const c = await run(w, [], ONE)
    expect(c.status).toBe('waiting_close_approval')
    expect(c.existingProject).toBe(true)
    expect(c.kind).toBe('standard')
    expect(c.baseline).toMatchObject({ status: 'done', testsRunnable: true, failingTests: [] })
    expect(c.baseline!.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(c.baseline!.commands.map((x) => x.kind)).toEqual(
      expect.arrayContaining(['install', 'test']),
    )
    // 基準那一步：測試工程師、交 baseline-report、只能寫 verification/
    const step = c.steps.find((s) => s.kind === 'baseline')!
    expect(step).toMatchObject({ agentId: 'test-engineer', status: 'done' })
    expect(c.steps.filter((s) => s.kind === 'baseline')).toHaveLength(1)
    const spec = w.launcher.launched.find((s) => s.job.prompt.includes('## 基準（接手現有專案）'))!
    expect(spec.job.fake?.result?.formatId).toBe('baseline-report')
    expect(spec.job.prompt).toContain('failingTests')
    expect(spec.job.prompt).toContain('not-runnable')
    expect(spec.job.prompt).toContain('不要改程式')
    // 順序：基準 → 架構師（架構師的工作內容裡已經有基準的結果）
    const iBase = indexOf(w, '## 基準（接手現有專案）')
    const iArch = indexOf(w, '## 現有專案（公司工作區已經有程式')
    expect(iBase).toBeGreaterThanOrEqual(0)
    expect(iArch).toBeGreaterThan(iBase)
    const arch = prompts(w)[iArch]!
    for (const must of [
      '先讀現有的程式',
      '現況',
      '這次要改哪裡、不改哪裡',
      '照專案現在的樣子抄',
      '### 基準',
    ]) {
      expect(arch, must).toContain(must)
    }
    expect(timelineOf(c, 'baseline.started')).toHaveLength(1)
    expect(timelineOf(c, 'baseline.done')).toHaveLength(1)
    // 架構核准關卡看得到基準
    const gate = c.gates.find((g) => g.kind === 'architecture')!
    expect(gate.detail).toContain('基準（開工前在原本的程式上跑的結果）')
    // 排程、工程師、驗證、審查
    const all = prompts(w)
    const sched = all.find((p) => p.includes('## 專案骨架與估計時間'))!
    expect(sched).toContain('公司工作區已經有專案')
    expect(sched).toContain('不要讓兩個可以同時開工的工作項目改同一個檔案')
    expect(all.some((p) => p.includes('照現有的風格') && p.includes('不要升級或更換套件'))).toBe(
      true,
    )
    expect(all.some((p) => p.includes('跟這個工作項目無關的改動要退回'))).toBe(true)
    expect(all.some((p) => p.includes('基準就已經失敗的測試不算這個案件造成的'))).toBe(true)
    expect(c.workItems.some((x) => x.scaffold)).toBe(false)
    // 完成報告附基準
    const report = c.handoffs.find(
      (h) => h.id === c.gates.find((g) => g.kind === 'close')!.handoffId,
    )!
    expect(report.sections.map((s) => s.title)).toContain('基準（開工前）')
  })

  it('#103 這家公司有 python＋postgres：基準的工作內容多了「Python 的測試、要資料庫的測試怎麼跑」，每次派工都附「這家公司的環境」與這次工作自己的資料庫', async () => {
    w = await createGitWorld()
    w.h.companies.configs.get('acme')!.company.envs = ['python', 'postgres']
    const c = await run(w, [], ONE)
    expect(c.baseline).toMatchObject({ status: 'done' })
    const spec = w.launcher.launched.find((s) => s.job.prompt.includes('## 基準（接手現有專案）'))!
    expect(spec.job.prompt).toContain('**這家公司有 Python**')
    expect(spec.job.prompt).toContain('**這家公司有 PostgreSQL**')
    expect(spec.job.prompt).toContain('createdb "$PAO_PG_DATABASE"')
    expect(spec.job.prompt).not.toContain('這家公司有 CMake')
    expect(spec.job.prompt).not.toContain('要 Python、要資料庫伺服器')
    // 環境那一段在基準的說明後面（平台最後才附），寫著這次工作自己的資料庫
    expect(spec.job.prompt.indexOf('## 這家公司的環境')).toBeGreaterThan(
      spec.job.prompt.indexOf('## 基準（接手現有專案）'),
    )
    expect(spec.database?.name).toMatch(/^pao_[a-z0-9_]+$/)
    expect(spec.job.prompt).toContain(`\`${spec.database!.name}\``)
    // 每一次派工都有，而且各用各的資料庫名稱
    expect(w.launcher.launched.length).toBeGreaterThan(5)
    expect(w.launcher.launched.every((s) => s.job.prompt.includes('## 這家公司的環境'))).toBe(true)
    const names = w.launcher.launched.map((s) => s.database?.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it('沒有設選用環境的公司：基準的工作內容不多寫，跑不起來的照「這家公司的環境」寫沒有的東西處理', async () => {
    w = await createGitWorld()
    await run(w, [], ONE)
    const spec = w.launcher.launched.find((s) => s.job.prompt.includes('## 基準（接手現有專案）'))!
    expect(spec.job.prompt).not.toContain('這家公司有 Python')
    expect(spec.job.prompt).not.toContain('這家公司有 PostgreSQL')
    expect(spec.job.prompt).toContain('「這家公司的環境」寫**沒有**的東西')
  })

  it('空的工作區：不是現有專案，不跑基準，工作內容沒有「現有專案」', async () => {
    w = await createGitWorld({ seed: false })
    const c = await run(w, [], ONE)
    expect(c.status).toBe('waiting_close_approval')
    expect(c.existingProject).toBe(false)
    expect(c.baseline).toBeNull()
    expect(c.steps.some((s) => s.kind === 'baseline')).toBe(false)
    expect(prompts(w).some((p) => p.includes('## 現有專案') || p.includes('## 基準'))).toBe(false)
    expect(c.workItems.filter((x) => x.scaffold)).toHaveLength(1)
  })

  it('基準就失敗的測試不算在案件上：驗證與整體驗收都照樣通過，沒有退件、沒有修正工作項目', async () => {
    w = await createGitWorld()
    const c = await run(
      w,
      [{ department: 'verification', stepKind: 'baseline', baseline: { failingTests: [OLD] } }],
      ONE,
    )
    expect(c.status).toBe('waiting_close_approval')
    expect(c.baseline).toMatchObject({ status: 'done', testsRunnable: true, failingTests: [OLD] })
    // 驗證報告：測試沒全過（passed=false），但沒過的就是基準那一個 → 平台收
    const ver = c.handoffs.find(
      (h) => h.formatId === 'verification-report' && h.kind === 'handoff' && h.workItemId,
    )!
    expect(ver.decision).toBe('pass')
    expect(ver.details).toMatchObject({ automatedTests: { passed: false, failingTests: [OLD] } })
    expect(c.workItems.map((x) => `${x.status}:${x.rejects}`)).toEqual(['done:0'])
    const known = timelineOf(c, 'baseline.known-failures').map((t) => t.message)
    expect(known.some((m) => m.includes('驗證通過'))).toBe(true)
    expect(known.some((m) => m.includes('整體驗收') && m.includes(OLD))).toBe(true)
    // 整體驗收一輪就過，完整測試算過
    expect(c.acceptanceRounds.map((r) => r.status)).toEqual(['passed'])
    expect(c.acceptanceRounds[0]!.fullTests[0]).toMatchObject({ passed: true })
    expect(c.acceptanceRounds[0]!.fullTests[0]!.summary).toContain('基準就已經失敗')
    expect(c.workItems.filter((x) => x.source === 'acceptance')).toEqual([])
    const report = c.handoffs.find(
      (h) => h.id === c.gates.find((g) => g.kind === 'close')!.handoffId,
    )!
    expect(report.sections.find((s) => s.title === '基準（開工前）')!.body).toContain(OLD)
  })

  it('新的失敗算在案件上：驗證看到基準沒有的失敗 → 退回工程師（原因只寫新的那一個），修好才過', async () => {
    w = await createGitWorld()
    const c = await run(
      w,
      [
        { department: 'verification', stepKind: 'baseline', baseline: { failingTests: [OLD] } },
        { department: 'verification', workItem: 1, nth: 1, failingTests: [OLD, NEW] },
      ],
      ONE,
    )
    expect(c.status).toBe('waiting_close_approval')
    expect(c.workItems.map((x) => `${x.status}:${x.rejects}`)).toEqual(['done:1'])
    const rej = c.handoffs.find((h) => h.kind === 'reject' && h.formatId === 'verification-report')!
    expect(rej.rejectReason).toContain(NEW)
    expect(rej.rejectReason).not.toContain(OLD)
    expect(rej.details).toMatchObject({
      automatedTests: { passed: false, failingTests: [OLD, NEW] },
    })
  })

  it('新的失敗算在案件上：整體驗收的完整測試有基準沒有的失敗 → 這一輪不過、開修正工作項目，修好再驗才過', async () => {
    w = await createGitWorld()
    const c = await run(
      w,
      [
        { department: 'verification', stepKind: 'baseline', baseline: { failingTests: [OLD] } },
        { department: 'verification', stepKind: 'acceptance', nth: 1, failingTests: [OLD, NEW] },
      ],
      ONE,
    )
    expect(c.status).toBe('waiting_close_approval')
    expect(c.acceptanceRounds.map((r) => r.status)).toEqual(['failed', 'passed'])
    const failed = c.acceptanceRounds[0]!.results.filter((x) => x.result === 'fail')
    expect(failed).toHaveLength(1)
    expect(failed[0]!.id).toMatch(/^full-test-/)
    expect(failed[0]!.evidence).toContain(NEW)
    expect(failed[0]!.evidence).not.toContain(OLD)
    expect(c.acceptanceRounds[0]!.fullTests[0]).toMatchObject({ passed: false })
    const fix = c.workItems.filter((x) => x.source === 'acceptance')
    expect(fix).toHaveLength(1)
    expect(fix[0]!.status).toBe('done')
  })

  it('優化工程師交的測試有基準沒有的失敗：平台不收，請他重交（真的 agent 沒照規則做的時候）', async () => {
    w = await createGitWorld()
    const c = await run(
      w,
      [
        { department: 'verification', stepKind: 'baseline', baseline: { failingTests: [OLD] } },
        { department: 'development', agent: 'optimizer', nth: 1, failingTests: [OLD, NEW] },
      ],
      [
        {
          title: '報表加快',
          doneWhen: '報表 1 秒內',
          role: 'optimization',
          priority: 'must',
          optimization: { target: '報表 1 秒內', scope: 'performance' },
        },
      ],
    )
    expect(c.status).toBe('waiting_close_approval')
    const retry = timelineOf(c, 'step.case-rule-retry')
    expect(retry).toHaveLength(1)
    expect(retry[0]!.message).toContain(NEW)
    expect(retry[0]!.message).not.toContain(OLD)
    // 重交的那一次：沒過的只有基準那一個 → 收
    expect(c.workItems[0]).toMatchObject({ status: 'done', rejects: 0 })
  })

  it('專案在這個環境裝不起來：基準照實記錄，架構核准關卡列出無法驗證的東西，案件照常做完', async () => {
    w = await createGitWorld()
    let c = await open(
      w,
      [{ department: 'verification', stepKind: 'baseline', baseline: { notRunnable: true } }],
      ONE,
    )
    expect(c.status).toBe('waiting_architecture_approval')
    expect(c.baseline).toMatchObject({ status: 'done', testsRunnable: false, notifiedUser: true })
    expect(c.baseline!.notVerifiable.length).toBeGreaterThan(0)
    const gate = c.gates.find((g) => g.kind === 'architecture')!
    expect(gate.detail).toContain('這個環境沒辦法驗證的')
    expect(gate.detail).toContain('要你自己確認')
    await w.h.engine.approvePlan(c.id, {})
    c = await settle(w.h, c.id, 120_000)
    expect(c.status).toBe('waiting_close_approval')
    expect(prompts(w).some((p) => p.includes('基準時測試在這個環境就跑不起來'))).toBe(true)
  })

  it('基準跑不出結果（工作失敗）：不找使用者，記下來，案件照常繼續（沒有基準可以比）', async () => {
    w = await createGitWorld()
    const c = await open(w, [{ department: 'verification', stepKind: 'baseline', fail: true }], ONE)
    expect(c.status).toBe('waiting_architecture_approval')
    expect(c.baseline).toMatchObject({ status: 'failed' })
    expect(timelineOf(c, 'baseline.failed')).toHaveLength(1)
    expect(c.questions.filter((q) => q.status === 'open')).toEqual([])
    expect(c.gates.find((g) => g.kind === 'architecture')!.detail).toContain('基準沒有結果')
  })
})

describe('優化案件（kind=optimize）', { timeout: 240_000 }, () => {
  const OPT = (n: number): Items =>
    Array.from({ length: n }, (_, i) => ({
      title: `優化 ${i + 1}`,
      doneWhen: `目標 ${i + 1} 達到`,
      role: 'optimization',
      priority: 'must',
      ...(i > 0 ? { dependsOn: [i] } : {}),
      optimization: { target: `目標 ${i + 1}`, scope: 'performance' },
    }))
  const BODY = {
    title: '加快報表',
    kind: 'optimize',
    goals: { text: '報表產生時間減半', scopes: ['performance', 'tests'] },
  }

  it('開案的檢查：空的工作區不能開優化案件；目標不能是空的；一般案件不能帶 goals', async () => {
    w = await createGitWorld({ seed: false })
    const world = w
    // 格式檢查是同步丟出來的，包成 async 統一用 rejects 接
    const tryOpen = async (body: unknown) => world.h.engine.createCase('acme', body)
    await expect(tryOpen(BODY)).rejects.toMatchObject({
      statusCode: 409,
      code: 'OPTIMIZE_NEEDS_PROJECT',
    })
    await expect(tryOpen({ kind: 'optimize' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(tryOpen({ idea: '做東西', goals: { text: 'x' } })).rejects.toMatchObject({
      statusCode: 400,
    })
    await expect(tryOpen({ kind: 'weird', idea: 'x' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(tryOpen({})).rejects.toMatchObject({ statusCode: 400 })
  })

  it('優化案件跑到結案確認：4 個優化工作項目（超過一般案件的 3 個）都做完、不另外排整體優化、完成報告有優化前後對照表', async () => {
    w = await createGitWorld()
    const c = await run(
      w,
      [],
      [
        ...OPT(4),
        { title: '補整合測試', doneWhen: '有匯出的整合測試', role: 'test', priority: 'must' },
      ],
      BODY,
    )
    expect(c.status).toBe('waiting_close_approval')
    expect(c).toMatchObject({
      kind: 'optimize',
      existingProject: true,
      goals: { text: '報表產生時間減半', scopes: ['performance', 'tests'] },
      idea: '報表產生時間減半',
    })
    expect(c.baseline?.status).toBe('done')
    const opt = c.workItems.filter((x) => x.role === 'optimization')
    expect(opt).toHaveLength(4)
    expect(c.workItems.every((x) => x.status === 'done')).toBe(true)
    expect(
      opt.every((x) => x.optimization?.trigger === 'schedule' && x.optimization.improved),
    ).toBe(true)
    // 不另外排整體優化、預算沒有被用完
    expect(c.workItems.some((x) => x.optimization?.trigger === 'holistic')).toBe(false)
    expect(timelineOf(c, 'optimization.holistic-skipped').map((t) => t.message)).toEqual([
      '這是優化案件（整個案件都是優化），不另外排整體優化',
    ])
    expect(timelineOf(c, 'optimization.budget-exhausted')).toEqual([])
    // 各角色的工作內容
    const all = prompts(w)
    const req = all.find((p) => p.includes('最多問使用者一題'))!
    expect(req).toContain('## 這是優化案件（不是做新功能）')
    expect(req).toContain('報表產生時間減半')
    expect(req).toContain('measurableTargets')
    expect(all.some((p) => p.includes('現況分析＋優化計畫'))).toBe(true)
    const sched = all.find((p) => p.includes('## 專案骨架與估計時間'))!
    expect(sched).toContain('最多 8 個優化工作項目')
    expect(sched).toContain('behaviourChange')
    // 關卡與完成報告
    expect(c.gates.find((g) => g.kind === 'architecture')!.detail).toContain('案件種類：優化案件')
    const report = c.handoffs.find(
      (h) => h.id === c.gates.find((g) => g.kind === 'close')!.handoffId,
    )!
    const table = report.sections.find((s) => s.title === '優化前後')!.body
    expect(table).toContain('| 工作項目 | 量什麼 | 優化前 | 優化後 | 變化 | 方向 |')
    for (const x of opt) expect(table).toContain(`| ${x.id} |`)
    // 最終文件與完成報告的工作內容也拿到對照表
    expect(
      all.filter((p) => p.includes('優化前後對照表') && p.includes('| 工作項目 |')).length,
    ).toBeGreaterThanOrEqual(1)
    await w.h.engine.approveClose(c.id)
    expect((await settle(w.h, c.id, 30_000)).status).toBe('closed')
  })

  it('排程不合優化案件的規則 → 平台退回：會改變行為的工作項目沒寫 behaviourChange、優化工作項目超過上限', async () => {
    w = await createGitWorld({ settings: { optimizeCaseMaxItems: 2 } })
    const c = await open(w, [], [...OPT(3), ...ONE], BODY)
    expect(c.status).toBe('waiting_architecture_approval')
    await w.h.engine.approvePlan(c.id, {})
    const after = await settle(w.h, c.id, 120_000)
    const rejected = timelineOf(after, 'step.rejected').map((t) => t.message)
    expect(rejected.length).toBeGreaterThanOrEqual(1)
    expect(rejected[0]).toContain('超過這個案件的上限 2 個')
    expect(rejected[0]).toContain('behaviourChange')
    expect(after.workItems).toEqual([])
    expect(after.status).not.toBe('waiting_close_approval')
  })

  it('會改變行為的 backend 工作項目有寫 behaviourChange：排程通過，照常做完', async () => {
    w = await createGitWorld()
    const c = await run(
      w,
      [],
      [
        ...OPT(1),
        {
          title: '匯出改成串流',
          doneWhen: '大檔不會爆記憶體',
          role: 'backend',
          priority: 'must',
          dependsOn: [1],
          behaviourChange: '匯出的回應從一次回傳改成分段回傳，前端要改成接串流',
        },
      ],
      BODY,
    )
    expect(c.status).toBe('waiting_close_approval')
    expect(c.workItems.map((x) => `${x.role}:${x.status}`)).toEqual([
      'optimization:done',
      'backend:done',
    ])
  })

  it('需求文件沒有可以量的目標：平台退回需求分析重交一次', async () => {
    w = await createGitWorld()
    const c = await open(w, [{ department: 'requirements', nth: 1, noTargets: true }], OPT(1), BODY)
    expect(c.status).toBe('waiting_architecture_approval')
    const retry = timelineOf(c, 'step.case-rule-retry')
    expect(retry).toHaveLength(1)
    expect(retry[0]!.message).toContain('measurableTargets')
    expect(c.requirementVersions).toHaveLength(1)
  })

  it('只做檢查的 test 工作項目（什麼檔案都沒加、工作分支沒有新提交）：審查通過就算完成，不退回去要他 commit', async () => {
    // 接手現有專案實跑：「整體涵蓋率與不改動檢查」只跑指令、不加檔案，平台當成「開發沒 commit」退了 3 次
    w = await createGitWorld()
    const world = w
    world.launcher.before = async (spec) => {
      // 第 2 個工作項目（role test）的每一關都不寫檔、不 commit
      if (spec.job.cwd.replace(/\\/g, '/').endsWith('.worktrees/wi-2') && spec.job.fake) {
        spec.job.fake.actions = []
      }
    }
    const c = await run(
      world,
      [],
      [
        ...OPT(1),
        {
          title: '整體涵蓋率與不改動檢查',
          doneWhen: '涵蓋率至少 80%、src 沒有改動',
          role: 'test',
          priority: 'must',
          dependsOn: [1],
        },
      ],
      BODY,
    )
    expect(c.status).toBe('waiting_close_approval')
    expect(c.workItems.map((x) => `${x.role}:${x.status}:${x.rejects}`)).toEqual([
      'optimization:done:0',
      'test:done:0',
    ])
    expect(timelineOf(c, 'merge.missing')).toHaveLength(0)
    const nothing = timelineOf(c, 'work-item.nothing-to-merge')
    expect(nothing).toHaveLength(1)
    expect(nothing[0]!.message).toContain('整體涵蓋率與不改動檢查')
    // 寫程式的工作項目照舊要有合併
    expect(timelineOf(c, 'work-item.merged')).toHaveLength(1)
  })
})

describe('一般案件的整體優化：沒有可以量的目標就不排', { timeout: 240_000 }, () => {
  it('3 個開發工作項目、需求與架構都沒有寫可以量的目標 → 不排整體優化（記一次原因）', async () => {
    w = await createGitWorld()
    const c = await run(
      w,
      [
        { department: 'requirements', noTargets: true },
        { department: 'planning', agent: 'architect', noTargets: true },
      ],
      THREE,
    )
    expect(c.status).toBe('waiting_close_approval')
    expect(c.workItems.some((x) => x.role === 'optimization')).toBe(false)
    expect(timelineOf(c, 'optimization.holistic-skipped').map((t) => t.message)).toEqual([
      '「必要」的工作項目都合併了；需求文件與架構文件都沒有寫可以量的目標（效能、大小、品質的數字），不排整體優化',
    ])
    expect(c.holisticPasses).toEqual(['must'])
  })

  it('同樣 3 個開發工作項目、有寫可以量的目標 → 照原本的規則排一次整體優化', async () => {
    w = await createGitWorld()
    const c = await run(w, [], THREE)
    expect(c.status).toBe('waiting_close_approval')
    const holistic = c.workItems.filter((x) => x.optimization?.trigger === 'holistic')
    expect(holistic).toHaveLength(1)
    expect(holistic[0]!.status).toBe('done')
  })
})

describe('推回 GitHub 的結果記在案件上', { timeout: 120_000 }, () => {
  it('recordPullRequest：案件多了 pullRequest、時間軸有一筆、摘要帶 PR 網址', async () => {
    w = await createGitWorld({ seed: false })
    const c = await open(w, [], ONE)
    const at = new Date().toISOString()
    await w.h.engine.recordPullRequest(
      c.id,
      {
        url: 'https://github.example.invalid/local-owner/sample/pull/1',
        repo: 'local-owner/sample',
        branch: `pao/${c.id}-case`,
        baseBranch: 'main',
        commit: 'a'.repeat(40),
        partial: true,
        excludedFiles: 0,
        includePlatformDocs: false,
        createdAt: at,
        pushedAt: at,
        pushes: 1,
      },
      'PR 開好了',
    )
    const got = w.h.engine.getCase(c.id)
    expect(got.pullRequest?.url).toContain('/pull/1')
    expect(timelineOf(got, 'pr.pushed')).toHaveLength(1)
    expect(w.h.engine.listCases('acme')[0]).toMatchObject({
      kind: 'standard',
      pullRequestUrl: 'https://github.example.invalid/local-owner/sample/pull/1',
    })
    await w.h.engine.noteExternal(c.id, 'pr.blocked', '被擋下')
    expect(timelineOf(w.h.engine.getCase(c.id), 'pr.blocked')).toHaveLength(1)
  })
})
