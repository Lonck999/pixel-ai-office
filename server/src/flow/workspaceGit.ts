import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import type { WorkItemWorktree } from '@pixel-ai-office/shared'
import type { CommandResult, CommandRunner } from '../docker/commandRunner.ts'

/**
 * 公司工作區的 git 操作（整合試跑 #70 第二次）：
 *
 * 1. 每個開發工作項目一個 git worktree：`.worktrees/<工作項目 id>`、分支 `work/<工作項目 id>`（從 main 開）。
 *    開發、驗證在自己的 worktree 裡做；主線工作樹（工作區本身）永遠停在 main，審查在那裡
 *    `git merge --no-ff work/<id>`，不用切任何人的分支。合併或取消後平台移除 worktree（分支保留）。
 * 2. 文件與驗證結果進版控：部門交出合格的交付後，平台把那次工作目錄裡的 docs/、verification/ commit 起來
 *    （主線工作樹 → main；工作項目的 worktree → 工作分支，審查合併時一起進 main）。
 *    只 add 這兩個資料夾（照 .gitignore）、排除 .env／金鑰檔，staged 內容有像 token 的字串就不 commit。
 * 3. 審查通過前確認真的合併了：`git merge-base --is-ancestor work/<id> main`，而且工作分支有新的提交。
 *
 * git 一律在公司容器裡跑（worktree 的路徑記錄是容器裡的 /workspace/...）；`.git/info/exclude`
 * 直接寫主機上的工作區資料夾（綁定掛載，同一份檔案）。同一家公司的平台 git 操作依序執行。
 */

/** 在公司工作區（workdir = 相對工作區的子目錄，null = 工作區本身）執行 git */
export type GitRunner = (
  companyId: string,
  args: readonly string[],
  workdir: string | null,
) => Promise<CommandResult>

export const WORKTREES_DIR = '.worktrees'
/** 平台 commit 的資料夾 */
export const COMMITTED_OUTPUT_DIRS = ['docs', 'verification'] as const
/** 不管 .gitignore 有沒有寫，這些都不 commit */
const EXCLUDE_PATHSPECS = [
  ':(exclude,glob)**/.env',
  ':(exclude,glob)**/.env.*',
  ':(exclude,glob)**/*.pem',
  ':(exclude,glob)**/*.key',
  ':(exclude,glob)**/.credentials.json',
  ':(exclude,glob)**/.claude/**',
]
/** staged 內容出現這些就不 commit（Claude OAuth token、API key、Telegram bot token、私鑰） */
const SECRET_GREP = [
  'sk-ant-[A-Za-z0-9_-]{8,}',
  '[0-9]{8,}:[A-Za-z0-9_-]{30,}',
  '-----BEGIN [A-Z ]*PRIVATE KEY-----',
]
const PLATFORM_IDENTITY = [
  '-c',
  'user.name=Pixel AI Office',
  '-c',
  'user.email=platform@pixel-ai-office.invalid',
]

export function worktreeFor(workItemId: string): { path: string; branch: string } {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(workItemId)) {
    throw new Error(`工作項目 id 不能當分支名稱：${workItemId}`)
  }
  return { path: `${WORKTREES_DIR}/${workItemId}`, branch: `work/${workItemId}` }
}

export interface MergeCheck {
  merged: boolean
  /** merged = 在 main 上；not-merged = 有新提交但還沒合併；no-commits = 工作分支沒有新提交；missing = 分支不見；error = 檢查失敗 */
  kind: 'merged' | 'not-merged' | 'no-commits' | 'missing' | 'error'
  /** 工作分支最新的 commit */
  commit: string | null
  /** 沒合併的原因（給退件用）；合併了是說明 */
  reason: string
}

export interface CommitResult {
  committed: boolean
  commit: string | null
  /** 有東西但沒 commit 的原因（例如有合併進行中、看起來有 token） */
  error: string | null
}

