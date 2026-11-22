import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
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
export const COMMITTED_OUTPUT_DIRS = ['docs', 'verification', 'prototype'] as const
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

/**
 * 一個工作樹當下的狀態（#95 平台檢查「工程師有沒有動到主線」用）：
 * HEAD、還沒 commit 的改動（路徑 → 狀態＋內容雜湊，看得出同一個檔案又被改）、
 * 主線才有的 .git/config 與 hooks 內容
 */
export interface TreeState {
  head: string | null
  dirty: Record<string, string>
  gitFiles: Record<string, string> | null
}

export interface MainCommit {
  commit: string
  parents: string[]
}

/** 不算「專案」的最上層資料夾：文件、驗證結果、原型、技能草稿（只有這些與點開頭的檔案 = 還沒有專案） */
export const NON_PROJECT_DIRS = ['docs', 'verification', 'prototype', 'skills'] as const

/** main 上追蹤的檔案裡有沒有「專案」的檔案（不在 docs/、verification/、prototype/、skills/，也不是點開頭） */
export function isProjectPath(path: string): boolean {
  const first = path.replace(/\\/g, '/').split('/')[0] ?? ''
  if (first === '' || first.startsWith('.')) return false
  return !(NON_PROJECT_DIRS as readonly string[]).includes(first)
}

/** 只改到文件、驗證結果、原型、技能草稿（不會影響程式與測試）的路徑 */
function isDocsOnlyPath(path: string): boolean {
  const first = path.replace(/\\/g, '/').split('/')[0] ?? ''
  return (NON_PROJECT_DIRS as readonly string[]).includes(first)
}

/** 測試檔（跟 testing 工具權限認得的測試路徑同一組）：tests/、test/、e2e/、__tests__/、*.test.*、*.spec.* */
export function isTestPath(path: string): boolean {
  const seg = path.replace(/\\/g, '/').split('/')
  const name = seg.at(-1) ?? ''
  if (seg[0] === 'tests' || seg[0] === 'test' || seg[0] === 'e2e') return true
  if (seg.slice(0, -1).includes('__tests__')) return true
  return /\.(test|spec)\.[^/]+$/.test(name)
}

/**
 * 平台把 main 併進工作分支的結果：
 * up-to-date = 工作分支已經有 main 的全部；merged = 併進去了、沒有衝突（codeChanged = main 新的部分有動到程式，
 * 只動文件與驗證結果是 false）；conflict = 有衝突，合併留在 worktree 裡等工程師解（pending = 這是上一次還沒解完的）；
 * error = 合併做不了（已經還原）
 */
