import { afterEach, describe, expect, it } from 'vitest'
import { join } from 'node:path'
import type { FlowCase, WorkItemWorktree } from '@pixel-ai-office/shared'
import { REPO_ROOT } from '../config.ts'
import { loadCompanyConfigDir } from '../configLoader.ts'
import { claudeJobOptionsFor } from '../departments/instructions.ts'
import type { CommitResult, MergeCheck, WorkspaceGitApi } from '../flow/workspaceGit.ts'
import { TEMPLATE_DIR, createHarness, script, settle } from './flowHarness.ts'
import type { Harness, RuleInput } from './flowHarness.ts'

/**
 * #92 優化工程師（需要時才派）：
 * - 排程排了 role=optimization 的工作項目
 * - 驗證／審查提出的優化需求 → 平台開一個工作項目（同樣的目標只開一次；hard 的照舊退件）
 * - 必要的工作項目都合併後排一次整體優化（開發工作項目少於 3 個的小案件不排）
 * - 沒附優化前後數據平台退回；數據沒改善審查不能合併；優化工作項目算在預算裡
 */

const V2_TEMPLATE_DIR = join(REPO_ROOT, 'config', 'history', 'v2-16-agents')

const DB = {
  title: '資料表與 migration',
  doneWhen: 'migration 可以跑',
  role: 'db',
  priority: 'must' as const,
}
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
/** 兩個開發工作項目（小案件：不排整體優化） */
const SMALL = [DB, API]
/** 三個必要的開發工作項目（排整體優化） */
const THREE = [DB, API, WEB]

const REQ = {
  target: '清單 API 200 ms 內回應',
  evidence: '種子資料 1000 筆，量到 840 ms（curl 20 次中位數）',
  scope: 'performance' as const,
}

class FakeGit implements WorkspaceGitApi {
  readonly calls: string[] = []
  async ensureWorktree(_companyId: string, workItemId: string) {
    this.calls.push(`ensure ${workItemId}`)
    const worktree: WorkItemWorktree = {
      path: `.worktrees/${workItemId}`,
      branch: `work/${workItemId}`,
      base: 'base0000',
      status: 'active',
      error: null,
    }
    return { ok: true as const, worktree }
  }
  async removeWorktree(_companyId: string, wt: WorkItemWorktree): Promise<string | null> {
    this.calls.push(`remove ${wt.branch}`)
    return null
  }
  async checkMerged(_companyId: string, wt: WorkItemWorktree): Promise<MergeCheck> {
    this.calls.push(`merged ${wt.branch}`)
    return { merged: true, kind: 'merged', commit: `tip-${wt.branch}`, reason: '已在 main 上' }
  }
  async commitOutputs(): Promise<CommitResult> {
    return { committed: false, commit: null, error: null }
  }
  pathOf(rel: string | null): string {
    return rel ? `/workspace/${rel}` : '/workspace'
  }
}

let h: Harness | null = null
afterEach(async () => {
  await h?.close()
  h = null
})

async function setup(
  opts: { git?: WorkspaceGitApi; maxOptimizationItems?: number; template?: string } = {},
) {
  const harness = await createHarness(
    opts.maxOptimizationItems !== undefined
      ? { maxOptimizationItems: opts.maxOptimizationItems }
      : {},
    undefined,
    opts.git ? { git: opts.git } : {},
  )
  await harness.companies.add('acme', { template: opts.template ?? TEMPLATE_DIR })
  h = harness
  return harness
}

/** 開案 → 核准架構文件 → 一路做到等結案 */
async function run(
  x: Harness,
  rules: RuleInput[],
  items: Array<Record<string, unknown>>,
): Promise<FlowCase> {
  let c = await x.engine.createCase('acme', {
    title: '記帳網頁',
    idea: '做一個記帳網頁',
    fake: script(rules, { options: 0, workItems: items as never }),
  })
  c = await settle(x, c.id)
  expect(c.status).toBe('waiting_architecture_approval')
  await x.engine.approvePlan(c.id, {})
  c = await settle(x, c.id, 20_000)
  expect(c.status).toBe('waiting_close_approval')
  return c
}

