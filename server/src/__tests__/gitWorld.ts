import { execFile, execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import type { FakeAction, FlowCase } from '@pixel-ai-office/shared'
import type { FlowEngineSettings } from '../flow/flowEngine.ts'
import type { LaunchSpec, RunnerHandle } from '../agents/runnerLauncher.ts'
import { WorkspaceGit, hostGitRunner } from '../flow/workspaceGit.ts'
import type { TestFaults } from '../testFaults.ts'
import type { FakeHandle } from './fakeAgents.ts'
import { ScriptedLauncher, TEMPLATE_DIR, createHarness, play } from './flowHarness.ts'
import type { Harness } from './flowHarness.ts'

/**
 * 用主機上真的 git、真的公司工作區跑流程引擎的測試工具：假 agent 照劇本真的寫檔、commit、合併。
 * （做法跟 worktreeGuard.test.ts 一樣，抽出來給合併衝突、專案骨架的測試用）
 */

export const GIT_ID = ['-c', 'user.name=測試', '-c', 'user.email=t@example.invalid']

export const sh = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

export function gitAsync(cwd: string, args: string[]): Promise<void> {
  return new Promise((done, fail) => {
    execFile('git', [...GIT_ID, ...args], { cwd, windowsHide: true }, (err, _o, stderr) =>
      err ? fail(new Error(String(stderr || err.message))) : done(),
    )
  })
}

/** 像真的 fake runner 一樣做劇本裡的動作；動作失敗（例如合併有衝突）照樣交出交付 */
export class GitLauncher extends ScriptedLauncher {
  ws = ''
  readonly performed: Array<{ cwd: string; action: FakeAction; error: string | null }> = []
  /** 做動作之前另外做的事（測試用：例如趁審查合併前讓 main 往前） */
  before: (spec: LaunchSpec, hostCwd: string) => Promise<void> = async () => {}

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
    const cwd = join(this.ws, relative('/workspace', spec.job.cwd.replace(/\\/g, '/')))
    await this.before(spec, cwd)
    for (const action of spec.job.fake?.actions ?? []) {
      let error: string | null = null
      try {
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
      } catch (err) {
        error = String(err)
      }
      this.performed.push({ cwd: spec.job.cwd, action, error })
    }
  }
}

export interface GitWorld {
  h: Harness
  root: string
  ws: string
  launcher: GitLauncher
  git: WorkspaceGit
  close(): Promise<void>
}

/**
 * 一家公司（acme）＋真的 git 工作區。
 * seed = true：工作區已經有專案（README、src/app.txt）；false：只有一個空的初始提交（還沒有專案）
 */
export async function createGitWorld(
  opts: {
    seed?: boolean
    settings?: Partial<FlowEngineSettings>
    template?: string
    faults?: TestFaults | null
  } = {},
): Promise<GitWorld> {
  const root = await mkdtemp(join(tmpdir(), 'pao-gitworld-'))
  const ws = join(root, 'acme')
  await mkdir(ws, { recursive: true })
  sh(ws, 'init', '-q', '-b', 'main')
  sh(ws, 'config', 'core.autocrlf', 'false')
  if (opts.seed ?? true) {
    await mkdir(join(ws, 'src'), { recursive: true })
    await writeFile(join(ws, 'README.md'), '# 產品\n')
    await writeFile(join(ws, 'src', 'app.txt'), '原本的程式\n')
    sh(ws, 'add', '-A')
    sh(ws, ...GIT_ID, 'commit', '-q', '-m', '初始化公司工作區')
  } else {
    sh(ws, ...GIT_ID, 'commit', '-q', '--allow-empty', '-m', '初始化公司工作區')
  }
  const git = new WorkspaceGit({
    run: hostGitRunner(() => ws),
    hostWorkspaceDir: () => ws,
    workspacePath: '/workspace',
    posixPaths: true,
    registerSafeDirectory: false,
  })
  const h = await createHarness({ fakeGitActions: true, ...opts.settings }, undefined, {
    git,
    ...(opts.faults ? { faults: opts.faults } : {}),
  })
  const launcher = new GitLauncher()
  launcher.ws = ws
  await h.restart(launcher)
  await h.companies.add('acme', { template: opts.template ?? TEMPLATE_DIR })
  return {
    h,
    root,
    ws,
    launcher,
    git,
    close: async () => {
      await h.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}

export const timelineOf = (c: FlowCase, type: string) => c.timeline.filter((t) => t.type === type)

/** 某個工作項目依序經過的節點（只算真的派出去過的步驟） */
export const ranPath = (c: FlowCase, id: string): string[] =>
  c.steps
    .filter((s) => s.workItemId === id && s.kind === 'main' && s.runIds.length > 0)
    .map((s) => s.nodeId ?? '?')