export type SyncResult =
  | { kind: 'up-to-date' }
  | {
      kind: 'merged'
      commit: string
      codeChanged: boolean
      files: string[]
      /** true = 兩邊都只加測試檔而且沒有改到同一個檔案，所以不用重新驗證（訊息用） */
      testsOnly?: boolean
    }
  | { kind: 'conflict'; files: string[]; pending: boolean }
  | { kind: 'error'; error: string }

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
  /**
   * true = 工作區還不是 git 倉庫時，建第一個 worktree 前先初始化（main＋一個空的初始提交）。
   * 在容器裡由 DockerManager 開公司時做；沒有 Docker、git 在主機上跑（PAO_WORKSPACE_GIT=host）才用
   */
  initRepoIfMissing?: boolean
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
  /* ─── #95 平台檢查主線工作樹有沒有被動到（沒實作的話流程引擎就不檢查） ─── */
  /** 工作樹現在的狀態（workdir null = 主線工作樹）；讀不到回 null */
  captureState?(companyId: string, workdir: string | null): Promise<TreeState | null>
  /** main 上 from 之後（first-parent）的 commit，舊到新；from 不在 main 的歷史上回 null */
  mainCommitsSince?(companyId: string, from: string): Promise<MainCommit[] | null>
  /** commit 是不是 ref 的祖先（或同一個） */
  isAncestor?(companyId: string, commit: string, ref: string): Promise<boolean>
  /** base..tip 改了哪些檔案 */
  changedFiles?(companyId: string, base: string, tip: string): Promise<string[]>
  /** 把這些路徑還原成 HEAD 的樣子（不在 HEAD 裡的刪掉）；不會碰 .worktrees/ 與 .git/ */
  restorePaths?(
    companyId: string,
    workdir: string | null,
    paths: readonly string[],
  ): Promise<{ restored: string[]; failed: string[] }>
  /** 把工作樹的分支退回 commit（git reset --keep：沒 commit 的改動留著）；回錯誤原因或 null */
  resetKeep?(companyId: string, workdir: string | null, commit: string): Promise<string | null>
  /** 把主線的 .git/config、hooks 還原成 before；回被還原的檔名 */
  restoreGitFiles?(companyId: string, before: Record<string, string>): Promise<string[]>
  /* ─── 合併衝突與專案骨架（沒實作的話流程引擎就不做這些事） ─── */
  /** main 上有沒有專案（除了 docs/、verification/、prototype/、skills/ 與點開頭以外的追蹤檔案） */
  hasProject?(companyId: string): Promise<boolean>
  /** 在工作項目的 worktree 裡把 main 併進工作分支（平台自己跑 git merge main） */
  updateFromMain?(companyId: string, wt: WorkItemWorktree): Promise<SyncResult>
  /** 工作樹有沒有還沒結束的合併：沒有回 null；有回還沒解的檔案（空 = 都解了但還沒 commit） */
  mergeInProgress?(companyId: string, workdir: string | null): Promise<string[] | null>
  /** 這些檔案在 HEAD 裡還留著衝突標記的 */
  conflictMarkers?(
    companyId: string,
    workdir: string | null,
    files: readonly string[],
  ): Promise<string[]>
  /** 放棄進行中的合併（git merge --abort：工作樹回到合併前）；回錯誤原因或 null */
  abortMerge?(companyId: string, workdir: string | null): Promise<string | null>
  /**
   * 測試用（PAO_TEST_FAULTS，server/src/testFaults.ts）：在 main 上對這個工作分支改過的同一段加一行、commit，
   * 讓接下來「把 main 併進工作分支」真的衝突。沒開測試注入時流程引擎不會呼叫
   */
  injectMainConflict?(
    companyId: string,
    wt: WorkItemWorktree,
    opts: { file?: string; line: string },
  ): Promise<InjectConflictResult>
}

export type InjectConflictResult =
  | { ok: true; commit: string; file: string; mode: 'same-lines' | 'add-add' }
  | { ok: false; reason: string }

/** 注入的那一行用哪種註解寫法（看副檔名；不認得的當成 //） */
export function commentLineFor(file: string, text: string): string {
  const ext = posix.extname(file).toLowerCase()
  if (['.py', '.sh', '.rb', '.yml', '.yaml', '.toml', '.sql'].includes(ext)) {
    return ext === '.sql' ? `-- ${text}` : `# ${text}`
  }
  if (['.md', '.html', '.htm', '.vue', '.xml', '.svg'].includes(ext)) return `<!-- ${text} -->`
  if (ext === '.css') return `/* ${text} */`
  if (ext === '.txt') return text
  return `// ${text}`
}

