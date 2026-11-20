import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import {
  EXPORT_ID_PATTERN,
  EXPORT_KEEP_LATEST,
  EXPORT_KINDS,
  ID_PATTERN,
  exportFailureSchema,
  exportManifestSchema,
} from '@pixel-ai-office/shared'
import type {
  CaseStatus,
  ExportArtifact,
  ExportBlockedDetails,
  ExportFailure,
  ExportKind,
  ExportListResponse,
  ExportManifest,
  ExportTrigger,
  PlatformEvent,
  SecretFinding,
} from '@pixel-ai-office/shared'
import { ServiceError } from '../companies/serviceError.ts'
import type { CommandResult } from '../docker/commandRunner.ts'
import { CASE_ID_PATTERN } from '../flow/caseStore.ts'
import type { GitRunner } from '../flow/workspaceGit.ts'
import { SecretScanError, scanForSecrets } from './secretScan.ts'

/**
 * 成品匯出（看板 #93，docs/14_成品匯出說明.md）。
 *
 * 做好的程式只在公司容器的 git 倉庫裡（/workspace，主機上是 <資料目錄>/companies/<公司 id>/workspace）。
 * 這裡把 main 現在的 commit 打包兩份存到主機：
 *   <資料目錄>/companies/<公司 id>/exports/<案件 id>/<匯出 id>/source.zip   git archive（main 的檔案）
 *                                                              repo.bundle  git bundle（main＋歷史）
 *                                                              manifest.json
 * git 在公司容器裡跑（docker exec）；沒開 Docker 時在主機上跑（本機 launcher，fake 模式）。
 * git 先把檔案寫到工作區的 .git/pao-export/（主機與容器看到的是同一個資料夾，也不會出現在工作樹），平台再搬到 exports/。
 * 匯出前一定先做機密掃描，有找到就不產生任何檔案。
 */

const ZIP_FILE = 'source.zip'
const BUNDLE_FILE = 'repo.bundle'
const MANIFEST_FILE = 'manifest.json'
const FAILURE_FILE = 'last-failure.json'
const STAGING_DIR = 'pao-export'
/** 回給使用者的機密掃描結果最多列幾筆 */
const MAX_FINDINGS = 200
/** 這兩種狀態匯出的是完成的成果，其他都算「還沒完成的版本」 */
const FINAL_STATUSES: readonly CaseStatus[] = ['closed', 'waiting_close_approval']
const PLATFORM_IDENTITY = [
  '-c',
  'user.name=Pixel AI Office',
  '-c',
  'user.email=platform@pixel-ai-office.invalid',
]

/** 匯出要知道的案件資料（FlowEngine.getCase 回的 FlowCase 就符合；找不到要丟 404） */
export interface ExportCaseInfo {
  id: string
  companyId: string
  title: string
  status: CaseStatus
}

export interface CaseExportOptions {
  dataDir: string
  /** 在公司工作區跑 git（容器裡或主機上） */
  run: GitRunner
  /** 主機上的公司工作區資料夾 */
  hostWorkspaceDir: (companyId: string) => string
  /** 找案件；找不到丟 ServiceError 404 */
  getCase: (caseId: string) => ExportCaseInfo
  /**
   * true = 工作區還不是 git 倉庫時，匯出前先初始化（main＋空的初始提交）。
   * 只給「git 在主機上跑」的本機模式用；容器模式開公司時平台就初始化過了
   */
  initRepoIfMissing?: boolean
  /** 每個案件留幾份（預設 5） */
  keepLatest?: number
  now?: () => Date
  log?: (level: 'info' | 'warn' | 'error', message: string, data?: object) => void
}

export function isPartialStatus(status: CaseStatus): boolean {
  return !FINAL_STATUSES.includes(status)
}

/** 匯出 id：UTC 時間到毫秒（20261120T093015123Z） */
export function exportIdOf(d: Date): string {
  return d.toISOString().replace(/[-:.]/g, '')
}

function assertCaseId(caseId: string): void {
  if (!CASE_ID_PATTERN.test(caseId)) {
    throw new ServiceError(400, 'INVALID_CASE_ID', '案件 id 格式不對')
  }
}