function agentsOf(c: FlowCase, workItemId: string): string[] {
  return c.steps
    .filter((s) => s.workItemId === workItemId && s.kind === 'main' && s.runIds.length > 0)
    .map((s) => `${s.nodeId}:${s.agentId}`)
}

const optItems = (c: FlowCase) => c.workItems.filter((w) => w.role === 'optimization')
const types = (c: FlowCase, type: string) => c.timeline.filter((t) => t.type === type)

describe('#92 排程排的優化工作項目', { timeout: 60_000 }, () => {
  it('role=optimization 通過排程檢查，派給優化工程師、測試工程師驗證、審查合併；小案件不排整體優化', async () => {
    const x = await setup()
    const c = await run(
      x,
      [],
      [
        ...SMALL,
        {
          title: '清單 API 效能',
          doneWhen: '清單 API 200 ms 內',
          role: 'optimization',
          dependsOn: [2],
          priority: 'important',
          optimization: { target: '清單 API 200 ms 內', scope: 'performance' },
        },
      ],
    )
    const opt = c.workItems.find((w) => w.id === 'wi-3')!
    expect(opt).toMatchObject({
      role: 'optimization',
      status: 'done',
      source: 'optimization',
      dependsOn: ['wi-2'],
    })
    expect(opt.optimization).toMatchObject({
      trigger: 'schedule',
      target: '清單 API 200 ms 內',
      scope: ['performance'],
      improved: true,
    })
    expect(opt.optimization!.metrics.length).toBeGreaterThan(0)
    expect(agentsOf(c, 'wi-3')).toEqual([
      'dev:optimizer',
      'verify:test-engineer',
      'review:review-1',
    ])
    // 排程排的優化在依賴的工作項目合併後才開工
    const merged2 = c.timeline.findIndex(
      (t) => t.type === 'work-item.done' && t.message.includes('清單 API」'),
    )
    const dispatched3 = c.timeline.findIndex(
      (t) => t.type === 'step.dispatched' && t.message.includes('wi-3'),
    )
    expect(dispatched3).toBeGreaterThan(merged2)
    // 開發工作項目只有 2 個：不排整體優化（記一次）
    expect(types(c, 'optimization.holistic-skipped')).toHaveLength(1)
    expect(c.holisticPasses).toEqual(['must'])
    expect(optItems(c)).toHaveLength(1)
  })
})