const INJECTABLE_EXT = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.vue',
  '.py',
  '.sh',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.css',
  '.html',
  '.sql',
  '.txt',
])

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
      let mainHead = main
      if (main.code !== 0 && this.o.initRepoIfMissing) {
        const err = await this.initRepo(companyId)
        if (err) return { ok: false as const, error: err }
        mainHead = await this.git(companyId, [
          'rev-parse',
          '--verify',
          '--quiet',
          'refs/heads/main',
        ])
      }
      if (mainHead.code !== 0) {
        return {
          ok: false as const,
          error: '工作區沒有 main 分支（公司工作區的 git 倉庫沒有初始化？）',
        }
      }
      const base = mainHead.stdout.trim()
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
   * 把工作目錄（null = 主線工作樹，必須在 main 上）裡的 docs/、verification/、prototype/ commit 起來
   * （設計師不能跑 git，原型只有平台能 commit；沒 commit 的話 worktree 移除時原型就不見了）。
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

  /* ───────── #95 平台檢查主線工作樹有沒有被動到 ───────── */

  private hostDir(companyId: string, workdir: string | null): string {
    return workdir
      ? join(this.o.hostWorkspaceDir(companyId), workdir)
      : this.o.hostWorkspaceDir(companyId)
  }

  /** 工作區還不是 git 倉庫：初始化 main＋一個空的初始提交（只給主機上跑 git 的模式用） */
  private async initRepo(companyId: string): Promise<string | null> {
    await mkdir(this.o.hostWorkspaceDir(companyId), { recursive: true })
    if (!existsSync(join(this.o.hostWorkspaceDir(companyId), '.git'))) {
      const init = await this.git(companyId, ['init', '-q', '-b', 'main'])
      if (init.code !== 0) {
        return `git init 失敗：${(init.stderr || init.stdout).trim().slice(0, 300)}`
      }
    }
    const c = await this.git(companyId, [
      ...PLATFORM_IDENTITY,
      'commit',
      '-q',
      '--allow-empty',
      '--no-verify',
      '-m',
      '初始化：公司工作區',
    ])
    return c.code === 0 ? null : `建立初始提交失敗：${(c.stderr || c.stdout).trim().slice(0, 300)}`
  }

  captureState(companyId: string, workdir: string | null): Promise<TreeState | null> {
    return this.serial(companyId, async () => {
      const dir = this.hostDir(companyId, workdir)
      if (!existsSync(join(dir, '.git'))) return null
      const head = await this.git(companyId, ['rev-parse', '--verify', '--quiet', 'HEAD'], workdir)
      const st = await this.git(
        companyId,
        // --no-optional-locks：不寫 index，不會擋到審查同時在主線工作樹的 git merge
        ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
        workdir,
      )
      if (st.code !== 0) return null
      const dirty: Record<string, string> = {}
      const parts = st.stdout.split('\0')
      for (let i = 0; i < parts.length; i++) {
        const e = parts[i]!
        if (e.length < 4) continue
        const xy = e.slice(0, 2)
        const path = e.slice(3)
        // 改名／複製：下一段是原本的路徑
        if (xy[0] === 'R' || xy[0] === 'C') i += 1
        if (isProtectedPath(path)) continue
        dirty[path] = `${xy}:${await contentHash(join(dir, path))}`
      }
      let gitFiles: Record<string, string> | null = null
      if (!workdir) {
        gitFiles = {}
        const gitDir = join(dir, '.git')
        const cfg = await readFile(join(gitDir, 'config'), 'utf8').catch(() => null)
        if (cfg !== null) gitFiles.config = cfg
        const hooks = await readdir(join(gitDir, 'hooks')).catch(() => [] as string[])
        for (const h of hooks.sort()) {
          if (h.endsWith('.sample')) continue
          const body = await readFile(join(gitDir, 'hooks', h), 'utf8').catch(() => null)
          if (body !== null) gitFiles[`hooks/${h}`] = body
        }
      }
      return { head: head.code === 0 ? head.stdout.trim() : null, dirty, gitFiles }
    })
  }

  mainCommitsSince(companyId: string, from: string): Promise<MainCommit[] | null> {
    return this.serial(companyId, async () => {
      const anc = await this.git(companyId, ['merge-base', '--is-ancestor', from, 'main'])
      if (anc.code !== 0) return null
      const r = await this.git(companyId, [
        'rev-list',
        '--first-parent',
        '--parents',
        '--reverse',
        `${from}..main`,
      ])
      if (r.code !== 0) return null
      return r.stdout
        .split(/\r?\n/)
        .map((l) => l.trim().split(/\s+/))
        .filter((x) => x[0])
        .map(([commit, ...parents]) => ({ commit: commit!, parents }))
    })
  }

  isAncestor(companyId: string, commit: string, ref: string): Promise<boolean> {
    return this.serial(
      companyId,
      async () =>
        (await this.git(companyId, ['merge-base', '--is-ancestor', commit, ref])).code === 0,
    )
  }

  changedFiles(companyId: string, base: string, tip: string): Promise<string[]> {
    return this.serial(companyId, async () => {
      const r = await this.git(companyId, ['diff', '--name-only', '-z', base, tip])
      return r.code === 0 ? r.stdout.split('\0').filter((x) => x !== '') : []
    })
  }

  restorePaths(
    companyId: string,
    workdir: string | null,
    paths: readonly string[],
  ): Promise<{ restored: string[]; failed: string[] }> {
    return this.serial(companyId, async () => {
      const dir = this.hostDir(companyId, workdir)
      const restored: string[] = []
      const failed: string[] = []
      for (const raw of paths) {
        const path = posix.normalize(raw.replace(/\\/g, '/'))
        // 絕對不動 .worktrees/、.git/，也不跳出工作樹
        if (path.startsWith('..') || posix.isAbsolute(path) || isProtectedPath(path)) {
          failed.push(raw)
          continue
        }
        const tracked =
          (await this.git(companyId, ['cat-file', '-e', `HEAD:${path}`], workdir)).code === 0
        if (tracked) {
          const r = await this.git(companyId, ['checkout', '-q', 'HEAD', '--', path], workdir)
          ;(r.code === 0 ? restored : failed).push(path)
          continue
        }
        // 不在 HEAD 裡：從 index 拿掉（如果被 add 了）再刪檔
        await this.git(companyId, ['rm', '-q', '--cached', '--ignore-unmatch', '--', path], workdir)
        try {
          await rm(join(dir, path), { recursive: true, force: true })
          restored.push(path)
        } catch {
          failed.push(path)
        }
      }
      return { restored, failed }
    })
  }

  resetKeep(companyId: string, workdir: string | null, commit: string): Promise<string | null> {
    return this.serial(companyId, async () => {
      const r = await this.git(companyId, ['reset', '-q', '--keep', commit], workdir)
      return r.code === 0 ? null : (r.stderr || r.stdout).trim().slice(0, 300)
    })
  }

  restoreGitFiles(companyId: string, before: Record<string, string>): Promise<string[]> {
    return this.serial(companyId, async () => {
      const gitDir = join(this.o.hostWorkspaceDir(companyId), '.git')
      const changed: string[] = []
      const cur = await readFile(join(gitDir, 'config'), 'utf8').catch(() => null)
      if (before.config !== undefined && cur !== before.config) {
        await writeFile(join(gitDir, 'config'), before.config)
        changed.push('config')
      }
      const hooks = await readdir(join(gitDir, 'hooks')).catch(() => [] as string[])
      for (const h of hooks) {
        if (h.endsWith('.sample')) continue
        const key = `hooks/${h}`
        const body = await readFile(join(gitDir, 'hooks', h), 'utf8').catch(() => null)
        if (before[key] === undefined) {
          await rm(join(gitDir, 'hooks', h), { force: true })
          changed.push(key)
        } else if (body !== before[key]) {
          await writeFile(join(gitDir, 'hooks', h), before[key])
          changed.push(key)
        }
      }
      for (const key of Object.keys(before)) {
        if (!key.startsWith('hooks/') || existsSync(join(gitDir, key))) continue
        await mkdir(join(gitDir, 'hooks'), { recursive: true })
        await writeFile(join(gitDir, key), before[key]!)
        changed.push(key)
      }
      return changed
    })
  }

  /* ───────── 合併衝突與專案骨架 ───────── */

  hasProject(companyId: string): Promise<boolean> {
    return this.serial(companyId, async () => {
      if (!existsSync(join(this.o.hostWorkspaceDir(companyId), '.git'))) return false
      const r = await this.git(companyId, ['ls-tree', '-r', '--name-only', '-z', 'main'])
      if (r.code !== 0) return false
      return r.stdout.split('\0').some((p) => p !== '' && isProjectPath(p))
    })
  }

  private async unmerged(companyId: string, workdir: string | null): Promise<string[]> {
    const r = await this.git(companyId, ['diff', '--name-only', '--diff-filter=U', '-z'], workdir)
    return r.code === 0 ? [...new Set(r.stdout.split('\0').filter((x) => x !== ''))] : []
  }

  mergeInProgress(companyId: string, workdir: string | null): Promise<string[] | null> {
    return this.serial(companyId, async () => {
      if (!existsSync(this.hostDir(companyId, workdir))) return null
      const head = await this.git(
        companyId,
        ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'],
        workdir,
      )
      if (head.code !== 0) return null
      return this.unmerged(companyId, workdir)
    })
  }

  conflictMarkers(
    companyId: string,
    workdir: string | null,
    files: readonly string[],
  ): Promise<string[]> {
    return this.serial(companyId, async () => {
      if (files.length === 0) return []
      const r = await this.git(
        companyId,
        ['grep', '-I', '-l', '-z', '-E', '-e', '^(<<<<<<<|>>>>>>>)( |$)', 'HEAD', '--', ...files],
        workdir,
      )
      if (r.code !== 0) return []
      return r.stdout
        .split('\0')
        .filter((x) => x !== '')
        .map((x) => x.replace(/^HEAD:/, ''))
    })
  }

  abortMerge(companyId: string, workdir: string | null): Promise<string | null> {
    return this.serial(companyId, async () => {
      const r = await this.git(companyId, ['merge', '--abort'], workdir)
      return r.code === 0 ? null : (r.stderr || r.stdout).trim().slice(0, 300)
    })
  }

  updateFromMain(companyId: string, wt: WorkItemWorktree): Promise<SyncResult> {
    return this.serial<SyncResult>(companyId, async () => {
      const dir = wt.path
      if (!existsSync(join(this.hostDir(companyId, dir), '.git'))) {
        return { kind: 'error', error: `找不到工作項目的 worktree（${dir}）` }
      }
      // 上一次的合併還沒結束（衝突沒解完、或解了沒 commit）：不能再合併
      const pending = await this.git(
        companyId,
        ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'],
        dir,
      )
      if (pending.code === 0) {
        return { kind: 'conflict', files: await this.unmerged(companyId, dir), pending: true }
      }
      const anc = await this.git(companyId, ['merge-base', '--is-ancestor', 'main', 'HEAD'], dir)
      if (anc.code === 0) return { kind: 'up-to-date' }
      if (anc.code !== 1) {
        return { kind: 'error', error: (anc.stderr || anc.stdout).trim().slice(0, 300) }
      }
      // 工作分支已經整個在 main 上（審查合併過了，例如合併之後交付格式不對而重做）：沒有東西要併，
      // 不要再做一個合併 commit、也不用重新驗證
      const merged = await this.git(companyId, ['merge-base', '--is-ancestor', 'HEAD', 'main'], dir)
      if (merged.code === 0) return { kind: 'up-to-date' }
      // main 在分岔之後改了哪些檔案
      const diff = await this.git(companyId, ['diff', '--name-only', '-z', 'HEAD...main'], dir)
      const files = diff.code === 0 ? diff.stdout.split('\0').filter((x) => x !== '') : []
      // 這個工作分支自己改了哪些檔案（只有文件、原型這類：main 的程式怎麼變都不影響它，不用重新驗證）
      const own = await this.git(companyId, ['diff', '--name-only', '-z', 'main...HEAD'], dir)
      const ownFiles = own.code === 0 ? own.stdout.split('\0').filter((x) => x !== '') : []
      const ownDocsOnly = own.code === 0 && ownFiles.length > 0 && ownFiles.every(isDocsOnlyPath)
      // 兩邊都只改測試檔（加上文件類）、而且沒有改到同一個檔案：main 多的是別的工作項目的測試，
      // 不會改變這個分支驗過的程式；整套測試合起來的結果由整體驗收的完整測試看。不重新驗證——
      // 不然 N 個平行的「補測試」工作項目，每合併一個其他的就全部重驗一次
      const mainCode = files.filter((f) => !isDocsOnlyPath(f))
      const ownCode = ownFiles.filter((f) => !isDocsOnlyPath(f))
      const testsOnly =
        diff.code === 0 &&
        own.code === 0 &&
        mainCode.length > 0 &&
        ownCode.length > 0 &&
        mainCode.every(isTestPath) &&
        ownCode.every(isTestPath) &&
        !mainCode.some((f) => ownCode.includes(f))
      const merge = await this.git(
        companyId,
        [
          ...PLATFORM_IDENTITY,
          'merge',
          '--no-ff',
          '--no-edit',
          '--no-verify',
          '-m',
          `合併：把 main 的最新進度併進 ${wt.branch}（平台）`,
          'main',
        ],
        dir,
      )
      if (merge.code === 0) {
        const head = await this.git(companyId, ['rev-parse', 'HEAD'], dir)
        return {
          kind: 'merged',
          commit: head.stdout.trim(),
          // 看不出 main 改了什麼（diff 失敗）才保守地當成程式變了；
          // main 多的 commit 沒有改到任何檔案（例如內容一樣的合併 commit）不算
          codeChanged: !ownDocsOnly && !testsOnly && (diff.code !== 0 || mainCode.length > 0),
          files,
          ...(testsOnly ? { testsOnly: true } : {}),
        }
      }
      const conflicts = await this.unmerged(companyId, dir)
      if (conflicts.length > 0) return { kind: 'conflict', files: conflicts, pending: false }
      // 不是衝突（例如沒 commit 的改動會被蓋掉）：還原，回報原因
      await this.git(companyId, ['merge', '--abort'], dir)
      return { kind: 'error', error: (merge.stderr || merge.stdout).trim().slice(0, 300) }
    })
  }

  injectMainConflict(
    companyId: string,
    wt: WorkItemWorktree,
    opts: { file?: string; line: string },
  ): Promise<InjectConflictResult> {
    return this.serial<InjectConflictResult>(companyId, async () => {
      const fail = (reason: string): InjectConflictResult => ({ ok: false, reason })
      const head = await this.git(companyId, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
      if (head.code !== 0 || head.stdout.trim() !== 'main') return fail('主線工作樹不在 main')
      const merging = await this.git(companyId, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])
      if (merging.code === 0) return fail('主線工作樹有合併還沒結束')
      const base = await this.git(companyId, ['merge-base', 'main', wt.branch])
      if (base.code !== 0) return fail(`找不到 main 與 ${wt.branch} 的分岔點`)
      const baseCommit = base.stdout.trim()
      const own = await this.git(companyId, [
        'diff',
        '--name-only',
        '-z',
        `${baseCommit}..${wt.branch}`,
      ])
      const ownFiles = own.code === 0 ? own.stdout.split('\0').filter((x) => x !== '') : []
      const candidates = opts.file
        ? ownFiles.filter((f) => f === opts.file)
        : [
            // 先挑不是測試的程式檔，再挑測試檔
            ...ownFiles.filter((f) => !isTestPath(f)),
            ...ownFiles.filter((f) => isTestPath(f)),
          ].filter((f) => !isDocsOnlyPath(f) && INJECTABLE_EXT.has(posix.extname(f).toLowerCase()))
      if (candidates.length === 0) {
        return fail(
          opts.file
            ? `工作分支 ${wt.branch} 沒有改 ${opts.file}`
            : `工作分支 ${wt.branch} 沒有改到可以加一行的程式檔`,
        )
      }
      const skipped: string[] = []
      for (const file of candidates) {
        const host = join(this.o.hostWorkspaceDir(companyId), file)
        const dirty = await this.git(companyId, ['status', '--porcelain', '--', file])
        if (dirty.code !== 0 || dirty.stdout.trim() !== '') {
          skipped.push(`${file}（主線工作樹裡有沒 commit 的改動）`)
          continue
        }
        const inBase = (await this.git(companyId, ['cat-file', '-e', `${baseCommit}:${file}`])).code
        const inMain = (await this.git(companyId, ['cat-file', '-e', `main:${file}`])).code
        const line = commentLineFor(file, opts.line)
        let mode: 'same-lines' | 'add-add'
        if (inBase !== 0 && inMain !== 0) {
          // 工作分支新加的檔案：main 也加一個同名、內容不同的檔案（兩邊都新增）
          await mkdir(dirname(host), { recursive: true })
          await writeFile(host, `${line}\n`)
          mode = 'add-add'
        } else if (inBase === 0 && inMain === 0) {
          // main 這邊在分岔之後沒動過這個檔案，行號才對得上
          const same = await this.git(companyId, [
            'diff',
            '--quiet',
            baseCommit,
            'main',
            '--',
            file,
          ])
          if (same.code !== 0) {
            skipped.push(`${file}（main 在分岔之後也改過）`)
            continue
          }
          const diff = await this.git(companyId, [
            'diff',
            '-U0',
            `${baseCommit}..${wt.branch}`,
            '--',
            file,
          ])
          const m = /^@@ -(\d+)(?:,(\d+))? \+/m.exec(diff.stdout)
          if (diff.code !== 0 || !m) {
            skipped.push(`${file}（看不出工作分支改了哪幾行）`)
            continue
          }
          const start = Number(m[1])
          const count = m[2] === undefined ? 1 : Number(m[2])
          const cur = await readFile(host, 'utf8')
          const eol = cur.includes('\r\n') ? '\r\n' : '\n'
          const lines = cur.split(eol)
          if (count === 0) {
            // 工作分支在第 start 行後面加東西：main 也在同一個位置加一行
            lines.splice(Math.min(start, lines.length), 0, line)
          } else {
            // 工作分支改了第 start 行起的幾行：main 把第一行換成「注入的一行＋原本那一行」
            const i = Math.min(Math.max(start - 1, 0), Math.max(lines.length - 1, 0))
            lines.splice(i, 1, line, lines[i] ?? '')
          }
          await writeFile(host, lines.join(eol))
          mode = 'same-lines'
        } else {
          skipped.push(`${file}（main 與分岔點一邊有一邊沒有）`)
          continue
        }
        // 檔案權限：從主機寫進綁定掛載的檔案，在容器裡會變成可執行（實跑時注入的 commit 多了
        // 「100644 → 100755」）。所以 index 裡的權限照原本的設、commit 整個 index（不帶路徑，帶路徑會重讀工作樹的權限），
        // 最後把主機寫的那個檔刪掉、讓 git 在容器裡重新寫出來（權限與擁有者才會對）
        const tree = await this.git(companyId, ['ls-tree', 'main', '--', file])
        const executable = tree.stdout.trim().startsWith('100755')
        const restore = async (): Promise<void> => {
          await this.git(companyId, ['reset', '-q', '--', file])
          await rm(host, { force: true })
          if (inMain === 0) await this.git(companyId, ['checkout', '-q', 'HEAD', '--', file])
        }
        const add = await this.git(companyId, ['add', '--', file])
        if (add.code !== 0) {
          await restore()
          return fail(`git add 失敗：${(add.stderr || add.stdout).trim().slice(0, 300)}`)
        }
        await this.git(companyId, [
          'update-index',
          `--chmod=${executable ? '+' : '-'}x`,
          '--',
          file,
        ])
        const staged = await this.git(companyId, ['diff', '--cached', '--name-only', '-z'])
        const stagedFiles = staged.stdout.split('\0').filter((x) => x !== '')
        if (staged.code !== 0 || stagedFiles.length !== 1 || stagedFiles[0] !== file) {
          await restore()
          return fail(
            `主線工作樹的 index 裡有別的還沒 commit 的改動（${stagedFiles
              .filter((f) => f !== file)
              .slice(0, 5)
              .join('、')}），不注入`,
          )
        }
        const commit = await this.git(companyId, [
          ...PLATFORM_IDENTITY,
          'commit',
          '-q',
          '--no-verify',
          '-m',
          `測試注入：故意在 main 改 ${file}，製造合併衝突（PAO_TEST_FAULTS，不是真的工作）`,
        ])
        if (commit.code !== 0) {
          // 沒 commit 成功：把主線工作樹還原，不留下沒人負責的改動
          await restore()
          return fail(`git commit 失敗：${(commit.stderr || commit.stdout).trim().slice(0, 300)}`)
        }
        await rm(host, { force: true })
        await this.git(companyId, ['checkout', '-q', 'HEAD', '--', file])
        const now = await this.git(companyId, ['rev-parse', 'HEAD'])
        return { ok: true, commit: now.stdout.trim(), file, mode }
      }
      return fail(`找不到可以注入的檔案：${skipped.join('；')}`)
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

/** 平台還原時絕對不碰的路徑：其他工作項目的 worktree、git 自己的資料 */
export function isProtectedPath(path: string): boolean {
  const seg = path.replace(/\\/g, '/').split('/')
  return seg[0] === WORKTREES_DIR || seg.includes('.git')
}

async function contentHash(file: string): Promise<string> {
  try {
    const st = await stat(file)
    if (st.isDirectory()) return 'dir'
    return createHash('sha1')
      .update(await readFile(file))
      .digest('hex')
  } catch {
    return 'gone'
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
