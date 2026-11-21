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
  DetectEnvironmentResponse,
  EnvDetection,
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
import { detectEnvironments } from '../docker/envDetect.ts'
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
const MAX_PLATFORM_DOCS = 500
/** 平台文件一次從索引拿掉幾個（Windows 的指令列長度有限） */
const RM_CHUNK = 80

/**
 * 平台自己的文件放的地方（#103 Part B）：需求、架構、排程、交接、案件文件、設計稿、驗證報告、原型。
 * 推回 GitHub 時，這些位置底下「匯入之後才新增」的檔案預設不推（規則見 platformDocsToExclude）。
 */
export const PLATFORM_DOC_DIRS = [
  'docs/requirements',
  'docs/architecture',
  'docs/plans',
  'docs/handover',
  'docs/cases',
  'docs/design',
  'verification',
  'prototype',
] as const
/** 平台替 agent commit 文件時用的作者信箱（workspaceGit.ts 的 PLATFORM_IDENTITY） */
export const PLATFORM_AUTHOR_EMAIL = 'platform@pixel-ai-office.invalid'

/** 這個路徑在哪一個平台文件位置底下；不在回 null */
export function platformDocDirOf(path: string): string | null {
  return PLATFORM_DOC_DIRS.find((d) => path.startsWith(`${d}/`)) ?? null
}

/**
 * 哪些檔案是「平台自己的文件」、推回時要留下來不推。三個條件都要成立：
 * 1. 匯入的那個 commit 裡**沒有**這個檔案（added = 匯入之後才新增的）——匯入時就有的檔案永遠不碰，改過也照推
 * 2. 在平台文件的位置底下（PLATFORM_DOC_DIRS）
 * 3. 那個位置在匯入的 commit 裡本來不存在（整個資料夾都是平台流程建的）；
 *    本來就有的資料夾（專案自己的 docs/architecture/…）裡，只算「由平台的文件 commit 新增」的檔案，
 *    工程師自己 commit 的新檔案照推
 */
export function platformDocsToExclude(o: {
  /** 匯入的 commit 到現在新增的檔案 */
  added: readonly string[]
  /** 匯入的 commit 裡本來就有的平台文件位置 */
  dirsInBase: ReadonlySet<string>
  /** 由平台的文件 commit 新增的檔案 */
  addedByPlatform: ReadonlySet<string>
}): string[] {
  return o.added
    .filter((p) => {
      const dir = platformDocDirOf(p)
      if (!dir) return false
      return !o.dirsInBase.has(dir) || o.addedByPlatform.has(p)
    })
    .sort()
}
const CLONE_TIMEOUT_MS = 15 * 60_000