describe('#92 驗證／審查提出的優化需求', { timeout: 60_000 }, () => {
  it('驗證提出 → 開一個優化工作項目（原本的照常合併）；審查又提同樣的目標 → 不重複開', async () => {
    const git = new FakeGit()
    const x = await setup({ git })
    const c = await run(
      x,
      [
        { department: 'verification', workItem: 2, nth: 1, optimizationRequests: [REQ] },
        {
          department: 'review',
          workItem: 2,
          nth: 1,
          // 同樣的目標（標點、大小寫不同）
          optimizationRequests: [
            { ...REQ, target: '清單 API：200ms 內回應！', evidence: '迴圈裡查資料庫' },
          ],
        },
      ],
      SMALL,
    )
    // 原本的工作項目照常驗證、審查、合併（不被優化擋住）
    expect(c.workItems.find((w) => w.id === 'wi-2')).toMatchObject({ status: 'done', rejects: 0 })
    const opts = optItems(c)
    expect(opts).toHaveLength(1)
    const opt = opts[0]!
    expect(opt).toMatchObject({ status: 'done', dependsOn: ['wi-2'], source: 'optimization' })
    expect(opt.optimization).toMatchObject({
      trigger: 'verification',
      target: REQ.target,
      evidence: REQ.evidence,
      sourceWorkItemId: 'wi-2',
      requestedBy: 'test-engineer',
      improved: true,
    })
    expect(types(c, 'optimization.created')).toHaveLength(1)
    expect(types(c, 'optimization.duplicate')).toHaveLength(1)
    // 優化工程師自己的 worktree（等 wi-2 合併後才建，從那時的 main 開）、照常驗證與審查合併
    expect(agentsOf(c, opt.id)).toEqual([
      'dev:optimizer',
      'verify:test-engineer',
      'review:review-1',
    ])
    expect(git.calls.indexOf(`ensure ${opt.id}`)).toBeGreaterThan(
      git.calls.indexOf('merged work/wi-2'),
    )
    expect(git.calls).toContain(`merged work/${opt.id}`)
    // 工作單寫了目標、證據與規則
    const wo = c.handoffs.find((hh) => hh.kind === 'work-order' && hh.workItemId === opt.id)!
    expect(wo.from.kind).toBe('platform')
    const goal = wo.sections.find((s) => s.title === '優化目標')!.body
    expect(goal).toContain(REQ.target)
    expect(goal).toContain(REQ.evidence)
    expect(goal).toContain('details.metrics')
  })

  it('硬性目標（hard=true）沒達到：照舊驗證不過、退回原本做的人，不另外開優化', async () => {
    const x = await setup()
    const c = await run(
      x,
      [
        {
          department: 'verification',
          workItem: 2,
          nth: 1,
          decision: 'reject',
          rejectReason: '清單 API 要 200 ms 內（完成條件），量到 840 ms',
          optimizationRequests: [{ ...REQ, hard: true }],
        },
      ],
      SMALL,
    )
    expect(optItems(c)).toHaveLength(0)
    expect(types(c, 'optimization.hard')).toHaveLength(1)
    const wi2 = c.workItems.find((w) => w.id === 'wi-2')!
    expect(wi2).toMatchObject({ status: 'done', rejects: 1 })
    expect(agentsOf(c, 'wi-2')).toEqual([
      'dev:backend-engineer',
      'verify:test-engineer',
      'dev:backend-engineer',
      'verify:test-engineer',
      'review:review-1',
    ])
  })

  it('跟畫面有關的優化在有畫面的案件由畫面驗證員驗證；其他的由測試工程師驗證', async () => {
    const x = await setup({ maxOptimizationItems: 5 })
    const c = await run(
      x,
      [
        { department: 'requirements', nth: 1, needsUi: true },
        {
          department: 'verification',
          workItem: 2,
          nth: 1,
          optimizationRequests: [
            {
              target: '首頁打包大小 300 KB 以下',
              evidence: '量到 820 KB',
              scope: 'dependencies',
              ui: true,
            },
            {
              target: '拿掉重複的金額格式化',
              evidence: 'src/a.ts 與 src/b.ts 一樣',
              scope: 'refactor',
            },
          ],
        },
      ],
      [DB, { ...WEB, dependsOn: [1] }],
    )
    const [ui, other] = optItems(c)
    expect(ui!.optimization).toMatchObject({ ui: true, scope: ['dependencies'] })
    expect(agentsOf(c, ui!.id)).toEqual(['dev:optimizer', 'verify:ui-verifier', 'review:review-1'])
    expect(agentsOf(c, other!.id)).toEqual([
      'dev:optimizer',
      'verify:test-engineer',
      'review:review-1',
    ])
  })

  it('預算：一個案件最多 maxOptimizationItems 個優化工作項目，超過的只記在時間軸', async () => {
    const x = await setup({ maxOptimizationItems: 1 })
    const c = await run(
      x,
      [
        {
          department: 'verification',
          workItem: 1,
          nth: 1,
          optimizationRequests: [
            REQ,
            { target: '拿掉沒用到的 lodash', evidence: 'grep 不到 import', scope: 'dependencies' },
          ],
        },
      ],
      SMALL,
    )
    expect(optItems(c)).toHaveLength(1)
    expect(types(c, 'optimization.budget-exhausted')).toHaveLength(1)
    expect(types(c, 'optimization.budget-exhausted')[0]!.message).toContain('拿掉沒用到的 lodash')
  })

  it('16 個 agent 的舊公司（沒有優化工程師）：優化需求只記在時間軸，案件照常結案', async () => {
    const x = await setup({ template: V2_TEMPLATE_DIR })
    const c = await run(
      x,
      [{ department: 'verification', workItem: 2, nth: 1, optimizationRequests: [REQ] }],
      THREE,
    )
    expect(optItems(c)).toHaveLength(0)
    expect(types(c, 'optimization.unavailable')).toHaveLength(1)
    expect(types(c, 'optimization.created')).toHaveLength(0)
    expect(c.workItems.every((w) => w.status === 'done')).toBe(true)
  })
})

