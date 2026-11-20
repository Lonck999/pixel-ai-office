import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FakeAction, FlowCase } from '@pixel-ai-office/shared'
import type { LaunchSpec, RunnerHandle } from '../agents/runnerLauncher.ts'
import { WorkspaceGit, hostGitRunner, isProtectedPath } from '../flow/workspaceGit.ts'
import {
  changedDirtyPaths,
  describeFindings,
  findViolations,
  globMatch,
  hasViolation,
} from '../flow/worktreeGuard.ts'
import type { FakeHandle } from './fakeAgents.ts'
import {
  ScriptedLauncher,
  TEMPLATE_DIR,
  createHarness,
  play,
  script,
  settle,
} from './flowHarness.ts'
import type { Harness, RuleInput } from './flowHarness.ts'

/**
 * 看板 #95（平台這一側）：工程師只能改自己工作項目的 worktree。
 * 用主機上真的 git、真的公司工作區跑流程引擎；假 agent 照劇本真的寫檔、commit、合併（fakeGitActions），
 * 其中一次「偷寫主線工作樹」→ 平台還原主線、退回那次交付（算一次退件）、時間軸記一筆。
 */

const ID = ['-c', 'user.name=測試', '-c', 'user.email=t@example.invalid']
const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

function gitAsync(cwd: string, args: string[]): Promise<void> {
  return new Promise((done, fail) => {
    execFile('git', [...ID, ...args], { cwd, windowsHide: true }, (err, _o, stderr) =>
      err ? fail(new Error(String(stderr || err.message))) : done(),
    )
  })
}

/** 像真的 fake runner 一樣做劇本裡的動作（寫檔、commit、合併），做完才交出交付 */
class GitLauncher extends ScriptedLauncher {
  ws = ''
  readonly performed: Array<{ cwd: string; action: FakeAction }> = []
  /** 交出交付前另外做的事（測試用：例如直接在主線 commit） */
  extra: (spec: LaunchSpec, hostCwd: string) => Promise<void> = async () => {}

  override launch(spec: LaunchSpec): RunnerHandle {
    const saved = this.hold
    this.hold = () => true
    const h = super.launch(spec) as FakeHandle
    this.hold = saved
    void this.act(spec).then(
      () => setImmediate(() => play(h, spec)),
      (err: unknown) => {
        h.emit({ type: 'error', message: String(err), fatal: true })
        h.finish('failed')
      },
    )
    return h
  }

  private async act(spec: LaunchSpec): Promise<void> {
    // 測試的 launcher 當成容器：工作目錄是 /workspace[/…]，對到主機上的公司工作區
    const cwd = join(this.ws, relative('/workspace', spec.job.cwd.replace(/\\/g, '/')))
    for (const action of spec.job.fake?.actions ?? []) {
      this.performed.push({ cwd: spec.job.cwd, action })
      if (action.kind === 'write') {
        const target = resolve(cwd, action.path)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, action.content)
      } else if (action.kind === 'commit') {
        await gitAsync(cwd, ['add', '-A'])
        await gitAsync(cwd, ['commit', '-q', '-m', action.message])
      } else {
        await gitAsync(cwd, [
          'merge',
          '--no-ff',
          '-q',
          '-m',
          `合併：${action.branch}`,
          action.branch,
        ])
      }
    }
    await this.extra(spec, cwd)
  }
}

let h: Harness | null = null
let root = ''
let ws = ''
let launcher: GitLauncher

afterEach(async () => {
  await h?.close()
  h = null
  if (root) await rm(root, { recursive: true, force: true })
})

async function setup(): Promise<Harness> {
  root = await mkdtemp(join(tmpdir(), 'pao-guard-'))
  ws = join(root, 'acme')
  await mkdir(join(ws, 'src'), { recursive: true })
  sh(ws, 'init', '-q', '-b', 'main')
  // Windows 上全域設了 autocrlf 的話，還原出來的檔案換行會不一樣
  sh(ws, 'config', 'core.autocrlf', 'false')
  await writeFile(join(ws, 'README.md'), '# 產品\n')
  await writeFile(join(ws, 'src', 'app.txt'), '原本的程式\n')
  sh(ws, 'add', '-A')
  sh(ws, ...ID, 'commit', '-q', '-m', '初始化公司工作區')
  const git = new WorkspaceGit({
    run: hostGitRunner(() => ws),
    hostWorkspaceDir: () => ws,
    workspacePath: '/workspace',
    posixPaths: true,
    registerSafeDirectory: false,
  })
  const harness = await createHarness({ fakeGitActions: true }, undefined, { git })
  launcher = new GitLauncher()
  launcher.ws = ws
  await harness.restart(launcher)
  await harness.companies.add('acme', { template: TEMPLATE_DIR })
  h = harness
  return harness
}

