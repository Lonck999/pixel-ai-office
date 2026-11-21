import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  COMPANY_TIMELINE_MAX,
  companySourceRequestSchema,
  describeAcceptance,
  describeBaseline,
  formatPath,
  isSafeBranchName,
  parseRepoInput,
  prBranchName,
  pushPrRequestSchema,
} from '@pixel-ai-office/shared'
import type {
  CasePullRequest,
  CompanyEvent,
  CompanyRecord,
  CompanySource,
  FlowCase,
  GithubStatusResponse,
  PrPreviewCommit,
  PrPreviewFile,
  PrPreviewResponse,
  PushPrResponse,
  SecretFinding,
} from '@pixel-ai-office/shared'
import { z } from 'zod'
import { ServiceError } from '../companies/serviceError.ts'
import type { GithubSettings } from '../config.ts'
import type { CommandResult } from '../docker/commandRunner.ts'
import { bundleMainCommit, isPartialStatus } from '../exports/caseExport.ts'
import { SecretScanError, scanRangeForSecrets } from '../exports/secretScan.ts'
import { CASE_ID_PATTERN } from '../flow/caseStore.ts'
import type { GitRunner } from '../flow/workspaceGit.ts'

/**
 * 接手現有專案（看板 #100，docs/18_接手現有專案說明.md）。
 *
 * 匯入：平台（主機）用主機已經登入的 git 把來源倉庫的一個分支完整 clone 到暫存資料夾，打成 git bundle，
 *       在公司工作區 fetch 進來當 main。工作區的倉庫沒有 remote、沒有任何憑證。
 * 推回：平台把工作區的 main 打成 bundle，在主機的暫存 clone 裡 fetch 成新分支 `pao/<案件 id>-<標題>`，
 *       只推這個新分支（不推目標分支、不強制推），再用 gh 開 PR。推之前只掃「新的 commit」有沒有機密。
 *
 * 憑證只在主機：git／gh 都是平台自己的程序跑的，agent 與公司容器拿不到（它們的環境變數也拿掉了 GitHub 的 token）。
 */

/** 在主機上執行指令（git、gh）；測試可以換成假的 */
export type HostRunner = (
  command: string,
  args: readonly string[],
  options?: { cwd?: string; timeoutMs?: number },
) => Promise<CommandResult>

/** 真的執行：不經過 shell；git 不准跳出來問帳號密碼（沒有憑證就直接失敗） */
export const hostExecRunner: HostRunner = (command, args, options = {}) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        windowsHide: true,
        maxBuffer: 20 * 1024 * 1024,
        timeout: options.timeoutMs ?? 120_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      },
      (error, stdout, stderr) => {
        let code = 0
        if (error) {
          const c = (error as NodeJS.ErrnoException & { code?: unknown }).code
          code = typeof c === 'number' ? c : 127
          if (typeof c === 'string' && !stderr) stderr = `${c}: ${error.message}`
        }
        resolve({ code, stdout: String(stdout), stderr: String(stderr) })
      },
    )
  })

/** 把訊息裡可能夾帶的憑證遮掉：網址裡的帳號密碼、常見的 token 開頭 */
export function redactSecrets(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1***@')
    .replace(/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]{8,}/g, '***')
    .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}/g, '***')
}

const IMPORT_STAGING = 'pao-import'
const PUSH_STAGING = 'pao-export'
const MAX_PREVIEW_COMMITS = 200
const MAX_PREVIEW_FILES = 500
const MAX_FINDINGS = 200
const CLONE_TIMEOUT_MS = 15 * 60_000

/** 匯入的第一步（主機上 clone 好、還沒放進工作區）的結果 */
export interface PreparedImport {
  tmpDir: string
  bundleFile: string
  source: CompanySource
}

export interface ProjectSourceOptions {
  settings: GithubSettings
  dataDir: string
  /** 主機上跑 git／gh */
  host?: HostRunner
  /**
   * 在公司工作區跑 git（公司容器裡或主機上）；null = 這個模式沒有工作區的 git
   * （沒開 Docker、也沒設 PAO_WORKSPACE_GIT=host），不能匯入
   */
  workspaceGit: GitRunner | null
  hostWorkspaceDir: (companyId: string) => string
  /** true = 工作區的 git 在主機上跑（還不是倉庫時由這裡 git init）；false = 在公司容器裡（平台開公司時已經初始化） */
  hostGitMode: boolean
  /** 找案件；找不到丟 ServiceError 404 */
  getCase?: (caseId: string) => FlowCase
  /** 把 PR 記到案件上、寫案件時間軸 */
  recordPullRequest?: (caseId: string, pr: CasePullRequest, message: string) => Promise<unknown>
  /** 案件時間軸記一筆（被擋下、失敗） */
  noteCase?: (caseId: string, type: string, message: string) => Promise<unknown>
  /** 讀寫公司狀態（來源、公司時間軸） */
  companies?: {
    get(id: string): Promise<CompanyRecord | null>
    save(record: CompanyRecord): Promise<void>
  }
  now?: () => Date
  log?: (level: 'info' | 'warn' | 'error', message: string, data?: object) => void
}

const zhTW = z.locales.zhTW()

function tail(r: CommandResult): string {
  return redactSecrets((r.stderr || r.stdout).trim()).slice(-400)
}