describe('#92 整體優化（必要的工作項目都合併後）', { timeout: 60_000 }, () => {
  it('三個必要的開發工作項目都合併 → 排一次整體優化（只一次），做完才彙整回報', async () => {
    const x = await setup()
    const c = await run(
      x,
      [],
      [
        ...THREE,
        {
          title: '匯出 CSV',
          doneWhen: '可以匯出',
          role: 'backend',
          dependsOn: [1],
          priority: 'nice',
        },
      ],
    )
    const opts = optItems(c)
    expect(opts).toHaveLength(1)
    const hol = opts[0]!
    expect(hol.optimization).toMatchObject({
      trigger: 'holistic',
      group: 'must',
      scope: ['performance', 'refactor', 'dependencies'],
      improved: true,
    })
    expect(hol.status).toBe('done')
    expect(c.holisticPasses).toEqual(['must'])
    // 在最後一個必要的工作項目合併之後才開；彙整回報在整體優化做完之後
    const lastMust = Math.max(
      ...['wi-1', 'wi-2', 'wi-3'].map((id) =>
        c.timeline.findIndex(
          (t) =>
            t.type === 'work-item.done' &&
            t.message.includes(`「${c.workItems.find((w) => w.id === id)!.title}」`),
        ),
      ),
    )
    const created = c.timeline.findIndex((t) => t.type === 'optimization.created')
    expect(created).toBeGreaterThan(lastMust)
    const joined = c.timeline.findIndex((t) => t.type === 'work-items.joined')
    const holDone = c.timeline.findIndex(
      (t) => t.type === 'work-item.done' && t.message.includes(hol.title),
    )
    expect(joined).toBeGreaterThan(holDone)
    expect(agentsOf(c, hol.id)).toEqual([
      'dev:optimizer',
      'verify:test-engineer',
      'review:review-1',
    ])
  })

  it('小案件（開發工作項目少於 3 個）：不排整體優化，記一次略過', async () => {
    const x = await setup()
    const c = await run(x, [], SMALL)
    expect(optItems(c)).toHaveLength(0)
    expect(types(c, 'optimization.holistic-skipped')).toHaveLength(1)
    expect(types(c, 'optimization.holistic-skipped')[0]!.message).toContain('2 個')
  })

  it('整體優化也算在預算裡：預算 0 就不排', async () => {
    const x = await setup({ maxOptimizationItems: 0 })
    const c = await run(x, [], THREE)
    expect(optItems(c)).toHaveLength(0)
    expect(types(c, 'optimization.budget-exhausted')).toHaveLength(1)
  })
})