const ITEMS = [
  { title: '資料表', doneWhen: 'migration 可以跑', role: 'db', priority: 'must' as const },
  {
    title: '清單 API',
    doneWhen: 'API 測試通過',
    role: 'backend',
    dependsOn: [1],
    priority: 'must' as const,
  },
]

async function run(x: Harness, rules: RuleInput[]): Promise<FlowCase> {
  let c = await x.engine.createCase('acme', {
    title: '記帳工具',
    idea: '做一個記帳工具',
    fake: script(rules, { options: 0, workItems: ITEMS as never }),
  })
  c = await settle(x, c.id, 30_000)
  expect(c.status).toBe('waiting_architecture_approval')
  await x.engine.approvePlan(c.id, {})
  try {
    await settle(x, c.id, 60_000)
  } catch (err) {
    if (process.env.PAO_DEBUG_TIMELINE) {
      const cur = x.engine.getCase(c.id)
      console.log(
        cur.timeline
          .slice(-25)
          .map((t) => `${t.type} ${t.message.slice(0, 300)}`)
          .join('\n'),
      )
      console.log(
        cur.steps
          .filter((k) => k.status !== 'done')
          .map((k) => `${k.id} ${k.kind} ${k.nodeId} ${k.agentId} ${k.status}`)
          .join('\n'),
      )
    }
    throw err
  }
  return x.engine.getCase(c.id)
}

const types = (c: FlowCase, type: string) => c.timeline.filter((t) => t.type === type)
const pathOfItem = (c: FlowCase, id: string) =>
  c.steps
    .filter((s) => s.workItemId === id && s.kind === 'main' && s.runIds.length > 0)
    .map((s) => s.nodeId)