export interface WorkspaceGitOptions {
  run: GitRunner
  /** 主機上公司工作區資料夾（寫 .git/info/exclude、檢查資料夾在不在） */
  hostWorkspaceDir: (companyId: string) => string
  /** 容器裡的工作區路徑（safe.directory 用；主機上跑時給主機路徑） */
  workspacePath: string
  /** true = 路徑用 POSIX（容器）；false = 主機路徑（測試） */
  posixPaths: boolean
  /**
   * true = 建 worktree 後把它加進（容器裡 node 使用者的）全域 safe.directory，讓 agent 能在裡面用 git。
   * 主機上（測試）不要設，不然會改到使用者自己的 git 設定
   */
  registerSafeDirectory: boolean
}

/** 流程引擎用到的部分（測試可以換成假的） */
export interface WorkspaceGitApi {
  ensureWorktree(
    companyId: string,
    workItemId: string,
  ): Promise<{ ok: true; worktree: WorkItemWorktree } | { ok: false; error: string }>
  removeWorktree(companyId: string, wt: WorkItemWorktree): Promise<string | null>
  checkMerged(companyId: string, wt: WorkItemWorktree): Promise<MergeCheck>
  commitOutputs(companyId: string, workdir: string | null, message: string): Promise<CommitResult>
  /** 給 agent 看的路徑（容器裡的絕對路徑）；null = 工作區本身 */
  pathOf(rel: string | null): string
}

export class WorkspaceGit implements WorkspaceGitApi {
  private readonly o: WorkspaceGitOptions
  private readonly chains = new Map<string, Promise<unknown>>()

  constructor(options: WorkspaceGitOptions) {
    this.o = options
  }