describe('#92 優化前後數據', { timeout: 60_000 }, () => {
  it('沒附數據：平台退回優化工程師（算一次退件），補上數據後才交驗證', async () => {
    const x = await setup()
    const c = await run(
      x,
      [
        { department: 'verification', workItem: 2, nth: 1, optimizationRequests: [REQ] },
        { department: 'development', agent: 'optimizer', nth: 1, metrics: 'missing' },
      ],
      SMALL,
    )
    const opt = optItems(c)[0]!
    expect(opt).toMatchObject({ status: 'done', rejects: 1 })
    expect(agentsOf(c, opt.id)).toEqual([
      'dev:optimizer',
      'dev:optimizer',
      'verify:test-engineer',
      'review:review-1',
    ])
    const miss = types(c, 'optimization.metrics-missing')
    expect(miss).toHaveLength(1)
    expect(miss[0]!.message).toContain('沒有附優化前後的數據')
    const back = c.handoffs.find(
      (hh) => hh.kind === 'reject' && hh.from.kind === 'platform' && hh.workItemId === opt.id,
    )!
    expect(back.rejectReason).toContain('details.metrics')
    expect(opt.optimization!.metrics.length).toBeGreaterThan(0)
  })

  it('數據沒有改善：審查交 pass 也不合併，平台退回優化工程師；改善後才合併', async () => {
    const git = new FakeGit()
    const x = await setup({ git })
    const c = await run(
      x,
      [
        { department: 'verification', workItem: 2, nth: 1, optimizationRequests: [REQ] },
        { department: 'development', agent: 'optimizer', nth: 1, metrics: 'not-improved' },
      ],
      SMALL,
    )
    const opt = optItems(c)[0]!
    expect(opt).toMatchObject({ status: 'done', rejects: 1 })
    expect(agentsOf(c, opt.id)).toEqual([
      'dev:optimizer',
      'verify:test-engineer',
      'review:review-1',
      'dev:optimizer',
      'verify:test-engineer',
      'review:review-1',
    ])
    const ni = types(c, 'optimization.not-improved')
    expect(ni).toHaveLength(1)
    expect(ni[0]!.message).toContain('不能合併')
    // 第一次審查沒有被當成合併（平台沒有去確認合併），只有改善後那次
    expect(git.calls.filter((x2) => x2 === `merged work/${opt.id}`)).toHaveLength(1)
    // 數據的紀錄：第一次沒改善、最後有改善
    const metricsNotes = types(c, 'optimization.metrics').map((t) => t.message)
    expect(metricsNotes[0]).toContain('沒有改善')
    expect(metricsNotes.at(-1)).toContain('有改善')
    expect(opt.optimization!.improved).toBe(true)
    // 審查的工作說明裡有平台算的結果與「沒有改善不要合併」
    const reviewRuns = c.steps
      .filter((s) => s.workItemId === opt.id && s.nodeId === 'review')
      .map((s) => s.runIds[0])
    const prompts = x.launcher.launched
      .filter((l) => reviewRuns.includes(l.job.runId))
      .map((l) => l.job.prompt)
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toContain('**沒有改善**')
    expect(prompts[0]).toContain('就不要合併')
    expect(prompts[1]).toContain('**有改善**')
    // 優化工程師的工作說明有自己的規則與目標
    const devRun = c.steps.find((s) => s.workItemId === opt.id && s.nodeId === 'dev')!.runIds[0]
    const devPrompt = x.launcher.launched.find((l) => l.job.runId === devRun)!.job.prompt
    expect(devPrompt).toContain('## 優化工作項目（#92）')
    expect(devPrompt).toContain(REQ.target)
  })
})

describe('#92 優化工程師的設定與工作說明', () => {
  it('開發部門的優化工程師：工具權限 optimization（不能合併、推送、切分支）、交付格式 optimization-report、自己的工作說明', async () => {
    const cfg = await loadCompanyConfigDir(TEMPLATE_DIR)
    const o = await claudeJobOptionsFor(TEMPLATE_DIR, cfg.departments, 'development', 'optimizer')
    expect(o).not.toBeNull()
    expect(o!.expectedFormatId).toBe('optimization-report')
    const profile = o!.toolProfile!
    expect(profile.id).toBe('optimization')
    expect(profile.allowedTools).toContain('Bash')
    for (const deny of ['git merge', 'git push', 'git switch', 'git worktree'])
      expect(profile.bash.deny).toContain(deny)
    expect(o!.appendSystemPrompt).toContain('你的工作：優化工程師')
    expect(o!.appendSystemPrompt).toContain('details.metrics')
    expect(o!.promptFile).toBe('prompts/development.md + prompts/optimizer.md')
    // 排程規劃師看得到 optimization 角色
    const s = await claudeJobOptionsFor(TEMPLATE_DIR, cfg.departments, 'planning', 'scheduler')
    expect(s!.appendSystemPrompt).toContain('`optimization`：開發／優化工程師（optimizer）')
    // 測試工程師驗證優化工作項目
    const te = cfg.departments.departments
      .flatMap((d) => d.agents)
      .find((a) => a.id === 'test-engineer')!
    expect(te.verifiesRoles).toContain('optimization')
  })
})
