import { afterEach, describe, expect, it } from 'vitest'
import type { FlowCase, WorkItemWorktree } from '@pixel-ai-office/shared'
import type { LaunchSpec, RunnerHandle } from '../agents/runnerLauncher.ts'
import type { CommitResult, MergeCheck, WorkspaceGitApi } from '../flow/workspaceGit.ts'
import type { FakeHandle } from './fakeAgents.ts'
import {
  ScriptedLauncher,
  createHarness,
  nodePath,
  play,
  script,
  settle,
  until,
} from './flowHarness.ts'
import type { Harness, RuleInput } from './flowHarness.ts'

/**
 * 整合試跑（#70）第二次：修正第一次真的 Claude 試跑「還不夠」的三件事＋格式不對自動重做一次
 * 1. 多個 agent 共用一個工作樹 → 每個開發工作項目一個 git worktree（開發、驗證在裡面；審查在主線工作樹）
 * 2. docs/、verification/ 沒有進版控 → 交付後平台 commit
 * 3. 審查 merged=false 也能通過 → 平台確認工作分支在 main 上，沒有就退回審查（算一次退件）
 * 這裡用假的 git（記錄呼叫、可以決定「有沒有合併」）；真的 git 行為在 workspaceGit.test.ts
 */

class FakeGit implements WorkspaceGitApi {
  readonly calls: string[] = []
  readonly commits: Array<{ companyId: string; workdir: string | null; message: string }> = []
  /** 工作分支 → 審查要交幾次才算真的合併（預設第一次就合併了） */
  mergeAfter = new Map<string, number>()
  private mergeChecks = new Map<string, number>()
  ensureFails: string | null = null
  /** 這些分支第一次檢查時「沒有新提交」 */
  noCommitsOnce = new Set<string>()

  async ensureWorktree(companyId: string, workItemId: string) {
    this.calls.push(`ensure ${workItemId}`)
    if (this.ensureFails) return { ok: false as const, error: this.ensureFails }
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
    this.calls.push(`remove ${wt.path}`)
    return null
  }

  async checkMerged(_companyId: string, wt: WorkItemWorktree): Promise<MergeCheck> {
    const n = (this.mergeChecks.get(wt.branch) ?? 0) + 1
    this.mergeChecks.set(wt.branch, n)
    this.calls.push(`check ${wt.branch}`)
    if (this.noCommitsOnce.delete(wt.branch)) {
      return {
        merged: false,
        kind: 'no-commits',
        commit: 'base0000',
        reason: `工作分支 ${wt.branch} 沒有任何新的提交`,
      }
    }
    const need = this.mergeAfter.get(wt.branch) ?? 1
    return n >= need
      ? {
          merged: true,
          kind: 'merged',
          commit: `tip-${wt.branch}`,
          reason: `${wt.branch} 已在 main 上`,
        }
      : {
          merged: false,
          kind: 'not-merged',
          commit: `tip-${wt.branch}`,
          reason: `工作分支 ${wt.branch} 還沒合併進 main`,
        }
  }