  /** 同一家公司的 git 操作依序執行 */
  private serial<T>(companyId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(companyId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    this.chains.set(
      companyId,
      next.catch(() => undefined),
    )
    return next
  }

  private git(companyId: string, args: readonly string[], workdir: string | null = null) {
    // 平台自己的指令一律帶 safe.directory=*（舊映像檔、worktree 也不會遇到 dubious ownership）
    return this.o.run(companyId, ['-c', 'safe.directory=*', ...args], workdir)
  }

  pathOf(rel: string | null): string {
    return rel ? this.workspaceJoin(rel) : this.o.workspacePath
  }

  private workspaceJoin(rel: string): string {
    return this.o.posixPaths
      ? posix.join(this.o.workspacePath, rel)
      : join(this.o.workspacePath, rel)
  }

  /** 建立工作項目的 worktree（已經有就沿用）；失敗回錯誤原因 */
  ensureWorktree(
    companyId: string,
    workItemId: string,
  ): Promise<{ ok: true; worktree: WorkItemWorktree } | { ok: false; error: string }> {
    return this.serial(companyId, async () => {
      let wt: { path: string; branch: string }
      try {
        wt = worktreeFor(workItemId)
      } catch (err) {
        return { ok: false as const, error: (err as Error).message }
      }
      const main = await this.git(companyId, [
        'rev-parse',
        '--verify',
        '--quiet',
        'refs/heads/main',
      ])
      if (main.code !== 0) {
        return {
          ok: false as const,
          error: '工作區沒有 main 分支（公司工作區的 git 倉庫沒有初始化？）',
        }
      }
      const base = main.stdout.trim()
      await this.addExclude(companyId).catch(() => undefined)
      const host = join(this.o.hostWorkspaceDir(companyId), wt.path)
      if (existsSync(join(host, '.git'))) {
        const mb = await this.git(companyId, ['merge-base', 'main', wt.branch])
        return {
          ok: true as const,
          worktree: {
            ...wt,
            base: mb.code === 0 ? mb.stdout.trim() : base,
            status: 'active' as const,
            error: null,
          },
        }
      }
      // 平台在 worktree 外：先清掉被手動刪掉的 worktree 紀錄
      await this.git(companyId, ['worktree', 'prune'])
      const hasBranch =
        (await this.git(companyId, ['rev-parse', '--verify', '--quiet', `refs/heads/${wt.branch}`]))
          .code === 0
      // 分支已經在 main 上（合併過、例如需求變更後重做）：從現在的 main 重開；還沒合併：接著用
      const reuse =
        hasBranch &&
        (await this.git(companyId, ['merge-base', '--is-ancestor', wt.branch, 'main'])).code !== 0
      const add = await this.git(
        companyId,
        reuse
          ? ['worktree', 'add', wt.path, wt.branch]
          : hasBranch
            ? ['worktree', 'add', '-B', wt.branch, wt.path, 'main']
            : ['worktree', 'add', '-b', wt.branch, wt.path, 'main'],
      )
      if (add.code !== 0) {
        return {
          ok: false as const,
          error: `git worktree add 失敗：${(add.stderr || add.stdout).trim().slice(0, 500)}`,
        }
      }
      // agent（容器裡的 node 使用者）在這個 worktree 用 git：加進 safe.directory（綁定資料夾擁有者是 root）
      if (this.o.registerSafeDirectory) {
        await this.o.run(
          companyId,
          ['config', '--global', '--add', 'safe.directory', this.workspaceJoin(wt.path)],
          null,
        )
      }
      let branchBase = base
      if (reuse) {
        const mb = await this.git(companyId, ['merge-base', 'main', wt.branch])
        if (mb.code === 0) branchBase = mb.stdout.trim()
      }
      return {
        ok: true as const,
        worktree: { ...wt, base: branchBase, status: 'active' as const, error: null },
      }
    })
  }

  /** 移除 worktree（分支保留，歷史還在）；回錯誤原因或 null */
  removeWorktree(companyId: string, wt: WorkItemWorktree): Promise<string | null> {
    return this.serial(companyId, async () => {
      const r = await this.git(companyId, ['worktree', 'remove', '--force', wt.path])
      await this.git(companyId, ['worktree', 'prune'])
      if (r.code !== 0 && existsSync(join(this.o.hostWorkspaceDir(companyId), wt.path))) {
        return `git worktree remove 失敗：${(r.stderr || r.stdout).trim().slice(0, 500)}`
      }
      return null
    })
  }

  /** 工作分支有沒有合併進 main（而且工作分支有新的提交） */
  checkMerged(companyId: string, wt: WorkItemWorktree): Promise<MergeCheck> {
    return this.serial<MergeCheck>(companyId, async () => {
      const tip = await this.git(companyId, [
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/heads/${wt.branch}`,
      ])
      if (tip.code !== 0) {
        return {
          merged: false,
          kind: 'missing',
          commit: null,
          reason: `找不到工作分支 ${wt.branch}`,
        }
      }
      const commit = tip.stdout.trim()
      if (wt.base && commit === wt.base) {
        return {
          merged: false,
          kind: 'no-commits',
          commit,
          reason: `工作分支 ${wt.branch} 沒有任何新的提交（開發的改動沒有 commit？）`,
        }
      }
      const anc = await this.git(companyId, ['merge-base', '--is-ancestor', commit, 'main'])
      if (anc.code === 0) {
        return {
          merged: true,
          kind: 'merged',
          commit,
          reason: `${wt.branch}（${commit.slice(0, 7)}）已在 main 上`,
        }
      }
      if (anc.code === 1) {
        return {
          merged: false,
          kind: 'not-merged',
          commit,
          reason: `工作分支 ${wt.branch}（${commit.slice(0, 7)}）還沒合併進 main（平台用 git merge-base --is-ancestor 檢查）`,
        }
      }
      return {
        merged: false,
        kind: 'error',
        commit,
        reason: `檢查合併失敗：${(anc.stderr || anc.stdout).trim().slice(0, 300)}`,
      }
    })
  }

  /**
   * 把工作目錄（null = 主線工作樹，必須在 main 上）裡的 docs/、verification/ commit 起來。
   * 沒有改動就不 commit；有合併進行中、或內容看起來有 token 就不 commit（回 error）。
   */
  commitOutputs(companyId: string, workdir: string | null, message: string): Promise<CommitResult> {
    return this.serial(companyId, async () => {
      const hostDir = workdir
        ? join(this.o.hostWorkspaceDir(companyId), workdir)
        : this.o.hostWorkspaceDir(companyId)
      const dirs = COMMITTED_OUTPUT_DIRS.filter((d) => existsSync(join(hostDir, d)))
      if (dirs.length === 0) return { committed: false, commit: null, error: null }
      if (!workdir) {
        const head = await this.git(companyId, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
        const branch = head.stdout.trim()
        if (head.code !== 0 || branch !== 'main') {
          return {
            committed: false,
            commit: null,
            error: `主線工作樹現在不在 main（${branch || '分離的 HEAD'}），文件先不 commit`,
          }
        }
      }
      const add = await this.git(
        companyId,
        ['add', '-A', '--', ...dirs, ...EXCLUDE_PATHSPECS],
        workdir,
      )
      if (add.code !== 0) {
        return {
          committed: false,
          commit: null,
          error: `git add 失敗：${(add.stderr || add.stdout).trim().slice(0, 300)}`,
        }
      }
      // 只 commit 真的有 staged 改動的資料夾（沒有追蹤檔案的資料夾當 pathspec 會讓 commit 失敗）
      const diff = await this.git(
        companyId,
        ['diff', '--cached', '--name-only', '-z', '--', ...dirs],
        workdir,
      )
      const changed = diff.stdout.split('\0').filter((x) => x !== '')
      const staged = dirs.filter((d) => changed.some((p) => p === d || p.startsWith(`${d}/`)))
      if (staged.length === 0) return { committed: false, commit: null, error: null }
      const grep = await this.git(
        companyId,
        [
          'grep',
          '--cached',
          '-I',
          '-l',
          '-E',
          ...SECRET_GREP.flatMap((p) => ['-e', p]),
          '--',
          ...staged,
        ],
        workdir,
      )
      if (grep.code === 0) {
        await this.git(companyId, ['reset', '-q', '--', ...staged], workdir)
        return {
          committed: false,
          commit: null,
          error: `有檔案看起來含登入憑證或 token，不 commit：${grep.stdout.trim().split(/\r?\n/).length} 個檔案`,
        }
      }
      const commit = await this.git(
        companyId,
        [...PLATFORM_IDENTITY, 'commit', '-q', '--no-verify', '-m', message, '--', ...staged],
        workdir,
      )
      if (commit.code !== 0) {
        return {
          committed: false,
          commit: null,
          error: `git commit 失敗：${(commit.stderr || commit.stdout).trim().slice(0, 300)}`,
        }
      }
      const head = await this.git(companyId, ['rev-parse', 'HEAD'], workdir)
      return { committed: true, commit: head.stdout.trim() || null, error: null }
    })
  }

  /** 主線工作樹不要把 .worktrees/ 當成沒追蹤的檔案（寫在 .git/info/exclude，不改專案的 .gitignore） */
  private async addExclude(companyId: string): Promise<void> {
    const file = join(this.o.hostWorkspaceDir(companyId), '.git', 'info', 'exclude')
    const line = `/${WORKTREES_DIR}/`
    const cur = await readFile(file, 'utf8').catch(() => '')
    if (cur.split(/\r?\n/).includes(line)) return
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, `${cur === '' || cur.endsWith('\n') ? '' : '\n'}${line}\n`)
  }
}

/** 在公司容器裡跑 git（docker exec --workdir /workspace[/<子目錄>] <容器> git ...） */
export function dockerGitRunner(o: {
  dockerBin: string
  run: CommandRunner
  containerName: (companyId: string) => string
  containerWorkspace: string
}): GitRunner {
  return (companyId, args, workdir) =>
    o.run(o.dockerBin, [
      'exec',
      '--workdir',
      workdir ? posix.join(o.containerWorkspace, workdir) : o.containerWorkspace,
      o.containerName(companyId),
      'git',
      ...args,
    ])
}

/** 在主機上跑 git（測試、沒有 Docker 時） */
export function hostGitRunner(workspaceDirOf: (companyId: string) => string): GitRunner {
  return (companyId, args, workdir) =>
    new Promise((resolve) => {
      const cwd = workdir ? join(workspaceDirOf(companyId), workdir) : workspaceDirOf(companyId)
      execFile(
        'git',
        [...args],
        { cwd, windowsHide: true, maxBuffer: 10 * 1024 * 1024, timeout: 120_000 },
        (error, stdout, stderr) => {
          let code = 0
          if (error) {
            const c = (error as NodeJS.ErrnoException & { code?: unknown }).code
            code = typeof c === 'number' ? c : 127
          }
          resolve({ code, stdout: String(stdout), stderr: String(stderr) })
        },
      )
    })
}