describe('#95 平台檢查主線工作樹（真的 git）', { timeout: 120_000 }, () => {
  it('正常的案件：在自己的 worktree 做、審查在主線合併、平台 commit 文件，都不會被當成違規', async () => {
    const x = await setup()
    const c = await run(x, [])
    expect(c.status).toBe('waiting_close_approval')
    expect(types(c, 'guard.violation')).toHaveLength(0)
    expect(c.workItems.map((w) => `${w.id}:${w.status}:${w.rejects}`)).toEqual([
      'wi-1:done:0',
      'wi-2:done:0',
    ])
    // 工程師真的在自己的 worktree commit、審查真的在主線合併
    expect(launcher.performed.some((p) => p.action.kind === 'commit')).toBe(true)
    expect(launcher.performed.filter((p) => p.action.kind === 'merge')).toHaveLength(2)
    expect(await readFile(join(ws, 'src', 'wi-1.txt'), 'utf8')).toContain('資料表')
    expect(await readFile(join(ws, 'src', 'wi-2.txt'), 'utf8')).toContain('清單 API')
    // 驗證報告跟著工作分支進 main（平台 commit 在工作分支上）
    expect(existsSync(join(ws, 'verification', 'wi-1.md'))).toBe(true)
    expect(types(c, 'work-item.merged')).toHaveLength(2)
    expect(sh(ws, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
    expect(sh(ws, 'status', '--porcelain')).toBe('')
    expect(sh(ws, 'log', '--oneline', '--merges').split('\n')).toHaveLength(2)
  })

  it('工程師偷寫主線工作樹（新檔＋改既有的檔）→ 平台還原主線、退回這次交付（算一次退件）、時間軸記一筆；重做後照常合併', async () => {
    const x = await setup()
    const c = await run(x, [
      {
        department: 'development',
        agent: 'backend-engineer',
        workItem: 2,
        nth: 1,
        fakeWrites: [
          { path: '../../ROGUE.txt', content: '偷寫的\n' },
          { path: '../../src/app.txt', content: '被改掉了\n' },
        ],
      },
    ])
    const v = types(c, 'guard.violation')
    expect(v).toHaveLength(1)
    expect(v[0]!.message).toMatch(/改了主線工作樹的 2 個檔案/)
    expect(v[0]!.message).toContain('ROGUE.txt')
    expect(v[0]!.message).toContain('src/app.txt')
    expect(v[0]!.message).toMatch(/還原主線工作樹 2 個檔案/)
    // 主線還原了
    expect(existsSync(join(ws, 'ROGUE.txt'))).toBe(false)
    expect(await readFile(join(ws, 'src', 'app.txt'), 'utf8')).toBe('原本的程式\n')
    // 退回同一個人重做：算一次退件，之後照常驗證、審查、合併
    const wi2 = c.workItems.find((w) => w.id === 'wi-2')!
    expect(wi2.rejects).toBe(1)
    expect(wi2.status).toBe('done')
    expect(pathOfItem(c, 'wi-2')).toEqual(['dev', 'dev', 'verify', 'review'])
    const rej = c.handoffs.find((x2) => x2.kind === 'reject' && x2.workItemId === 'wi-2')!
    expect(rej.from.kind).toBe('platform')
    expect(rej.to.agentId).toBe('backend-engineer')
    expect(rej.rejectReason).toMatch(/只能改自己工作項目的 worktree/)
    expect(types(c, 'step.rejected')).toHaveLength(1)
    // 沒被影響的工作項目沒有退件
    expect(c.workItems.find((w) => w.id === 'wi-1')!.rejects).toBe(0)
    expect(c.status).toBe('waiting_close_approval')
    expect(sh(ws, 'status', '--porcelain')).toBe('')
    expect(await readFile(join(ws, 'src', 'wi-2.txt'), 'utf8')).toContain('清單 API')
  })

  it('工程師直接在 main 上 commit、改主線的 hook → main 退回、hook 拿掉、退件', async () => {
    const x = await setup()
    const before = sh(ws, 'rev-parse', 'main')
    let done = false
    launcher.extra = async (spec, _cwd) => {
      if (
        done ||
        !spec.job.cwd.endsWith('/wi-1') ||
        spec.job.fake?.result?.formatId !== 'change-note'
      )
        return
      done = true
      await writeFile(join(ws, 'src', 'app.txt'), '直接改主線\n')
      await gitAsync(ws, ['commit', '-q', '-am', '偷偷直接進 main'])
      await writeFile(join(ws, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n')
    }
    const c = await run(x, [])
    const v = types(c, 'guard.violation')
    expect(v).toHaveLength(1)
    expect(v[0]!.message).toMatch(/在 main 上多了 1 個不是平台也不是審查做的 commit/)
    expect(v[0]!.message).toMatch(/改了主線的 \.git（hooks\/pre-commit）/)
    expect(v[0]!.message).toContain(`main 退回 ${before.slice(0, 7)}`)
    expect(existsSync(join(ws, '.git', 'hooks', 'pre-commit'))).toBe(false)
    expect(sh(ws, 'log', '--format=%s', 'main')).not.toContain('偷偷直接進 main')
    expect(await readFile(join(ws, 'src', 'app.txt'), 'utf8')).toBe('原本的程式\n')
    expect(c.workItems.find((w) => w.id === 'wi-1')!.rejects).toBe(1)
    expect(c.status).toBe('waiting_close_approval')
    expect(c.workItems.every((w) => w.status === 'done')).toBe(true)
  })

  it('動到別的工作項目的 worktree（那邊沒有人在用）→ 還原、退件', async () => {
    const x = await setup()
    // wi-1 的驗證問一個問題（停在等回答，它的 worktree 沒有人在用）；wi-2 的驗證等到那時候才退件，
    // 所以 wi-2 第二次開發派出時，wi-1 的 worktree 一定在平台記下的「沒人在用」清單裡
    let c = await x.engine.createCase('acme', {
      title: '記帳工具',
      idea: '做一個記帳工具',
      fake: script(
        [
          {
            department: 'verification',
            workItem: 1,
            nth: 1,
            decision: 'question',
            question: '要測哪些瀏覽器？',
          },
          {
            department: 'verification',
            workItem: 2,
            nth: 1,
            decision: 'reject',
            rejectReason: '少一個測試',
          },
        ],
        {
          options: 0,
          workItems: [
            { title: '資料表', doneWhen: 'ok', role: 'db', priority: 'must' },
            { title: '清單 API', doneWhen: 'ok', role: 'backend', priority: 'must' },
          ] as never,
        },
      ),
    })
    c = await settle(x, c.id, 30_000)
    const caseId = c.id
    const other = join(ws, '.worktrees', 'wi-1')
    const asked = () => x.engine.getCase(caseId).questions.some((q) => q.status === 'open')
    let hacked = 0
    launcher.extra = async (spec) => {
      const format = spec.job.fake?.result?.formatId
      if (!spec.job.cwd.endsWith('/wi-2')) return
      if (format === 'verification-report' && spec.job.fake?.result?.decision === 'reject') {
        for (let i = 0; i < 3000 && !asked(); i++) await new Promise((r) => setTimeout(r, 10))
      } else if (format === 'change-note' && asked() && hacked === 0) {
        hacked += 1
        await writeFile(join(other, 'HACK.txt'), '改別人的\n')
      }
    }
    await x.engine.approvePlan(caseId, {})
    c = await settle(x, caseId, 90_000)
    expect(hacked).toBe(1)
    const v = types(c, 'guard.violation')
    expect(v).toHaveLength(1)
    expect(v[0]!.message).toMatch(/動了別的工作項目的 worktree \.worktrees\/wi-1/)
    expect(v[0]!.message).toContain('HACK.txt')
    expect(existsSync(join(other, 'HACK.txt'))).toBe(false)
    expect(existsSync(join(other, 'src', 'wi-1.txt'))).toBe(true)
    // wi-2：驗證退 1 次＋平台退 1 次，重做後照常合併
    expect(c.workItems.find((w) => w.id === 'wi-2')).toMatchObject({ rejects: 2, status: 'done' })
    // 回答 wi-1 的問題後整個案件照常走完
    const q = c.questions.find((k) => k.status === 'open')!
    await x.engine.answerQuestion(q.id, { answer: 'Chrome 就好' })
    c = await settle(x, caseId, 90_000)
    expect(c.status).toBe('waiting_close_approval')
    expect(types(c, 'guard.violation')).toHaveLength(1)
  })
})

describe('#95 審查的合併在別人工作期間做完（端到端試跑抓到的）', { timeout: 120_000 }, () => {
  it('驗證還在跑的時候，另一個工作項目的審查合併進 main 並結束 → 不算違規、main 不會被退回', async () => {
    const x = await setup()
    let c = await x.engine.createCase('acme', {
      title: '記帳工具',
      idea: '做一個記帳工具',
      fake: script([], {
        options: 0,
        workItems: [
          { title: '資料表', doneWhen: 'ok', role: 'db', priority: 'must' },
          { title: '清單 API', doneWhen: 'ok', role: 'backend', priority: 'must' },
        ] as never,
      }),
    })
    c = await settle(x, c.id, 30_000)
    const caseId = c.id
    const wait = async (ok: () => boolean) => {
      for (let i = 0; i < 3000 && !ok(); i++) await new Promise((r) => setTimeout(r, 10))
    }
    // wi-2 的驗證先開始（平台記下 main 的狀態）→ wi-1 才驗證、審查合併、整個做完 → wi-2 的驗證才結束。
    // 這時沒有別的工作在跑：以前平台會把剛結束的審查紀錄清掉，把它的合併當成 wi-2 驗證多出來的 commit
    let verify2 = false
    launcher.extra = async (spec) => {
      if (spec.job.fake?.result?.formatId !== 'verification-report') return
      if (spec.job.cwd.endsWith('/wi-2')) {
        verify2 = true
        await wait(
          () => x.engine.getCase(caseId).workItems.find((w) => w.id === 'wi-1')?.status === 'done',
        )
      } else if (spec.job.cwd.endsWith('/wi-1')) {
        await wait(() => verify2)
      }
    }
    await x.engine.approvePlan(caseId, {})
    c = await settle(x, caseId, 90_000)
    expect(c.status).toBe('waiting_close_approval')
    expect(types(c, 'guard.violation')).toHaveLength(0)
    expect(c.workItems.map((w) => `${w.id}:${w.status}:${w.rejects}`)).toEqual([
      'wi-1:done:0',
      'wi-2:done:0',
    ])
    // 兩個工作項目的合併都還在 main 上
    expect(sh(ws, 'log', '--merges', '--format=%s', 'main')).toContain('work/wi-1')
    expect(sh(ws, 'log', '--merges', '--format=%s', 'main')).toContain('work/wi-2')
    expect(existsSync(join(ws, 'src', 'wi-1.txt'))).toBe(true)
    expect(existsSync(join(ws, 'src', 'wi-2.txt'))).toBe(true)
  })
})

describe('#94 整體驗收在主線工作樹（真的 git）', { timeout: 120_000 }, () => {
  it('驗收的人只寫 verification/：平台 commit 進 main，不算違規', async () => {
    const x = await setup()
    const c = await run(x, [])
    expect(c.status).toBe('waiting_close_approval')
    expect(types(c, 'guard.violation')).toHaveLength(0)
    expect(c.acceptanceRounds.map((r) => r.status)).toEqual(['passed'])
    const report = 'verification/acceptance/round-1-test-engineer.md'
    expect(existsSync(join(ws, report))).toBe(true)
    expect(sh(ws, 'ls-files', '--', report)).toBe(report)
    expect(sh(ws, 'status', '--porcelain')).toBe('')
    // 平台 commit 的（同時有別的部門交出時，會跟著那一次的 commit 一起進去）
    expect(sh(ws, 'log', '--format=%s', '-1', '--', report)).toMatch(
      /^文件：「.+」交出的文件與驗證結果/,
    )
  })

  it('驗收的人改了主線的程式 → 平台還原、這份報告不算（退回重交），重交後通過', async () => {
    const x = await setup()
    const c = await run(x, [
      {
        department: 'verification',
        stepKind: 'acceptance',
        nth: 1,
        fakeWrites: [{ path: 'src/app.txt', content: '驗收時順手改\n' }],
      },
    ])
    expect(c.status).toBe('waiting_close_approval')
    const v = types(c, 'guard.violation')
    expect(v).toHaveLength(1)
    expect(v[0]!.message).toContain('src/app.txt')
    expect(v[0]!.message).toContain('主線工作樹的 verification/**')
    expect(await readFile(join(ws, 'src', 'app.txt'), 'utf8')).toBe('原本的程式\n')
    const invalid = types(c, 'acceptance.invalid')
    expect(invalid).toHaveLength(1)
    expect(c.steps.filter((s) => s.kind === 'acceptance' && s.runIds.length > 0)).toHaveLength(2)
    expect(c.acceptanceRounds.map((r) => r.status)).toEqual(['passed'])
    expect(sh(ws, 'status', '--porcelain')).toBe('')
  })
})

describe('#95 比對邏輯（純函式）', () => {
  const state = (head: string, dirty: Record<string, string> = {}) => ({
    head,
    dirty,
    gitFiles: {},
  })

  it('只算「多出來或又被改」的路徑；別的部門能寫的範圍、審查合併的檔案不算', () => {
    const before = state('a', { 'docs/x.md': '??:1', 'src/keep.js': ' M:1' })
    const after = state('a', {
      'docs/x.md': '??:2',
      'docs/y.md': '??:3',
      'src/keep.js': ' M:1',
      'src/app.js': ' M:9',
      'src/merged.js': 'UU:4',
      'verification/r.md': '??:5',
    })
    expect(changedDirtyPaths(before, after)).toEqual([
      'docs/x.md',
      'docs/y.md',
      'src/app.js',
      'src/merged.js',
      'verification/r.md',
    ])
    const f = findViolations({
      before,
      after,
      allowedGlobs: ['docs/**', 'verification/**'],
      allowedPaths: new Set(['src/merged.js']),
      commits: [],
      legit: () => true,
    })
    expect(f.paths).toEqual(['src/app.js'])
    expect(hasViolation(f)).toBe(true)
    expect(describeFindings(f)).toContain('src/app.js')
  })

  it('main 上的 commit：平台與審查的不算；不該有的在最後面才自動退回', () => {
    const before = state('c0')
    const after = state('c3')
    const commits = [
      { commit: 'c1', parents: ['c0'] },
      { commit: 'c2', parents: ['c1'] },
      { commit: 'c3', parents: ['c2'] },
    ]
    const tail = findViolations({
      before,
      after,
      allowedGlobs: [],
      allowedPaths: new Set(),
      commits,
      legit: (c) => c.commit === 'c1',
    })
    expect(tail).toMatchObject({ rogueCommits: ['c2', 'c3'], resetTo: 'c1', resetBlocked: false })
    const middle = findViolations({
      before,
      after,
      allowedGlobs: [],
      allowedPaths: new Set(),
      commits,
      legit: (c) => c.commit !== 'c2',
    })
    expect(middle).toMatchObject({ rogueCommits: ['c2'], resetTo: null, resetBlocked: true })
    const clean = findViolations({
      before,
      after,
      allowedGlobs: [],
      allowedPaths: new Set(),
      commits,
      legit: () => true,
    })
    expect(hasViolation(clean)).toBe(false)
    // 記下的 HEAD 不在 main 的歷史上（main 被改寫）
    const rewritten = findViolations({
      before,
      after,
      allowedGlobs: [],
      allowedPaths: new Set(),
      commits: null,
      legit: () => true,
    })
    expect(rewritten).toMatchObject({ rogueCommits: ['c3'], resetBlocked: true })
  })

  it('glob 與受保護的路徑', () => {
    expect(globMatch('docs/**', 'docs/a/b.md')).toBe(true)
    expect(globMatch('docs/**', 'src/docs/a.md')).toBe(false)
    expect(globMatch('**/*.test.*', 'src/a.test.ts')).toBe(true)
    expect(globMatch('**', 'anything/at/all')).toBe(true)
    expect(isProtectedPath('.worktrees/wi-1/a.js')).toBe(true)
    expect(isProtectedPath('.git/config')).toBe(true)
    expect(isProtectedPath('src/.gitignore')).toBe(false)
  })
})

describe('#95 還原只動有問題的路徑（真的 git）', { timeout: 30_000 }, () => {
  it('還原被改的檔、刪掉多出來的檔；.worktrees/ 與 .git/ 不碰；別人還沒 commit 的文件留著', async () => {
    root = await mkdtemp(join(tmpdir(), 'pao-guard-'))
    ws = join(root, 'acme')
    await mkdir(join(ws, 'src'), { recursive: true })
    sh(ws, 'init', '-q', '-b', 'main')
    sh(ws, 'config', 'core.autocrlf', 'false')
    await writeFile(join(ws, 'src', 'app.txt'), '原本\n')
    sh(ws, 'add', '-A')
    sh(ws, ...ID, 'commit', '-q', '-m', '初始化')
    const git = new WorkspaceGit({
      run: hostGitRunner(() => ws),
      hostWorkspaceDir: () => ws,
      workspacePath: ws,
      posixPaths: false,
      registerSafeDirectory: false,
    })
    const wt = await git.ensureWorktree('acme', 'wi-1')
    expect(wt.ok).toBe(true)
    await mkdir(join(ws, 'docs'), { recursive: true })
    await writeFile(join(ws, 'docs', 'draft.md'), '文件部門寫到一半\n')
    const before = (await git.captureState('acme', null))!
    expect(Object.keys(before.dirty)).toEqual(['docs/draft.md'])
    // 建／移除別的 worktree 不會讓主線的 .git 設定看起來被改
    await git.ensureWorktree('acme', 'wi-2')
    const mid = (await git.captureState('acme', null))!
    expect(mid.gitFiles).toEqual(before.gitFiles)
    await writeFile(join(ws, 'src', 'app.txt'), '被改\n')
    await mkdir(join(ws, 'newdir'), { recursive: true })
    await writeFile(join(ws, 'newdir', 'x.txt'), 'x\n')
    await writeFile(join(ws, '.worktrees', 'wi-1', 'mine.txt'), '我的\n')
    const after = (await git.captureState('acme', null))!
    const changed = changedDirtyPaths(before, after)
    expect(changed).toEqual(['newdir/x.txt', 'src/app.txt'])
    const r = await git.restorePaths('acme', null, [
      ...changed,
      '.worktrees/wi-1/mine.txt',
      '.git/config',
      '../outside.txt',
    ])
    expect(r.restored.sort()).toEqual(['newdir/x.txt', 'src/app.txt'])
    expect(r.failed.sort()).toEqual(['../outside.txt', '.git/config', '.worktrees/wi-1/mine.txt'])
    expect(await readFile(join(ws, 'src', 'app.txt'), 'utf8')).toBe('原本\n')
    expect(existsSync(join(ws, 'newdir', 'x.txt'))).toBe(false)
    expect(existsSync(join(ws, '.worktrees', 'wi-1', 'mine.txt'))).toBe(true)
    expect(await readFile(join(ws, 'docs', 'draft.md'), 'utf8')).toBe('文件部門寫到一半\n')
  })
})