  async commitOutputs(
    companyId: string,
    workdir: string | null,
    message: string,
  ): Promise<CommitResult> {
    this.commits.push({ companyId, workdir, message })
    return { committed: true, commit: `c${this.commits.length}`, error: null }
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

async function setup(git: FakeGit, launcher?: ScriptedLauncher): Promise<Harness> {
  const harness = await createHarness({}, undefined, { git })
  if (launcher) await harness.restart(launcher)
  await harness.companies.add('acme')
  return harness
}

/** 開案 → 規劃確認 → 等結案（劇本裡沒有需求提問） */
async function toClose(x: Harness, rules: RuleInput[] = []): Promise<FlowCase> {
  const c = await x.engine.createCase('acme', {
    title: '公里轉英里',
    idea: '做一個命令列小工具：輸入公里數，輸出英里',
    fake: script(rules),
  })
  await settle(x, c.id)
  await x.engine.approvePlan(c.id, {})
  return settle(x, c.id)
}

function launchesOf(x: Harness, departmentId: string): LaunchSpec[] {
  return x.launcher.launched.filter((s) => {
    const run = x.manager.peekRun(s.job.runId)
    return run?.departmentId === departmentId
  })
}

describe('每個開發工作項目自己的 git worktree', () => {
  it('開發與驗證在工作項目的 worktree 跑、審查與文件在主線工作樹；worktree 每項只建一次，合併後移除', async () => {
    const git = new FakeGit()
    h = await setup(git)
    const c = await toClose(h)
    expect(c.status).toBe('waiting_close_approval')
    expect(git.calls.filter((x) => x.startsWith('ensure')).sort()).toEqual([
      'ensure wi-1',
      'ensure wi-2',
    ])
    for (const dept of ['development', 'verification']) {
      const cwds = launchesOf(h, dept).map((s) => s.job.cwd)
      expect(cwds.length).toBe(2)
      expect(cwds.sort()).toEqual(['/workspace/.worktrees/wi-1', '/workspace/.worktrees/wi-2'])
    }
    for (const dept of ['review', 'documentation', 'pm']) {
      const cwds = new Set(launchesOf(h, dept).map((s) => s.job.cwd))
      expect([...cwds]).toEqual(['/workspace'])
    }
    // 提示：開發看到自己的 worktree 與分支；審查看到要合併的分支、主線工作樹一直在 main
    const devRun = h.manager.peekRun(launchesOf(h, 'development')[0]!.job.runId)!
    expect(devRun.prompt).toContain('## 工作目錄（這個工作項目自己的 git worktree）')
    expect(devRun.prompt).toMatch(/分支 `work\/wi-\d`/)
    expect(devRun.workdir).toMatch(/^\.worktrees\/wi-\d$/)
    const reviewRun = h.manager.peekRun(launchesOf(h, 'review')[0]!.job.runId)!
    expect(reviewRun.prompt).toContain('## 要合併的工作分支')
    expect(reviewRun.prompt).toMatch(/git merge --no-ff work\/wi-\d/)
    expect(reviewRun.workdir).toBeNull()
    // 合併確認過才算做完；做完移除 worktree（分支保留）
    for (const w of c.workItems) {
      expect(w.status).toBe('done')
      expect(w.mergedCommit).toBe(`tip-work/${w.id}`)
    }
    await settle(h, c.id)
    const after = h.engine.getCase(c.id)
    expect(after.workItems.map((w) => w.worktree?.status)).toEqual(['removed', 'removed'])
    expect(git.calls).toEqual(
      expect.arrayContaining(['remove .worktrees/wi-1', 'remove .worktrees/wi-2']),
    )
    expect(after.timeline.map((t) => t.type)).toEqual(
      expect.arrayContaining(['worktree.created', 'work-item.merged', 'worktree.removed']),
    )
  })

  it('驗證退件 → 開發重做：還是同一個 worktree，不重建', async () => {
    const git = new FakeGit()
    h = await setup(git)
    const c = await toClose(h, [
      {
        department: 'verification',
        workItem: 1,
        nth: 1,
        decision: 'reject',
        rejectReason: '小數沒四捨五入',
      },
    ])
    expect(nodePath(c, 'wi-1')).toEqual(['dev', 'verify', 'dev', 'verify', 'review'])
    expect(git.calls.filter((x) => x === 'ensure wi-1')).toHaveLength(1)
    expect(new Set(launchesOf(h, 'development').map((s) => s.job.cwd)).size).toBe(2)
  })

  it('建 worktree 失敗：不派出，專案經理問使用者要不要重做', async () => {
    const git = new FakeGit()
    git.ensureFails = '工作區沒有 main 分支'
    h = await setup(git)
    const c = await toClose(h)
    const q = c.questions.filter((x) => x.status === 'open' && x.kind === 'failure')
    expect(q.length).toBeGreaterThan(0)
    expect(q[0]!.text).toContain('git worktree 失敗：工作區沒有 main 分支')
    expect(launchesOf(h, 'development')).toEqual([])
  })
})

describe('docs／verification 由平台 commit', () => {
  it('文件部門（主線 → main）與驗證（worktree → 工作分支）交出後都 commit；審查沒有寫檔就不 commit；訊息寫明案件與步驟', async () => {
    const git = new FakeGit()
    h = await setup(git)
    const c = await toClose(h)
    const docs = git.commits.filter((x) => x.message.includes('「文件」'))
    expect(docs.length).toBeGreaterThan(0)
    expect(new Set(docs.map((x) => x.workdir))).toEqual(new Set([null]))
    const ver = git.commits.filter((x) => x.message.includes('「驗證」'))
    expect(ver.map((x) => x.workdir).sort()).toEqual(['.worktrees/wi-1', '.worktrees/wi-2'])
    expect(ver[0]!.message).toMatch(
      /^文件：「驗證」交出的文件與驗證結果（通過）進版控（案件 .+「公里轉英里」，步驟 .+，工作項目 wi-\d）$/,
    )
    expect(git.commits.some((x) => x.message.includes('「審查」'))).toBe(false)
    // 需求、規劃寫 docs/requirements、docs/plans：也 commit 進 main
    expect(git.commits.some((x) => x.message.includes('「需求」') && x.workdir === null)).toBe(true)
    expect(c.timeline.some((t) => t.type === 'outputs.committed')).toBe(true)
  })
})

describe('審查通過一定要真的合併進 main', () => {
  it('審查交 pass 但工作分支不在 main 上：平台退回審查重做（算一次退件），合併後才往下', async () => {
    const git = new FakeGit()
    git.mergeAfter.set('work/wi-1', 2)
    h = await setup(git)
    const c = await toClose(h)
    expect(c.status).toBe('waiting_close_approval')
    expect(nodePath(c, 'wi-1')).toEqual(['dev', 'verify', 'review', 'review'])
    expect(nodePath(c, 'wi-2')).toEqual(['dev', 'verify', 'review'])
    const back = c.handoffs.find(
      (x) => x.kind === 'reject' && x.from.kind === 'platform' && x.workItemId === 'wi-1',
    )
    expect(back?.rejectReason).toContain('還沒合併進 main')
    expect(back?.rejectReason).toContain('git merge --no-ff work/wi-1')
    expect(c.workItems.find((w) => w.id === 'wi-1')?.rejects).toBe(1)
    expect(c.timeline.map((t) => t.type)).toContain('merge.missing')
    // 重做的審查還拿得到原本的驗證交接單
    const redo = c.steps.filter((s) => s.workItemId === 'wi-1' && s.nodeId === 'review').at(-1)!
    const inputs = redo.inputHandoffIds.map((id) => c.handoffs.find((x) => x.id === id)?.kind)
    expect(inputs).toEqual(expect.arrayContaining(['handoff', 'reject']))
  })

  it('工作分支根本沒有新提交（開發沒 commit）：退回開發，從驗證重走', async () => {
    const git = new FakeGit()
    git.noCommitsOnce.add('work/wi-1')
    h = await setup(git)
    const c = await toClose(h)
    expect(c.status).toBe('waiting_close_approval')
    expect(nodePath(c, 'wi-1')).toEqual(['dev', 'verify', 'review', 'dev', 'verify', 'review'])
    const back = c.handoffs.find(
      (x) => x.kind === 'reject' && x.from.kind === 'platform' && x.workItemId === 'wi-1',
    )
    expect(back?.to.departmentId).toBe('development')
    expect(back?.rejectReason).toContain('沒有任何新的提交')
    expect(back?.rejectReason).toContain('commit 到 work/wi-1')
  })

  it('一直沒合併：第 3 次退件就停下來找使用者（照退件上限的規則）', async () => {
    const git = new FakeGit()
    git.mergeAfter.set('work/wi-1', 99)
    h = await setup(git)
    const c = await toClose(h)
    expect(nodePath(c, 'wi-1')).toEqual(['dev', 'verify', 'review', 'review', 'review', 'review'])
    const q = c.questions.find((x) => x.status === 'open' && x.kind === 'escalation-reject')
    expect(q?.text).toContain('已經被退件 3 次')
    expect(c.status).toBe('active')
  })
})

/** 某個部門的第一次工作「交付格式不對」（像真的 runner：沒有 deliverable、summary 是「沒有有效的交付」） */
class BadFormatLauncher extends ScriptedLauncher {
  bad: (spec: LaunchSpec) => boolean = () => false
  override launch(spec: LaunchSpec): RunnerHandle {
    if (!this.bad(spec)) return super.launch(spec)
    const saveHold = this.hold
    this.hold = () => true
    const handle = super.launch(spec) as FakeHandle
    this.hold = saveHold
    setImmediate(() => {
      handle.emit({
        type: 'error',
        message: '沒有有效的交付：交付格式不對：details.criteria.0.source：無效的選項',
        fatal: false,
      })
      handle.emit({
        type: 'session.finished',
        outcome: 'ok',
        summary: '沒有有效的交付：交付格式不對：details.criteria.0.source：無效的選項',
        durationMs: 3,
      })
      handle.exit(0)
    })
    return handle
  }
}

describe('交付格式不對：平台自動帶著錯誤原因重做一次', () => {
  it('第一次格式不對 → 自動重做（不問使用者）；重做的提示裡有錯誤原因', async () => {
    const launcher = new BadFormatLauncher()
    let n = 0
    launcher.bad = (spec) =>
      spec.job.prompt.includes('的「驗證」部門') &&
      spec.job.prompt.includes('工作項目：登入功能') &&
      n++ === 0
    h = await setup(new FakeGit(), launcher)
    const c = await toClose(h)
    expect(c.status).toBe('waiting_close_approval')
    expect(c.questions.filter((q) => q.kind === 'failure')).toEqual([])
    const retried = c.steps.find((s) => s.formatRetries === 1)
    expect(retried?.departmentId).toBe('verification')
    expect(retried?.runIds).toHaveLength(2)
    const second = h.manager.peekRun(retried!.runIds[1]!)!
    expect(second.prompt).toContain('details.criteria.0.source：無效的選項')
    expect(c.timeline.map((t) => t.type)).toContain('step.format-retry')
  })

  it('同一步重做後還是不對：才問使用者', async () => {
    const launcher = new BadFormatLauncher()
    let n = 0
    launcher.bad = (spec) =>
      spec.job.prompt.includes('的「驗證」部門') &&
      spec.job.prompt.includes('工作項目：登入功能') &&
      n++ < 2
    h = await setup(new FakeGit(), launcher)
    const c = await toClose(h)
    const q = c.questions.filter((x) => x.status === 'open' && x.kind === 'failure')
    expect(q).toHaveLength(1)
    expect(q[0]!.text).toContain('沒有有效的交付')
  })
})

/** 審查的工作先卡住（像審查正在主線工作樹 git merge），release() 才讓它們跑完 */
class HeldReviewLauncher extends ScriptedLauncher {
  readonly held: Array<{ handle: FakeHandle; spec: LaunchSpec }> = []
  constructor() {
    super()
    this.hold = (spec) => spec.job.prompt.includes('的「審查」部門')
  }
  override launch(spec: LaunchSpec): RunnerHandle {
    const handle = super.launch(spec) as FakeHandle
    if (this.hold(spec)) this.held.push({ handle, spec })
    return handle
  }
  release(): void {
    this.hold = () => false
    for (const x of this.held.splice(0)) play(x.handle, x.spec)
  }
}

describe('審查在主線工作樹合併時，平台不在主線 commit（#70 第三次試跑）', () => {
  it('審查跑的時候文件部門交出：先不 commit（時間軸記延後）；審查結束後才補一個 commit 進 main', async () => {
    const launcher = new HeldReviewLauncher()
    const git = new FakeGit()
    const during: Array<string | null> = []
    const orig = git.commitOutputs.bind(git)
    git.commitOutputs = (companyId, workdir, message) => {
      if (launcher.held.length > 0) during.push(workdir)
      return orig(companyId, workdir, message)
    }
    h = await setup(git, launcher)
    const x = h
    const c0 = await x.engine.createCase('acme', {
      title: '公里轉英里',
      idea: '做一個命令列小工具：輸入公里數，輸出英里',
      fake: script([]),
    })
    await settle(x, c0.id)
    await x.engine.approvePlan(c0.id, {})
    // 等到：審查卡住（審查部門只有一位，另一個工作項目的審查在排隊）、其他步驟都跑完（文件副本在審查卡住時交出）
    await until(
      x,
      () => {
        const c = x.engine.getCase(c0.id)
        const busy = c.steps.filter((s) => s.status === 'pending' || s.status === 'dispatched')
        return launcher.held.length === 1 && busy.every((s) => s.departmentId === 'review')
      },
      '審查卡住、其他步驟安定',
      3000,
    )
    let c = x.engine.getCase(c0.id)
    const deferred = c.timeline.filter((t) => t.type === 'outputs.commit-deferred')
    expect(deferred.length).toBeGreaterThan(0)
    expect(deferred[0]!.message).toContain('審查正在主線工作樹合併')
    // 審查卡住的期間：主線工作樹（workdir null）一次都沒有 commit；worktree 裡的驗證照常
    expect(during.filter((w) => w === null)).toEqual([])
    const before = git.commits.length
    launcher.release()
    c = await settle(x, c0.id)
    expect(c.status).toBe('waiting_close_approval')
    const after = git.commits.slice(before).filter((m) => m.workdir === null)
    expect(after.length).toBeGreaterThan(0)
    expect(
      c.timeline.some(
        (t) => t.type === 'outputs.committed' && t.message.includes('平台把延後的「文件」'),
      ),
    ).toBe(true)
  })

  it('一般流程裡被延後的主線 commit，最後都會補上（延後幾次就有補 commit 的紀錄）', async () => {
    const git = new FakeGit()
    h = await setup(git)
    const c = await toClose(h)
    const deferred = c.timeline.filter((t) => t.type === 'outputs.commit-deferred').length
    const flushed = c.timeline.filter(
      (t) => t.type === 'outputs.committed' && t.message.includes('平台把延後的'),
    ).length
    expect(deferred === 0 ? flushed === 0 : flushed >= 1).toBe(true)
    // 最後一次延後之後一定有補 commit（沒有留著沒 commit 的延後）
    const types = c.timeline.map((t) =>
      t.type === 'outputs.committed' && t.message.includes('平台把延後的') ? 'flushed' : t.type,
    )
    const lastDeferred = types.lastIndexOf('outputs.commit-deferred')
    if (lastDeferred >= 0)
      expect(types.indexOf('flushed', lastDeferred)).toBeGreaterThan(lastDeferred)
    expect(git.commits.some((m) => m.workdir === null)).toBe(true)
  })
})