export class ProjectSourceService {
  private readonly o: ProjectSourceOptions
  private readonly host: HostRunner
  private readonly now: () => Date
  private readonly log: NonNullable<ProjectSourceOptions['log']>
  private readonly chains = new Map<string, Promise<unknown>>()
  private seq = 0

  constructor(options: ProjectSourceOptions) {
    this.o = options
    this.host = options.host ?? hostExecRunner
    this.now = options.now ?? (() => new Date())
    this.log = options.log ?? (() => {})
  }

  /** 流程引擎建好之後接上（index.ts：公司服務要先有這個服務，流程引擎又比公司服務晚建） */
  attachCases(hooks: Pick<ProjectSourceOptions, 'getCase' | 'recordPullRequest' | 'noteCase'>) {
    Object.assign(this.o, hooks)
  }

  attachCompanies(companies: NonNullable<ProjectSourceOptions['companies']>) {
    this.o.companies = companies
  }

  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    this.chains.set(
      key,
      next.catch(() => undefined),
    )
    return next
  }

  /* ───────── 允許清單 ───────── */

  get enabled(): boolean {
    return this.o.settings.allowedOwners.length > 0
  }

  status(): GithubStatusResponse {
    const enabled = this.enabled
    return {
      enabled,
      allowedOwners: [...this.o.settings.allowedOwners],
      reason: enabled
        ? this.o.workspaceGit
          ? null
          : '這個模式沒有公司工作區的 git（沒開 Docker、也沒設 PAO_WORKSPACE_GIT=host），不能匯入'
        : '「接手現有專案」沒有開：主機的 PAO_GITHUB_ALLOWED_OWNERS 是空的。要用的話在 .env 寫上允許的 GitHub 帳號或組織（逗號分隔）再重開平台',
    }
  }

  /** 功能沒開、或這個 owner 不在允許清單 → 403 */
  assertAllowed(owner: string): void {
    if (!this.enabled) {
      throw new ServiceError(
        403,
        'GITHUB_DISABLED',
        '「接手現有專案」沒有開：主機的 PAO_GITHUB_ALLOWED_OWNERS 是空的，不能匯入也不能推回。要用的話在 .env 寫上允許的 GitHub 帳號或組織再重開平台',
      )
    }
    if (!this.o.settings.allowedOwners.includes(owner.toLowerCase())) {
      throw new ServiceError(
        403,
        'GITHUB_OWNER_NOT_ALLOWED',
        `「${owner}」不在允許清單（PAO_GITHUB_ALLOWED_OWNERS）裡，不能匯入也不能推回`,
      )
    }
  }

  private remoteUrl(slug: string): string {
    return `${this.o.settings.remoteBase}${slug}.git`
  }

  private isRealGithub(): boolean {
    return /^https:\/\/github\.com\//i.test(this.o.settings.remoteBase)
  }

  private gh(args: readonly string[], cwd?: string): Promise<CommandResult> {
    const bin = this.o.settings.ghBin
    const opts = { ...(cwd ? { cwd } : {}), timeoutMs: 120_000 }
    // 測試用的假 gh 是一支 node 腳本
    if (/\.(m|c)?js$/i.test(bin)) return this.host(process.execPath, [bin, ...args], opts)
    return this.host(bin, args, opts)
  }

  private hostGit(args: readonly string[], cwd?: string, timeoutMs = 120_000) {
    return this.host('git', args, { ...(cwd ? { cwd } : {}), timeoutMs })
  }

  private wsGit(companyId: string, args: readonly string[]): Promise<CommandResult> {
    const run = this.o.workspaceGit
    if (!run) {
      throw new ServiceError(
        409,
        'WORKSPACE_GIT_UNAVAILABLE',
        '這個模式沒有公司工作區的 git（沒開 Docker、也沒設 PAO_WORKSPACE_GIT=host）',
      )
    }
    return run(companyId, ['-c', 'safe.directory=*', ...args], null)
  }

  private async tmpDir(prefix: string): Promise<string> {
    this.seq += 1
    const dir = join(
      this.o.dataDir,
      'tmp',
      `${prefix}-${this.now().getTime().toString(36)}-${process.pid}-${this.seq}`,
    )
    await mkdir(dir, { recursive: true })
    return dir
  }

  /** 把 git 的錯誤訊息翻成使用者看得懂的原因（不含網址、不含憑證） */
  private explainRemoteError(what: string, slug: string, r: CommandResult): ServiceError {
    const msg = (r.stderr || r.stdout).toLowerCase()
    if (/timed out|etimedout|sigterm|killed/.test(msg)) {
      return new ServiceError(
        409,
        'GITHUB_TIMEOUT',
        `${what}太久沒有完成（倉庫太大或網路太慢），已經停下來`,
      )
    }
    if (
      /repository not found|does not appear to be a git repository|not found|no such file or directory|does not exist/.test(
        msg,
      ) &&
      !/remote branch|couldn't find remote ref/.test(msg)
    ) {
      return new ServiceError(
        404,
        'GITHUB_REPO_NOT_FOUND',
        `找不到倉庫「${slug}」，或主機登入的帳號看不到它（名稱打錯、或沒有權限）`,
      )
    }
    if (
      /authentication failed|could not read username|permission denied|403|access denied|terminal prompts disabled|invalid credentials/.test(
        msg,
      )
    ) {
      return new ServiceError(
        403,
        'GITHUB_NO_ACCESS',
        `主機登入的帳號沒有權限存取「${slug}」（先在主機上 gh auth login，或確認帳號有這個倉庫的權限）`,
      )
    }
    return new ServiceError(409, 'GITHUB_GIT_FAILED', `${what}失敗：${tail(r)}`)
  }

  /* ───────── 匯入 ───────── */

  /** 檢查開公司時填的來源（格式、允許清單）；回整理好的 owner/name 與分支 */
  parseRequest(input: unknown): { slug: string; owner: string; branch: string | null } {
    const parsed = companySourceRequestSchema.safeParse(input, { error: zhTW.localeError })
    if (!parsed.success) {
      throw new ServiceError(
        400,
        'INVALID_REQUEST',
        '來源倉庫的資料不對',
        parsed.error.issues.map((i) => ({ path: formatPath(i.path), message: i.message })),
      )
    }
    const repo = parseRepoInput(parsed.data.repo)
    if (!repo.ok) throw new ServiceError(400, 'INVALID_REPO', repo.error)
    this.assertAllowed(repo.owner)
    const branch = parsed.data.branch && parsed.data.branch !== '' ? parsed.data.branch : null
    return { slug: repo.slug, owner: repo.owner, branch }
  }

  /**
   * 第一步（主機上）：確認倉庫與分支都在、大小沒有超過上限，完整 clone 那一個分支到暫存資料夾，打成 bundle。
   * 這一步不碰公司的任何資料夾；失敗就什麼都沒留下。用完呼叫 discard()
   */
  async prepareImport(input: unknown): Promise<PreparedImport> {
    const { slug, branch: wanted } = this.parseRequest(input)
    if (!this.o.workspaceGit) {
      throw new ServiceError(
        409,
        'WORKSPACE_GIT_UNAVAILABLE',
        '這個模式沒有公司工作區的 git（沒開 Docker、也沒設 PAO_WORKSPACE_GIT=host），不能匯入現有專案',
      )
    }
    const url = this.remoteUrl(slug)
    const { maxFiles, maxSizeMb } = this.o.settings
    // 真的 GitHub：先問大小（KB），太大就不用 clone 了；問不到不擋（clone 會給真正的錯誤）
    if (this.isRealGithub()) {
      const size = await this.gh(['api', `repos/${slug}`, '--jq', '.size'])
      const kb = size.code === 0 ? Number(size.stdout.trim()) : NaN
      if (Number.isFinite(kb) && kb > maxSizeMb * 1024) {
        throw new ServiceError(
          413,
          'IMPORT_TOO_LARGE',
          `倉庫「${slug}」太大（GitHub 回報約 ${Math.round(kb / 1024)} MB，上限 ${maxSizeMb} MB），沒有匯入。上限可以用 PAO_IMPORT_MAX_MB 改`,
        )
      }
    }
    const remote = await this.hostGit(['ls-remote', '--symref', url, 'HEAD'])
    if (remote.code !== 0) throw this.explainRemoteError('讀取來源倉庫', slug, remote)
    const sym = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(remote.stdout)
    const defaultBranch = sym?.[1] ?? null
    const branch = wanted ?? defaultBranch
    if (!branch) {
      throw new ServiceError(
        409,
        'IMPORT_NO_DEFAULT_BRANCH',
        `倉庫「${slug}」看不出預設分支（是空的倉庫嗎？），請指定分支`,
      )
    }
    if (!isSafeBranchName(branch)) {
      throw new ServiceError(400, 'INVALID_BRANCH', `分支名稱「${branch}」平台不接受`)
    }
    const heads = await this.hostGit(['ls-remote', '--heads', url, `refs/heads/${branch}`])
    if (heads.code !== 0) throw this.explainRemoteError('讀取來源倉庫的分支', slug, heads)
    if (heads.stdout.trim() === '') {
      throw new ServiceError(404, 'IMPORT_BRANCH_NOT_FOUND', `倉庫「${slug}」沒有分支「${branch}」`)
    }
    const tmpDir = await this.tmpDir('import')
    try {
      const repoDir = join(tmpDir, 'src')
      // 完整歷史（不能淺層：之後要推回去、要能跟來源的歷史接上）；只拿這一個分支、不拿 tag
      const clone = await this.hostGit(
        ['clone', '--quiet', '--single-branch', '--branch', branch, '--no-tags', url, repoDir],
        undefined,
        CLONE_TIMEOUT_MS,
      )
      if (clone.code !== 0) throw this.explainRemoteError('複製來源倉庫', slug, clone)
      const head = await this.hostGit(['rev-parse', '--verify', 'HEAD^{commit}'], repoDir)
      const baseCommit = head.stdout.trim()
      if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(baseCommit)) {
        throw new ServiceError(409, 'GITHUB_GIT_FAILED', `讀不到分支「${branch}」的 commit`)
      }
      const files = await this.hostGit(['ls-tree', '-r', '--name-only', '-z', 'HEAD'], repoDir)
      const fileCount =
        files.code === 0 ? files.stdout.split('\0').filter((x) => x !== '').length : 0
      if (fileCount > maxFiles) {
        throw new ServiceError(
          413,
          'IMPORT_TOO_LARGE',
          `倉庫「${slug}」的分支「${branch}」有 ${fileCount} 個檔案，超過上限 ${maxFiles} 個，沒有匯入。上限可以用 PAO_IMPORT_MAX_FILES 改`,
        )
      }
      const bytes = await dirSize(join(repoDir, '.git'))
      if (bytes > maxSizeMb * 1024 * 1024) {
        throw new ServiceError(
          413,
          'IMPORT_TOO_LARGE',
          `倉庫「${slug}」的歷史有 ${Math.round(bytes / 1024 / 1024)} MB，超過上限 ${maxSizeMb} MB，沒有匯入。上限可以用 PAO_IMPORT_MAX_MB 改`,
        )
      }
      const count = await this.hostGit(['rev-list', '--count', 'HEAD'], repoDir)
      const bundleFile = join(tmpDir, 'import.bundle')
      const bundle = await this.hostGit(
        ['bundle', 'create', bundleFile, `refs/heads/${branch}`],
        repoDir,
        CLONE_TIMEOUT_MS,
      )
      if (bundle.code !== 0) {
        throw new ServiceError(409, 'GITHUB_GIT_FAILED', `打包來源倉庫失敗：${tail(bundle)}`)
      }
      // clone 出來的資料夾用完就刪（裡面的 .git/config 有 remote 的網址）
      await rm(repoDir, { recursive: true, force: true }).catch(() => undefined)
      return {
        tmpDir,
        bundleFile,
        source: {
          provider: 'github',
          repo: slug,
          baseBranch: branch,
          baseCommit,
          defaultBranch: defaultBranch ?? branch,
          importedAt: this.now().toISOString(),
          fileCount,
          commitCount: Number(count.stdout.trim()) || 0,
        },
      }
    } catch (err) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }
  }

  async discard(prepared: PreparedImport): Promise<void> {
    await rm(prepared.tmpDir, { recursive: true, force: true }).catch(() => undefined)
  }

  /**
   * 第二步：把 bundle 放進公司工作區當 main。工作區的倉庫不設任何 remote；做完檢查 .git/config
   * 沒有 remote、網址、憑證設定，有就當成失敗。
   */
  async seedWorkspace(companyId: string, prepared: PreparedImport): Promise<void> {
    const ws = this.o.hostWorkspaceDir(companyId)
    const { source } = prepared
    await mkdir(ws, { recursive: true })
    const fail = (what: string, r: CommandResult): never => {
      throw new ServiceError(409, 'IMPORT_SEED_FAILED', `${what}失敗：${tail(r)}`)
    }
    if (!existsSync(join(ws, '.git'))) {
      if (!this.o.hostGitMode) {
        throw new ServiceError(
          409,
          'IMPORT_SEED_FAILED',
          '公司容器裡的工作區還沒有初始化成 git 倉庫（容器有啟動嗎？），沒辦法放進匯入的專案',
        )
      }
      const init = await this.wsGit(companyId, ['init', '-q', '-b', 'main'])
      if (init.code !== 0) fail('初始化工作區', init)
    }
    const staging = join(ws, '.git', IMPORT_STAGING)
    try {
      await mkdir(staging, { recursive: true })
      await chmod(staging, 0o777).catch(() => undefined)
      await copyFile(prepared.bundleFile, join(staging, 'import.bundle'))
      await chmod(join(staging, 'import.bundle'), 0o644).catch(() => undefined)
      // 從檔案 fetch：不會留下 remote 設定
      const fetch = await this.wsGit(companyId, [
        'fetch',
        '-q',
        '--no-tags',
        `.git/${IMPORT_STAGING}/import.bundle`,
        `refs/heads/${source.baseBranch}`,
      ])
      if (fetch.code !== 0) fail('把匯入的專案放進工作區', fetch)
      const reset = await this.wsGit(companyId, ['reset', '-q', '--hard', source.baseCommit])
      if (reset.code !== 0) fail('把工作區的 main 設成匯入的版本', reset)
      const head = await this.wsGit(companyId, ['rev-parse', '--verify', 'refs/heads/main'])
      if (head.code !== 0 || head.stdout.trim() !== source.baseCommit) {
        throw new ServiceError(
          409,
          'IMPORT_SEED_FAILED',
          '匯入之後工作區的 main 不是來源分支的 commit，匯入沒有完成',
        )
      }
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
      await rm(join(ws, '.git', 'FETCH_HEAD'), { force: true }).catch(() => undefined)
    }
    const problems = await workspaceCredentialProblems(ws)
    if (problems.length > 0) {
      throw new ServiceError(
        409,
        'IMPORT_SEED_FAILED',
        `匯入之後工作區的 git 設定不乾淨（${problems.join('、')}），匯入沒有完成`,
      )
    }
    this.log('info', '匯入現有專案完成', {
      companyId,
      repo: source.repo,
      branch: source.baseBranch,
      commit: source.baseCommit,
      files: source.fileCount,
    })
  }

  /* ───────── 公司時間軸 ───────── */

  async noteCompany(
    companyId: string,
    type: CompanyEvent['type'],
    text: string,
    caseId: string | null = null,
  ): Promise<void> {
    const store = this.o.companies
    if (!store) return
    try {
      const rec = await store.get(companyId)
      if (!rec) return
      rec.timeline = [
        ...rec.timeline,
        { at: this.now().toISOString(), type, text: text.slice(0, 4000), caseId },
      ].slice(-COMPANY_TIMELINE_MAX)
      await store.save(rec)
    } catch (err) {
      this.log('warn', `公司時間軸寫不進去：${String(err)}`)
    }
  }

  /* ───────── 推回：預覽 ───────── */

  private async context(caseId: string): Promise<{
    c: FlowCase
    source: CompanySource
    branch: string
  }> {
    if (!CASE_ID_PATTERN.test(caseId)) {
      throw new ServiceError(400, 'INVALID_CASE_ID', '案件 id 格式不對')
    }
    if (!this.o.getCase || !this.o.companies) {
      throw new ServiceError(409, 'PR_UNAVAILABLE', '平台沒有接上案件資料，不能推回')
    }
    const c = this.o.getCase(caseId)
    const rec = await this.o.companies.get(c.companyId)
    if (!rec?.source) {
      throw new ServiceError(
        409,
        'PR_NO_SOURCE',
        '這家公司不是從 GitHub 匯入的，沒有地方可以推回（要把成品拿出來請用「匯出成品」）',
      )
    }
    const owner = rec.source.repo.split('/')[0] ?? ''
    this.assertAllowed(owner)
    const branch = c.pullRequest?.branch ?? prBranchName(c.id, c.title)
    if (
      !isSafeBranchName(branch) ||
      !branch.startsWith('pao/') ||
      branch === rec.source.baseBranch ||
      branch === rec.source.defaultBranch
    ) {
      throw new ServiceError(409, 'PR_BAD_BRANCH', `算出來的分支名稱「${branch}」不能用`)
    }
    return { c, source: rec.source, branch }
  }

  /** 工作區 main 的 commit；順便確認匯入時的起點還在 main 的歷史上 */
  private async workspaceHead(companyId: string, source: CompanySource): Promise<string> {
    const ws = this.o.hostWorkspaceDir(companyId)
    if (!existsSync(join(ws, '.git'))) {
      throw new ServiceError(409, 'PR_NO_REPO', '這家公司的工作區不是 git 倉庫')
    }
    const head = await this.wsGit(companyId, [
      'rev-parse',
      '--verify',
      '--quiet',
      'refs/heads/main^{commit}',
    ])
    const commit = head.stdout.trim()
    if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(commit)) {
      throw new ServiceError(
        409,
        'PR_GIT_FAILED',
        `讀不到工作區的 main${head.stderr.trim() ? `（${tail(head)}）` : ''}`,
      )
    }
    const anc = await this.wsGit(companyId, [
      'merge-base',
      '--is-ancestor',
      source.baseCommit,
      commit,
    ])
    if (anc.code !== 0) {
      throw new ServiceError(
        409,
        'PR_HISTORY_MISMATCH',
        '工作區的 main 不是從匯入的那個 commit 接下去的（歷史被改寫了？），不能推回',
      )
    }
    return commit
  }

  private async scanNew(
    companyId: string,
    source: CompanySource,
    head: string,
  ): Promise<SecretFinding[]> {
    try {
      const r = await scanRangeForSecrets(
        (args) => this.wsGit(companyId, args),
        source.baseCommit,
        head,
      )
      return r.findings
    } catch (err) {
      if (err instanceof SecretScanError) {
        throw new ServiceError(409, 'PR_SCAN_FAILED', `機密掃描做不了，不能推回：${err.message}`)
      }
      throw err
    }
  }

  async preview(caseId: string): Promise<PrPreviewResponse> {
    const { c, source, branch } = await this.context(caseId)
    const head = await this.workspaceHead(c.companyId, source)
    const range = `${source.baseCommit}..${head}`
    const log = await this.wsGit(c.companyId, [
      '-c',
      'core.quotePath=false',
      'log',
      `--max-count=${MAX_PREVIEW_COMMITS + 1}`,
      '--format=%H%x1f%s%x1f%an%x1f%aI',
      range,
    ])
    if (log.code !== 0) {
      throw new ServiceError(409, 'PR_GIT_FAILED', `列出要推的 commit 失敗：${tail(log)}`)
    }
    const commits: PrPreviewCommit[] = log.stdout
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => {
        const [commit = '', subject = '', author = '', date = ''] = l.split('\x1f')
        return { commit, subject, author, date }
      })
    const diff = await this.wsGit(c.companyId, [
      '-c',
      'core.quotePath=false',
      'diff',
      '--name-status',
      '--no-renames',
      '-z',
      source.baseCommit,
      head,
    ])
    if (diff.code !== 0) {
      throw new ServiceError(409, 'PR_GIT_FAILED', `列出改動的檔案失敗：${tail(diff)}`)
    }
    const parts = diff.stdout.split('\0')
    const files: PrPreviewFile[] = []
    for (let i = 0; i + 1 < parts.length; i += 2) {
      files.push({ status: parts[i] ?? '', path: parts[i + 1] ?? '' })
    }
    const secretFindings = await this.scanNew(c.companyId, source, head)
    const partial = isPartialStatus(c.status)
    let reason: string | null = null
    if (commits.length === 0) reason = '工作區的 main 跟匯入時一樣，沒有東西可以推'
    else if (secretFindings.length > 0) {
      reason = `新的 commit 裡有 ${secretFindings.length} 個地方看起來有 token、金鑰或 .env，要先拿掉才能推`
    }
    return {
      caseId: c.id,
      companyId: c.companyId,
      repo: source.repo,
      baseBranch: source.baseBranch,
      baseCommit: source.baseCommit,
      branch,
      headCommit: head,
      partial,
      commits: commits.slice(0, MAX_PREVIEW_COMMITS),
      commitsTruncated: commits.length > MAX_PREVIEW_COMMITS,
      files: files.slice(0, MAX_PREVIEW_FILES),
      filesTruncated: files.length > MAX_PREVIEW_FILES,
      secretFindings: secretFindings.slice(0, MAX_FINDINGS),
      pullRequest: c.pullRequest,
      canPush: reason === null,
      reason,
    }
  }

  /* ───────── 推回：開分支、開 PR ───────── */

  push(caseId: string, body: unknown): Promise<PushPrResponse> {
    const parsed = pushPrRequestSchema.safeParse(body ?? {}, { error: zhTW.localeError })
    if (!parsed.success) {
      throw new ServiceError(
        400,
        'INVALID_REQUEST',
        '推回的資料不對',
        parsed.error.issues.map((i) => ({ path: formatPath(i.path), message: i.message })),
      )
    }
    if (!CASE_ID_PATTERN.test(caseId)) {
      throw new ServiceError(400, 'INVALID_CASE_ID', '案件 id 格式不對')
    }
    const companyId = this.o.getCase?.(caseId).companyId ?? ''
    return this.serial(companyId, async () => {
      try {
        return await this.pushNow(caseId, parsed.data.partial === true)
      } catch (err) {
        if (err instanceof ServiceError && companyId) {
          const blocked = err.code === 'PR_BLOCKED_SECRETS'
          const text = `案件 ${caseId} 推回 GitHub ${blocked ? '被機密掃描擋下' : '沒有做成'}：${err.message}`
          await this.noteCompany(companyId, blocked ? 'pr.blocked' : 'pr.failed', text, caseId)
          await this.o
            .noteCase?.(caseId, blocked ? 'pr.blocked' : 'pr.failed', text)
            ?.catch(() => undefined)
        }
        throw err
      }
    })
  }

  private async pushNow(caseId: string, allowPartial: boolean): Promise<PushPrResponse> {
    const { c, source, branch } = await this.context(caseId)
    const { companyId } = c
    const partial = isPartialStatus(c.status)
    if (partial && !allowPartial) {
      throw new ServiceError(
        409,
        'PR_CASE_NOT_FINISHED',
        '這個案件還沒結案（也不是等你點頭結案）。要推還沒完成的版本，請明確選「還沒完成也要推」',
      )
    }
    const head = await this.workspaceHead(companyId, source)
    if (head === source.baseCommit) {
      throw new ServiceError(
        409,
        'PR_NOTHING_TO_PUSH',
        '工作區的 main 跟匯入時一樣，沒有東西可以推',
      )
    }
    // 1. 只掃新的 commit（匯入進來的舊歷史不掃）
    const findings = await this.scanNew(companyId, source, head)
    if (findings.length > 0) {
      this.log('warn', '推回 GitHub 被機密掃描擋下', {
        caseId,
        companyId,
        findings: findings.length,
      })
      throw new ServiceError(
        409,
        'PR_BLOCKED_SECRETS',
        `機密掃描擋下這次推回：新的 commit 裡有 ${findings.length} 個地方看起來有 token、金鑰或 .env。什麼都沒有推；請把這些內容從新的 commit 拿掉再推`,
        { findings: findings.slice(0, MAX_FINDINGS), truncated: findings.length > MAX_FINDINGS },
      )
    }
    const url = this.remoteUrl(source.repo)
    const ws = this.o.hostWorkspaceDir(companyId)
    const stamp = `pr-${this.now().getTime().toString(36)}-${(this.seq += 1)}`
    const stagingHost = join(ws, '.git', PUSH_STAGING, stamp)
    const tmp = await this.tmpDir('pr')
    try {
      // 2. 工作區的 main 打成 bundle（跟成品匯出同一個做法：寫在 .git/pao-export/，主機與容器看到同一個資料夾）
      await mkdir(stagingHost, { recursive: true })
      await chmod(stagingHost, 0o777).catch(() => undefined)
      const bundle = await this.wsGit(companyId, [
        'bundle',
        'create',
        `.git/${PUSH_STAGING}/${stamp}/repo.bundle`,
        'main',
      ])
      if (bundle.code !== 0) {
        throw new ServiceError(409, 'PR_GIT_FAILED', `打包工作區的 main 失敗：${tail(bundle)}`)
      }
      const bundleFile = join(tmp, 'repo.bundle')
      await copyFile(join(stagingHost, 'repo.bundle'), bundleFile)
      if ((await bundleMainCommit(bundleFile)) !== head) {
        throw new ServiceError(
          409,
          'PR_MAIN_MOVED',
          '打包的時候 main 變了（審查正在合併？），等一下再推',
        )
      }
      // 3. 主機上：暫存 clone 來源倉庫的目標分支，把 bundle 的 main 抓成新分支
      const repoDir = join(tmp, 'repo')
      const clone = await this.hostGit(
        [
          'clone',
          '--quiet',
          '--single-branch',
          '--branch',
          source.baseBranch,
          '--no-tags',
          url,
          repoDir,
        ],
        undefined,
        CLONE_TIMEOUT_MS,
      )
      if (clone.code !== 0) throw this.explainRemoteError('複製來源倉庫', source.repo, clone)
      const fetch = await this.hostGit(
        ['fetch', '--quiet', '--no-tags', bundleFile, `refs/heads/main:refs/heads/${branch}`],
        repoDir,
      )
      if (fetch.code !== 0) {
        throw new ServiceError(
          409,
          'PR_GIT_FAILED',
          `把工作區的 main 放進暫存倉庫失敗：${tail(fetch)}`,
        )
      }
      const local = await this.hostGit(['rev-parse', '--verify', `refs/heads/${branch}`], repoDir)
      if (local.code !== 0 || local.stdout.trim() !== head) {
        throw new ServiceError(409, 'PR_GIT_FAILED', '暫存倉庫裡的新分支不是工作區 main 的 commit')
      }
      const anc = await this.hostGit(
        ['merge-base', '--is-ancestor', source.baseCommit, `refs/heads/${branch}`],
        repoDir,
      )
      if (anc.code !== 0) {
        throw new ServiceError(
          409,
          'PR_HISTORY_MISMATCH',
          '工作區的 main 跟來源倉庫的歷史接不上，不能推回',
        )
      }
      // 4. 遠端已經有這個分支：只有「同一個案件之前推的」才能再推，而且只能往前（fast-forward）
      const remote = await this.hostGit(
        ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`],
        repoDir,
      )
      if (remote.code !== 0)
        throw this.explainRemoteError('讀取來源倉庫的分支', source.repo, remote)
      const remoteTip = remote.stdout.trim().split(/\s+/)[0] ?? ''
      let pushed = true
      if (remoteTip !== '') {
        if (!c.pullRequest || c.pullRequest.branch !== branch) {
          throw new ServiceError(
            409,
            'PR_BRANCH_EXISTS',
            `來源倉庫已經有分支「${branch}」，而且不是這個案件之前推的；平台不會蓋掉它`,
          )
        }
        if (remoteTip === head) {
          pushed = false
        } else {
          const got = await this.hostGit(
            [
              'fetch',
              '--quiet',
              '--no-tags',
              'origin',
              `refs/heads/${branch}:refs/remotes/origin/${branch}`,
            ],
            repoDir,
          )
          const ff =
            got.code === 0
              ? await this.hostGit(
                  ['merge-base', '--is-ancestor', remoteTip, `refs/heads/${branch}`],
                  repoDir,
                )
              : got
          if (ff.code !== 0) {
            throw new ServiceError(
              409,
              'PR_NOT_FAST_FORWARD',
              `來源倉庫的分支「${branch}」有工作區沒有的 commit（有人直接改了那個分支？）；平台不強制推，請先處理那個分支`,
            )
          }
        }
      }
      if (pushed) {
        // 只推這一個新分支；refspec 沒有「+」、沒有 --force：不是 fast-forward 遠端會拒絕
        const push = await this.hostGit(
          ['push', '--quiet', 'origin', `refs/heads/${branch}:refs/heads/${branch}`],
          repoDir,
          CLONE_TIMEOUT_MS,
        )
        if (push.code !== 0) throw this.explainRemoteError('推上新分支', source.repo, push)
      }
      const nowIso = this.now().toISOString()
      const base: CasePullRequest = {
        url: c.pullRequest?.url ?? '',
        repo: source.repo,
        branch,
        baseBranch: source.baseBranch,
        commit: head,
        partial,
        createdAt: c.pullRequest?.createdAt ?? nowIso,
        pushedAt: nowIso,
        pushes: (c.pullRequest?.pushes ?? 0) + 1,
      }
      // 分支推上去了就先記下來（之後 gh 失敗，再按一次才認得這是同一個案件的分支）
      await this.o.recordPullRequest?.(
        c.id,
        base,
        pushed
          ? `平台把工作區的 main（${head.slice(0, 7)}）推到 ${source.repo} 的新分支 ${branch}（沒有動 ${source.baseBranch}）`
          : `${source.repo} 的分支 ${branch} 已經是最新的（${head.slice(0, 7)}），沒有新的 commit 要推`,
      )
      // 5. 開 PR（已經有開著的就沿用）
      let prUrl = ''
      let created = false
      const existing = await this.gh([
        'pr',
        'list',
        '--repo',
        source.repo,
        '--head',
        branch,
        '--state',
        'open',
        '--json',
        'url',
        '--jq',
        '.[0].url // ""',
      ])
      if (existing.code === 0) prUrl = lastUrl(existing.stdout)
      if (prUrl === '') {
        const bodyFile = join(tmp, 'pr-body.md')
        await writeFile(bodyFile, buildPrBody(c, source, { partial, head }), 'utf8')
        const title = `${partial ? '（還沒完成）' : ''}${c.title}`.slice(0, 200)
        const create = await this.gh([
          'pr',
          'create',
          '--repo',
          source.repo,
          '--base',
          source.baseBranch,
          '--head',
          branch,
          '--title',
          title,
          '--body-file',
          bodyFile,
        ])
        prUrl = create.code === 0 ? lastUrl(create.stdout) : ''
        if (prUrl === '') {
          throw new ServiceError(
            409,
            'PR_CREATE_FAILED',
            `分支 ${branch} 已經推上去了，但 PR 沒有開成：${tail(create) || 'gh 沒有回 PR 的網址'}。處理好之後再按一次（不會重複推）`,
          )
        }
        created = true
      }
      const pr: CasePullRequest = { ...base, url: prUrl }
      await this.o.recordPullRequest?.(
        c.id,
        pr,
        created
          ? `PR 開好了：${prUrl}（目標分支 ${source.baseBranch}）`
          : `沿用開著的 PR：${prUrl}`,
      )
      await this.noteCompany(
        companyId,
        'pr.pushed',
        `案件「${c.title}」（${c.id}）${pushed ? `推到 ${source.repo} 的分支 ${branch}（${head.slice(0, 7)}）` : `的分支 ${branch} 已經是最新的`}，${created ? '開了 PR' : '沿用原本的 PR'}：${prUrl}${partial ? '（還沒完成的版本）' : ''}`,
        c.id,
      )
      this.log('info', '推回 GitHub 完成', { caseId: c.id, companyId, branch, pushed, created })
      return { pullRequest: pr, pushed, created }
    } finally {
      await rm(stagingHost, { recursive: true, force: true }).catch(() => undefined)
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

/** 指令輸出裡最後一個 http(s) 網址（gh pr create 把 PR 網址印在最後一行） */
function lastUrl(text: string): string {
  const all = text.match(/https?:\/\/[^\s"'<>]+/g)
  return all?.at(-1) ?? ''
}

/** 內文不放連結：把網址拿掉（只留純文字） */
function plain(text: string, max: number): string {
  return text
    .replace(/https?:\/\/\S+/g, '（連結略）')
    .replace(/\r/g, '')
    .trim()
    .slice(0, max)
}

/** PR 內文：完成報告的摘要、整體驗收、基準、工作項目——純文字，不放連結 */
export function buildPrBody(
  c: FlowCase,
  source: CompanySource,
  o: { partial: boolean; head: string },
): string {
  const closeGate = c.gates.filter((g) => g.kind === 'close').at(-1)
  const report = closeGate?.handoffId
    ? c.handoffs.find((h) => h.id === closeGate.handoffId)
    : undefined
  const accepted = c.acceptanceRounds
    .filter((r) => r.status === 'passed' || r.status === 'accepted')
    .at(-1)
  const items = c.workItems.filter((w) => w.status !== 'cancelled')
  const statusName = { open: '進行中', done: '完成', cancelled: '取消' } as const
  const lines: string[] = []
  if (o.partial) {
    lines.push('注意：推上來的時候案件還沒結案，這是還沒完成的版本。', '')
  }
  lines.push('## 這個 PR 做了什麼', '')
  lines.push(plain(c.kind === 'optimize' ? (c.goals?.text ?? c.idea) : c.idea, 3000), '')
  lines.push('## 完成報告摘要', '')
  lines.push(
    report
      ? plain(
          [report.done, report.missing && `還缺：${report.missing}`].filter(Boolean).join('\n'),
          6000,
        )
      : '（還沒有完成報告）',
    '',
  )
  lines.push('## 整體驗收', '')
  lines.push(accepted ? plain(describeAcceptance(accepted), 6000) : '（還沒有通過的整體驗收）', '')
  if (c.baseline && c.baseline.status === 'done') {
    lines.push('## 基準（開工前在原本的程式上跑的結果）', '')
    lines.push(plain(describeBaseline(c.baseline), 6000), '')
  }
  lines.push('## 工作項目', '')
  if (items.length === 0) lines.push('（沒有工作項目）')
  for (const w of items) {
    lines.push(
      `- ${w.id}［${statusName[w.status]}${w.role ? `／${w.role}` : ''}］${plain(w.title, 200)}`,
    )
  }
  lines.push(
    '',
    '---',
    `由像素辦公室 AI 工作平台從分支 ${source.baseBranch}（${source.baseCommit.slice(0, 7)}）接手後產生；案件 ${c.id}，工作區 main ${o.head.slice(0, 7)}。`,
    '平台只推這個新分支，沒有動目標分支。請照一般流程審查後再合併。',
  )
  return `${lines.join('\n')}\n`
}

/** 工作區的 .git/config 有沒有不該有的東西（remote、網址、憑證設定）；空 = 乾淨 */
export async function workspaceCredentialProblems(workspaceDir: string): Promise<string[]> {
  const out: string[] = []
  const cfg = await readFile(join(workspaceDir, '.git', 'config'), 'utf8').catch(() => '')
  if (/^\s*\[remote\b/im.test(cfg)) out.push('有 remote')
  if (/^\s*\[credential\b/im.test(cfg) || /^\s*helper\s*=/im.test(cfg))
    out.push('有 credential 設定')
  if (/extraheader/i.test(cfg)) out.push('有 http.extraheader')
  if (/^\s*url\s*=/im.test(cfg) || /:\/\/[^/\s]*@/.test(cfg)) out.push('有遠端網址')
  if (/^\s*\[(url|http|branch)\b/im.test(cfg)) out.push('有 url／http／branch 追蹤設定')
  return out
}

async function dirSize(dir: string): Promise<number> {
  let total = 0
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) total += await dirSize(p)
    else total += (await stat(p).catch(() => null))?.size ?? 0
  }
  return total
}