/** 匯入的第一步（主機上 clone 好、還沒放進工作區）的結果 */
export interface PreparedImport {
  tmpDir: string
  bundleFile: string
  source: CompanySource
  /** #103：從倉庫內容看出需要哪些選用環境（python、postgres、cpp） */
  detection?: EnvDetection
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
      // #103：看倉庫內容需要哪些選用環境（只讀檔案清單與少數設定檔，不執行任何東西）
      const detection = await detectEnvironments({
        list: files.code === 0 ? files.stdout.split('\0').filter((x) => x !== '') : [],
        read: async (path) => {
          const r = await this.hostGit(['show', `HEAD:${path}`], repoDir)
          return r.code === 0 ? r.stdout : null
        },
      }).catch((): EnvDetection => ({ envs: [], reasons: [] }))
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
        detection,
      }
    } catch (err) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }
  }

  /**
   * #103 匯入前先看這個倉庫需要哪些選用環境：跟匯入的第一步一樣在主機上 clone 到暫存資料夾（同樣檢查格式、
   * 允許清單、大小），看完就刪；不建立公司、不碰任何公司的資料夾
   */
  async detectEnvironment(input: unknown): Promise<DetectEnvironmentResponse> {
    const prepared = await this.prepareImport(input)
    try {
      return {
        repo: prepared.source.repo,
        branch: prepared.source.baseBranch,
        commit: prepared.source.baseCommit,
        fileCount: prepared.source.fileCount,
        detection: prepared.detection ?? { envs: [], reasons: [] },
      }
    } finally {
      await this.discard(prepared)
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
    const platformDocs = await this.platformDocs(c.companyId, source, head)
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
      platformDocs: platformDocs.slice(0, MAX_PLATFORM_DOCS),
      platformDocsTruncated: platformDocs.length > MAX_PLATFORM_DOCS,
      pullRequest: c.pullRequest,
      canPush: reason === null,
      reason,
    }
  }

  /* ───────── 推回：平台自己的文件（#103） ───────── */

  /**
   * 匯入之後新增、屬於平台自己的文件（推回時預設留下來不推）。在公司工作區算；規則見 platformDocsToExclude。
   * 算不出來就丟錯（不確定哪些要留下就不推）
   */
  private async platformDocs(
    companyId: string,
    source: CompanySource,
    head: string,
  ): Promise<string[]> {
    const fail = (what: string, r: CommandResult): never => {
      throw new ServiceError(409, 'PR_GIT_FAILED', `${what}失敗：${tail(r)}`)
    }
    const diff = await this.wsGit(companyId, [
      '-c',
      'core.quotePath=false',
      'diff',
      '--name-only',
      '--no-renames',
      '--diff-filter=A',
      '-z',
      source.baseCommit,
      head,
      '--',
      ...PLATFORM_DOC_DIRS,
    ])
    if (diff.code !== 0) fail('列出平台的文件', diff)
    const added = diff.stdout.split('\0').filter((x) => x !== '')
    if (added.length === 0) return []
    const ls = await this.wsGit(companyId, [
      '-c',
      'core.quotePath=false',
      'ls-tree',
      '-d',
      '--name-only',
      '-z',
      source.baseCommit,
      '--',
      ...PLATFORM_DOC_DIRS,
    ])
    if (ls.code !== 0) fail('讀取匯入時的資料夾', ls)
    const dirsInBase = new Set(ls.stdout.split('\0').filter((x) => x !== ''))
    const addedByPlatform = new Set<string>()
    if (dirsInBase.size > 0) {
      const log = await this.wsGit(companyId, [
        '-c',
        'core.quotePath=false',
        'log',
        '--no-renames',
        '--diff-filter=A',
        '--name-only',
        '-z',
        '--format=%x01%ae%x02',
        `${source.baseCommit}..${head}`,
        '--',
        ...dirsInBase,
      ])
      if (log.code !== 0) fail('讀取平台文件的 commit', log)
      for (const chunk of log.stdout.split('\x01')) {
        const at = chunk.indexOf('\x02')
        if (at < 0 || chunk.slice(0, at).trim() !== PLATFORM_AUTHOR_EMAIL) continue
        for (const f of chunk.slice(at + 1).split(/[\0\n]/)) if (f !== '') addedByPlatform.add(f)
      }
    }
    return platformDocsToExclude({ added, dirsInBase, addedByPlatform })
  }

  /**
   * 主機的暫存倉庫裡算出「head 的內容拿掉 paths」的 tree（只動索引，不碰任何分支、不 checkout）。
   * 做完再檢查一次：跟 head 比只少了 paths 這些檔案，而且沒有一個是匯入的 commit 裡就有的；不對就丟錯
   */
  private async treeWithout(
    repoDir: string,
    source: CompanySource,
    head: string,
    paths: readonly string[],
  ): Promise<string> {
    const fail = (what: string, r: CommandResult): never => {
      throw new ServiceError(409, 'PR_GIT_FAILED', `${what}失敗：${tail(r)}`)
    }
    const inBase = await this.hostGit(
      [
        '-c',
        'core.quotePath=false',
        'ls-tree',
        '-r',
        '--name-only',
        '-z',
        source.baseCommit,
        '--',
        ...PLATFORM_DOC_DIRS,
      ],
      repoDir,
    )
    if (inBase.code !== 0) fail('讀取匯入時的檔案', inBase)
    const baseFiles = new Set(inBase.stdout.split('\0').filter((x) => x !== ''))
    const touched = paths.filter((p) => baseFiles.has(p) || platformDocDirOf(p) === null)
    if (touched.length > 0) {
      throw new ServiceError(
        409,
        'PR_GIT_FAILED',
        `算出來要留下不推的檔案裡有匯入時就有的、或不是平台文件的（${touched.slice(0, 5).join('、')}），沒有推`,
      )
    }
    const read = await this.hostGit(['read-tree', head], repoDir)
    if (read.code !== 0) fail('讀取工作區 main 的內容', read)
    for (let i = 0; i < paths.length; i += RM_CHUNK) {
      const rm = await this.hostGit(
        [
          '--literal-pathspecs',
          'rm',
          '--cached',
          '-q',
          '--ignore-unmatch',
          '--',
          ...paths.slice(i, i + RM_CHUNK),
        ],
        repoDir,
      )
      if (rm.code !== 0) fail('拿掉平台的文件', rm)
    }
    const written = await this.hostGit(['write-tree'], repoDir)
    const tree = written.stdout.trim()
    if (written.code !== 0 || !/^[0-9a-f]{40,64}$/.test(tree))
      fail('寫出不含平台文件的內容', written)
    const check = await this.hostGit(
      ['-c', 'core.quotePath=false', 'diff', '--name-status', '--no-renames', '-z', head, tree],
      repoDir,
    )
    if (check.code !== 0) fail('檢查不含平台文件的內容', check)
    const parts = check.stdout.split('\0')
    const removed: string[] = []
    for (let i = 0; i + 1 < parts.length; i += 2) {
      if (parts[i] !== 'D') {
        throw new ServiceError(
          409,
          'PR_GIT_FAILED',
          '拿掉平台文件之後，內容多了不該有的改動，沒有推',
        )
      }
      removed.push(parts[i + 1] ?? '')
    }
    if (removed.sort().join('\0') !== [...paths].sort().join('\0')) {
      throw new ServiceError(409, 'PR_GIT_FAILED', '拿掉的檔案跟預覽列的不一樣，沒有推')
    }
    return tree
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
        return await this.pushNow(
          caseId,
          parsed.data.partial === true,
          parsed.data.includePlatformDocs === true,
        )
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

  private async pushNow(
    caseId: string,
    allowPartial: boolean,
    includePlatformDocs: boolean,
  ): Promise<PushPrResponse> {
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
    // #103：平台自己的文件預設不推（使用者勾「連平台文件一起推」才推）
    const excluded = includePlatformDocs ? [] : await this.platformDocs(companyId, source, head)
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
      // 4. 遠端已經有這個分支：只有「同一個案件之前推的」才能再推，而且只能往前（不改寫、不強制推）
      const remote = await this.hostGit(
        ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`],
        repoDir,
      )
      if (remote.code !== 0)
        throw this.explainRemoteError('讀取來源倉庫的分支', source.repo, remote)
      const remoteTip = remote.stdout.trim().split(/\s+/)[0] ?? ''
      const isAncestor = async (a: string, b: string): Promise<boolean> =>
        (await this.hostGit(['merge-base', '--is-ancestor', a, b], repoDir)).code === 0
      const treeOf = async (commit: string): Promise<string> => {
        const r = await this.hostGit(['rev-parse', '--verify', `${commit}^{tree}`], repoDir)
        if (r.code !== 0)
          throw new ServiceError(409, 'PR_GIT_FAILED', `讀不到 commit 的內容：${tail(r)}`)
        return r.stdout.trim()
      }
      if (remoteTip !== '') {
        if (!c.pullRequest || c.pullRequest.branch !== branch) {
          throw new ServiceError(
            409,
            'PR_BRANCH_EXISTS',
            `來源倉庫已經有分支「${branch}」，而且不是這個案件之前推的；平台不會蓋掉它`,
          )
        }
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
        // 遠端的最後一個 commit 要是平台上次推的那一個（或工作區 main 歷史上的）；不是就是有人直接改了那個分支
        const known =
          got.code === 0 &&
          (remoteTip === (c.pullRequest.branchTip ?? c.pullRequest.commit) ||
            (await isAncestor(remoteTip, head)))
        if (!known) {
          throw new ServiceError(
            409,
            'PR_NOT_FAST_FORWARD',
            `來源倉庫的分支「${branch}」有工作區沒有的 commit（有人直接改了那個分支？）；平台不強制推，請先處理那個分支`,
          )
        }
      }
      // 4b. #103：平台自己的文件預設不推——在主機的暫存倉庫算出「拿掉那些檔案」的內容，接在後面多做一個 commit。
      //     只會刪「匯入之後才新增的平台文件」；匯入時就有的檔案、專案自己的文件不碰；工作區的歷史原封不動
      const headTree = await treeOf(head)
      const wantTree =
        excluded.length > 0 ? await this.treeWithout(repoDir, source, head, excluded) : headTree
      let tip = head
      let pushed = true
      const commitTree = async (parents: string[], message: string): Promise<string> => {
        const r = await this.hostGit(
          [
            '-c',
            'user.name=Pixel AI Office',
            '-c',
            `user.email=${PLATFORM_AUTHOR_EMAIL}`,
            'commit-tree',
            wantTree,
            ...parents.flatMap((x) => ['-p', x]),
            '-m',
            message,
          ],
          repoDir,
        )
        const sha = r.stdout.trim()
        if (r.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) {
          throw new ServiceError(
            409,
            'PR_GIT_FAILED',
            `做「不含平台文件」的 commit 失敗：${tail(r)}`,
          )
        }
        return sha
      }
      const leftOut = `平台自己的文件不放進這個分支（${excluded.length} 個檔案，留在平台的公司工作區）`
      if (remoteTip !== '') {
        const headIn = await isAncestor(head, remoteTip)
        if (headIn && (await treeOf(remoteTip)) === wantTree) {
          // 遠端已經是這個內容
          tip = remoteTip
          pushed = false
        } else if (wantTree === headTree && (await isAncestor(remoteTip, head))) {
          tip = head
        } else {
          // 接在遠端現在的最後一個 commit 後面（遠端只會往前）；工作區有新的 commit 就一起當成上一層
          const parents = headIn
            ? [remoteTip]
            : (await isAncestor(remoteTip, head))
              ? [head]
              : [remoteTip, head]
          tip = await commitTree(
            parents,
            excluded.length > 0
              ? `整理：${headIn ? '' : `併入工作區 main（${head.slice(0, 7)}）；`}${leftOut}`
              : `整理：${headIn ? '' : `併入工作區 main（${head.slice(0, 7)}）；`}平台的文件一起放進這個分支`,
          )
        }
      } else if (wantTree !== headTree) {
        tip = await commitTree([head], `整理：${leftOut}`)
      }
      if (pushed) {
        if (tip !== head) {
          const upd = await this.hostGit(['update-ref', `refs/heads/${branch}`, tip], repoDir)
          if (upd.code !== 0) {
            throw new ServiceError(409, 'PR_GIT_FAILED', `設定要推的分支失敗：${tail(upd)}`)
          }
        }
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
        branchTip: tip,
        excludedFiles: excluded.length,
        includePlatformDocs,
      }
      // 分支推上去了就先記下來（之後 gh 失敗，再按一次才認得這是同一個案件的分支）
      await this.o.recordPullRequest?.(
        c.id,
        base,
        pushed
          ? `平台把工作區的 main（${head.slice(0, 7)}）推到 ${source.repo} 的新分支 ${branch}（沒有動 ${source.baseBranch}）${excluded.length > 0 ? `；平台自己的文件 ${excluded.length} 個沒有推` : includePlatformDocs ? '；連平台自己的文件一起推' : ''}`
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
        await writeFile(
          bodyFile,
          buildPrBody(c, source, { partial, head, excludedDocs: excluded.length }),
          'utf8',
        )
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
  o: { partial: boolean; head: string; excludedDocs?: number },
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
  if ((o.excludedDocs ?? 0) > 0) {
    lines.push(
      `平台自己的文件（需求、架構、排程、交接、驗證報告等 ${o.excludedDocs} 個檔案）沒有放進這個分支。`,
    )
  }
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