function gitMessage(r: CommandResult): string {
  return (r.stderr || r.stdout).trim().slice(0, 400)
}

/** 下載時的檔名：<公司 id>-<案件 id>-<commit 前 7 碼>.zip｜.bundle */
export function downloadNameOf(
  companyId: string,
  caseId: string,
  commit: string,
  kind: ExportKind,
): string {
  return `${companyId}-${caseId}-${commit.slice(0, 7)}.${kind}`
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** 搬檔案；跨磁碟不能 rename 時改成複製再刪 */
async function moveFile(from: string, to: string): Promise<void> {
  try {
    await rename(from, to)
  } catch {
    await copyFile(from, to)
    await rm(from, { force: true })
  }
}

/** 讀 bundle 檔頭，回它裡面 refs/heads/main 指到的 commit（讀不懂回 null） */
export async function bundleMainCommit(file: string): Promise<string | null> {
  const fh = await open(file, 'r')
  try {
    const buf = Buffer.alloc(4096)
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    const head = buf.subarray(0, bytesRead).toString('latin1')
    // 檔頭是文字：「# v2 git bundle」、（v3 的 @能力）、「-<前提 commit>」、「<commit> <ref>」，空行後才是 pack
    const end = head.indexOf('\n\n')
    for (const line of (end >= 0 ? head.slice(0, end) : head).split('\n')) {
      const m = /^([0-9a-f]{40,64}) refs\/heads\/main$/.exec(line.trim())
      if (m) return m[1] ?? null
    }
    return null
  } finally {
    await fh.close()
  }
}

export class CaseExportService {
  private readonly o: CaseExportOptions
  private readonly now: () => Date
  private readonly keep: number
  private readonly log: NonNullable<CaseExportOptions['log']>
  /** 同一家公司的匯出依序做 */
  private readonly chains = new Map<string, Promise<unknown>>()
  /** 正在自動匯出的案件（同一個案件不重複排） */
  private readonly autoBusy = new Set<string>()
  private readonly autoJobs = new Set<Promise<void>>()
  private readonly autoAgain = new Set<string>()
  /** 案件 id → 自動匯出失敗時 main 的 commit（空字串 = 那時沒有倉庫） */
  private readonly autoFailedAt = new Map<string, string>()

  constructor(options: CaseExportOptions) {
    this.o = options
    this.now = options.now ?? (() => new Date())
    this.keep = Math.max(1, options.keepLatest ?? EXPORT_KEEP_LATEST)
    this.log = options.log ?? (() => {})
  }

  private serial<T>(companyId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(companyId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    this.chains.set(
      companyId,
      next.catch(() => undefined),
    )
    return next
  }

  private git(companyId: string, args: readonly string[]): Promise<CommandResult> {
    // 跟 WorkspaceGit 一樣帶 safe.directory=*（綁定掛載的資料夾擁有者跟執行的人不同也能用）
    return this.o.run(companyId, ['-c', 'safe.directory=*', ...args], null)
  }

  /** <資料目錄>/companies/<公司 id>/exports/<案件 id>（兩個 id 都檢查過格式） */
  caseDir(companyId: string, caseId: string): string {
    if (!ID_PATTERN.test(companyId)) throw new ServiceError(400, 'INVALID_ID', '公司 id 格式不對')
    assertCaseId(caseId)
    return join(this.o.dataDir, 'companies', companyId, 'exports', caseId)
  }

  private exportDir(companyId: string, caseId: string, exportId: string): string {
    if (!EXPORT_ID_PATTERN.test(exportId)) {
      throw new ServiceError(400, 'INVALID_EXPORT_ID', '匯出 id 格式不對')
    }
    const base = resolve(this.caseDir(companyId, caseId))
    const dir = resolve(base, exportId)
    // 格式檢查過就不可能跑出去；再確認一次路徑真的在案件的匯出資料夾裡
    if (!dir.startsWith(base + sep)) {
      throw new ServiceError(400, 'INVALID_EXPORT_ID', '匯出 id 格式不對')
    }
    return dir
  }

  private lookupCase(caseId: string): ExportCaseInfo {
    assertCaseId(caseId)
    return this.o.getCase(caseId)
  }

  /* ───────── 查詢 ───────── */

  /** 這個案件留著的匯出（新的在前）；沒有 manifest 或讀不懂的資料夾略過 */
  private async manifests(companyId: string, caseId: string): Promise<ExportManifest[]> {
    const dir = this.caseDir(companyId, caseId)
    let names: string[]
    try {
      names = (await readdir(dir, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && EXPORT_ID_PATTERN.test(d.name))
        .map((d) => d.name)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const out: ExportManifest[] = []
    for (const name of names.sort().reverse()) {
      try {
        const text = await readFile(join(dir, name, MANIFEST_FILE), 'utf8')
        const parsed = exportManifestSchema.safeParse(JSON.parse(text))
        if (parsed.success && parsed.data.id === name && parsed.data.caseId === caseId) {
          out.push(parsed.data)
        }
      } catch {
        // 沒寫完的匯出（沒有 manifest）：不列出來，下次整理時刪掉
      }
    }
    return out
  }

  private async readFailure(companyId: string, caseId: string): Promise<ExportFailure | null> {
    try {
      const text = await readFile(join(this.caseDir(companyId, caseId), FAILURE_FILE), 'utf8')
      const parsed = exportFailureSchema.safeParse(JSON.parse(text))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }

  async list(caseId: string): Promise<ExportListResponse> {
    const c = this.lookupCase(caseId)
    return {
      caseId: c.id,
      companyId: c.companyId,
      caseStatus: c.status,
      partialNow: isPartialStatus(c.status),
      keepLatest: this.keep,
      exports: await this.manifests(c.companyId, c.id),
      lastFailure: await this.readFailure(c.companyId, c.id),
    }
  }

  /** 下載用：檢查三個參數，回主機上的檔案路徑與給瀏覽器的檔名 */
  async artifact(
    caseId: string,
    exportId: string,
    kind: string | undefined,
  ): Promise<{ path: string; kind: ExportKind; downloadName: string; size: number }> {
    const c = this.lookupCase(caseId)
    if (!EXPORT_ID_PATTERN.test(exportId)) {
      throw new ServiceError(400, 'INVALID_EXPORT_ID', '匯出 id 格式不對')
    }
    if (!(EXPORT_KINDS as readonly string[]).includes(kind ?? '')) {
      throw new ServiceError(400, 'INVALID_KIND', `kind 只能是 ${EXPORT_KINDS.join('、')}`)
    }
    const k = kind as ExportKind
    const dir = this.exportDir(c.companyId, c.id, exportId)
    const manifest = (await this.manifests(c.companyId, c.id)).find((m) => m.id === exportId)
    if (!manifest) {
      throw new ServiceError(
        404,
        'EXPORT_NOT_FOUND',
        `找不到匯出「${exportId}」（可能已經被新的取代）`,
      )
    }
    // 檔名固定（不用 manifest 裡寫的），不會被改過的 manifest 帶到別的地方
    const path = join(dir, k === 'zip' ? ZIP_FILE : BUNDLE_FILE)
    const info = await stat(path).catch(() => null)
    if (!info?.isFile()) {
      throw new ServiceError(404, 'EXPORT_FILE_MISSING', '匯出的檔案不見了')
    }
    // 給瀏覽器的檔名也重新組（公司 id、案件 id、commit 前 7 碼都檢查過格式：只有小寫英文、數字、連字號）
    return {
      path,
      kind: k,
      downloadName: downloadNameOf(c.companyId, c.id, manifest.commit, k),
      size: info.size,
    }
  }

  /* ───────── 匯出 ───────── */

  create(caseId: string, trigger: ExportTrigger = 'manual'): Promise<ExportManifest> {
    const c = this.lookupCase(caseId)
    return this.serial(c.companyId, async () => {
      try {
        const manifest = await this.createNow(c.id, trigger)
        await rm(join(this.caseDir(c.companyId, c.id), FAILURE_FILE), { force: true }).catch(
          () => undefined,
        )
        return manifest
      } catch (err) {
        await this.recordFailure(c, trigger, err)
        throw err
      }
    })
  }

  private async recordFailure(c: ExportCaseInfo, trigger: ExportTrigger, err: unknown) {
    const se = err instanceof ServiceError ? err : null
    const findings =
      se?.code === 'EXPORT_BLOCKED_SECRETS'
        ? ((se.details as ExportBlockedDetails | undefined)?.findings ?? [])
        : []
    const failure: ExportFailure = {
      at: this.now().toISOString(),
      trigger,
      code: se?.code ?? 'EXPORT_FAILED',
      message: (err instanceof Error ? err.message : String(err)).slice(0, 2000),
      findings,
    }
    try {
      const dir = this.caseDir(c.companyId, c.id)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, FAILURE_FILE), `${JSON.stringify(failure, null, 2)}\n`, 'utf8')
    } catch (e) {
      this.log('warn', `匯出失敗紀錄寫不進去：${String(e)}`)
    }
  }

  /** 工作區要是 git 倉庫；本機模式還不是的話先初始化 */
  private async ensureRepo(companyId: string): Promise<void> {
    const ws = this.o.hostWorkspaceDir(companyId)
    // 一定要先確認工作區自己有 .git：不然 git 會往上找到別的倉庫（例如平台自己的），匯出錯的東西
    if (existsSync(join(ws, '.git'))) return
    if (!this.o.initRepoIfMissing) {
      throw new ServiceError(
        409,
        'EXPORT_NO_REPO',
        '這家公司的工作區還不是 git 倉庫（公司容器建立過了嗎？），沒有東西可以匯出',
      )
    }
    await mkdir(ws, { recursive: true })
    const init = await this.git(companyId, ['init', '-q', '-b', 'main'])
    const commit =
      init.code === 0
        ? await this.git(companyId, [
            ...PLATFORM_IDENTITY,
            'commit',
            '-q',
            '--allow-empty',
            '-m',
            '初始化公司工作區',
          ])
        : init
    if (commit.code !== 0) {
      throw new ServiceError(
        409,
        'EXPORT_GIT_FAILED',
        `初始化工作區 git 倉庫失敗：${gitMessage(commit)}`,
      )
    }
  }

  private async createNow(caseId: string, trigger: ExportTrigger): Promise<ExportManifest> {
    // 排到的時候再讀一次案件（狀態可能變了）
    const c = this.lookupCase(caseId)
    const { companyId } = c
    const caseDir = this.caseDir(companyId, c.id)
    await this.ensureRepo(companyId)
    const fail = (what: string, r: CommandResult): never => {
      throw new ServiceError(409, 'EXPORT_GIT_FAILED', `${what}失敗：${gitMessage(r)}`)
    }

    // 最多做兩次：打包時 main 剛好前進（審查在合併）就重來，讓掃描、zip、bundle 是同一個 commit
    for (let attempt = 1; ; attempt++) {
      const head = await this.git(companyId, [
        'rev-parse',
        '--verify',
        '--quiet',
        'refs/heads/main^{commit}',
      ])
      const commit = head.stdout.trim()
      if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(commit)) {
        throw new ServiceError(
          409,
          'EXPORT_NO_MAIN',
          `工作區沒有 main 分支，沒有東西可以匯出${head.stderr.trim() ? `（${gitMessage(head)}）` : ''}`,
        )
      }

      // 1. 機密掃描：有找到就不產生任何檔案
      let scan: Awaited<ReturnType<typeof scanForSecrets>>
      try {
        scan = await scanForSecrets((args) => this.git(companyId, args), commit)
      } catch (err) {
        if (err instanceof SecretScanError) {
          throw new ServiceError(409, 'EXPORT_GIT_FAILED', `機密掃描做不了，不匯出：${err.message}`)
        }
        throw err
      }
      if (scan.findings.length > 0) {
        const findings: SecretFinding[] = scan.findings.slice(0, MAX_FINDINGS)
        const details: ExportBlockedDetails = {
          findings,
          truncated: scan.findings.length > findings.length,
        }
        const inTree = scan.findings.filter((f) => f.where === 'tree').length
        this.log('warn', '成品匯出被機密掃描擋下', {
          caseId: c.id,
          companyId,
          commit,
          findings: scan.findings.length,
        })
        throw new ServiceError(
          409,
          'EXPORT_BLOCKED_SECRETS',
          `機密掃描擋下這次匯出：${scan.findings.length} 個地方看起來有 token、金鑰或 .env（main 現在的內容 ${inTree} 個、只在歷史裡 ${scan.findings.length - inTree} 個）。沒有產生任何檔案；請把這些內容從倉庫拿掉（歷史裡的也要）再匯出`,
          details,
        )
      }

      const unmerged = await this.git(companyId, [
        '-c',
        'core.quotePath=false',
        'for-each-ref',
        '--format=%(refname:short)',
        `--no-merged=${commit}`,
        'refs/heads/work/',
      ])
      if (unmerged.code !== 0) fail('列出沒合併的工作分支', unmerged)
      const files = await this.git(companyId, ['ls-tree', '-r', '--name-only', '-z', commit])
      if (files.code !== 0) fail('列出檔案', files)

      // 2. 打包：git 寫到工作區的 .git/pao-export/<匯出 id>/（相對路徑，容器與主機都一樣）
      const createdAt = await this.nextExportTime(caseDir)
      const id = exportIdOf(createdAt)
      const stagingRel = `.git/${STAGING_DIR}/${id}`
      const stagingHost = join(this.o.hostWorkspaceDir(companyId), '.git', STAGING_DIR, id)
      const target = this.exportDir(companyId, c.id, id)
      try {
        await mkdir(stagingHost, { recursive: true })
        // 容器裡執行 git 的使用者跟主機上建資料夾的人不一定一樣
        await chmod(stagingHost, 0o777).catch(() => undefined)
        const zip = await this.git(companyId, [
          'archive',
          '--format=zip',
          '-o',
          `${stagingRel}/${ZIP_FILE}`,
          commit,
        ])
        if (zip.code !== 0) fail('git archive', zip)
        const bundle = await this.git(companyId, [
          'bundle',
          'create',
          `${stagingRel}/${BUNDLE_FILE}`,
          'main',
        ])
        if (bundle.code !== 0) fail('git bundle', bundle)
        const bundled = await bundleMainCommit(join(stagingHost, BUNDLE_FILE))
        if (bundled !== commit) {
          if (attempt < 2) continue
          throw new ServiceError(
            409,
            'EXPORT_MAIN_MOVED',
            '打包的時候 main 一直在變（審查正在合併？），等一下再匯出',
          )
        }

        // 3. 搬到 exports/，最後才寫 manifest（沒有 manifest = 沒做完）
        await mkdir(target, { recursive: true })
        await moveFile(join(stagingHost, ZIP_FILE), join(target, ZIP_FILE))
        await moveFile(join(stagingHost, BUNDLE_FILE), join(target, BUNDLE_FILE))
        const describe = async (file: string, kind: ExportKind): Promise<ExportArtifact> => ({
          file,
          downloadName: downloadNameOf(companyId, c.id, commit, kind),
          size: (await stat(join(target, file))).size,
          sha256: await sha256Of(join(target, file)),
        })
        const manifest: ExportManifest = {
          schemaVersion: 1,
          id,
          companyId,
          caseId: c.id,
          caseTitle: c.title.slice(0, 500),
          caseStatus: c.status,
          branch: 'main',
          commit,
          createdAt: createdAt.toISOString(),
          trigger,
          partial: isPartialStatus(c.status),
          unmergedBranches: unmerged.stdout
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(0, 500),
          fileCount: files.stdout.split('\0').filter(Boolean).length,
          commitCount: scan.scannedCommits,
          artifacts: {
            zip: await describe(ZIP_FILE, 'zip'),
            bundle: await describe(BUNDLE_FILE, 'bundle'),
          },
          secretScan: { clean: true, rules: scan.rules, scannedCommits: scan.scannedCommits },
        }
        const tmp = join(target, `${MANIFEST_FILE}.tmp`)
        await writeFile(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
        await rename(tmp, join(target, MANIFEST_FILE))
        await this.prune(companyId, c.id)
        this.log('info', '成品匯出完成', {
          caseId: c.id,
          companyId,
          exportId: id,
          commit,
          trigger,
          partial: manifest.partial,
        })
        return manifest
      } catch (err) {
        await rm(target, { recursive: true, force: true }).catch(() => undefined)
        throw err
      } finally {
        await rm(stagingHost, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }

  /** 匯出時間（= id）；同一毫秒已經有資料夾就往後一毫秒 */
  private async nextExportTime(caseDir: string): Promise<Date> {
    let t = this.now().getTime()
    while (existsSync(join(caseDir, exportIdOf(new Date(t))))) t += 1
    return new Date(t)
  }

  /** 只留最新的幾份；沒寫完的（沒有 manifest）也刪掉 */
  private async prune(companyId: string, caseId: string): Promise<void> {
    const dir = this.caseDir(companyId, caseId)
    const keep = new Set(
      (await this.manifests(companyId, caseId)).slice(0, this.keep).map((m) => m.id),
    )
    const names = (await readdir(dir, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && EXPORT_ID_PATTERN.test(d.name))
      .map((d) => d.name)
    for (const name of names) {
      if (keep.has(name)) continue
      await rm(this.exportDir(companyId, caseId, name), { recursive: true, force: true }).catch(
        (err: unknown) => this.log('warn', `刪舊的匯出失敗：${String(err)}`),
      )
    }
  }

  /* ───────── 結案自動匯出 ───────── */

  /**
   * 聽平台事件：案件變成「已結案」就自動匯出一份（之後容器刪掉也還有）。
   * 結案後 main 又前進（文件部門的文件 commit 進來）會再匯出一份，最新那份才是完整的。
   * 回傳取消訂閱的函式。
   */
  attach(bus: {
    subscribe(listener: (msg: { event: PlatformEvent }) => void): () => void
  }): () => void {
    return bus.subscribe((msg) => {
      const e = msg.event
      if (e.type === 'case.updated' && e.case.status === 'closed') this.scheduleAuto(e.case.id)
    })
  }

  private scheduleAuto(caseId: string): void {
    if (this.autoBusy.has(caseId)) {
      // 正在匯出時案件又更新（main 可能又前進了）：做完再檢查一次
      this.autoAgain.add(caseId)
      return
    }
    this.autoBusy.add(caseId)
    const job: Promise<void> = this.autoExport(caseId)
      .then(
        () => undefined,
        (err: unknown) => {
          this.log('warn', `案件 ${caseId} 結案自動匯出沒做成：${String(err)}`)
        },
      )
      .finally(() => {
        this.autoBusy.delete(caseId)
        this.autoJobs.delete(job)
        if (this.autoAgain.delete(caseId)) this.scheduleAuto(caseId)
      })
    this.autoJobs.add(job)
  }

  /**
   * 結案自動匯出：已經有同一個 commit 的結案匯出就不重做；同一個 commit 剛失敗過（例如被機密掃描擋下）
   * 也不重試（不然案件每更新一次就重掃一次），main 前進或使用者自己按匯出才會再做。回 null = 不用做
   */
  async autoExport(caseId: string): Promise<ExportManifest | null> {
    const c = this.lookupCase(caseId)
    if (c.status !== 'closed') return null
    let commit = ''
    if (existsSync(join(this.o.hostWorkspaceDir(c.companyId), '.git'))) {
      const head = await this.git(c.companyId, [
        'rev-parse',
        '--verify',
        '--quiet',
        'refs/heads/main^{commit}',
      ])
      if (head.code === 0) commit = head.stdout.trim()
    }
    if (commit) {
      const have = (await this.manifests(c.companyId, c.id)).some(
        (m) => m.commit === commit && m.caseStatus === 'closed',
      )
      if (have) return null
    }
    if (this.autoFailedAt.get(c.id) === commit) return null
    try {
      const manifest = await this.create(c.id, 'auto-close')
      this.autoFailedAt.delete(c.id)
      return manifest
    } catch (err) {
      this.autoFailedAt.set(c.id, commit)
      throw err
    }
  }

  /** 等排著的自動匯出做完（關閉平台、測試用） */
  async idle(): Promise<void> {
    while (this.autoJobs.size > 0) await Promise.all([...this.autoJobs])
    await Promise.all([...this.chains.values()])
  }
}
