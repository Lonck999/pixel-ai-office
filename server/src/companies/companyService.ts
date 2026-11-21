import { randomBytes } from 'node:crypto'
import { copyFile, cp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ACTIVE_RUN_STATUSES,
  COMPANY_ENV_IDS,
  COMPANY_ENV_INFO,
  COMPANY_TIMELINE_MAX,
  CONFIG_FILES,
  OPTIONAL_CONFIG_FILES,
  changeEnvironmentRequestSchema,
  companySettingsSchema,
  containerEnvFor,
  envSetName,
  normalizeEnvs,
  createCompanyRequestSchema,
  formatPath,
  setPriorityRequestSchema,
} from '@pixel-ai-office/shared'
import type {
  CompanyAction,
  CompanyChange,
  CompanyConfig,
  CompanyEnvId,
  CompanyEvent,
  CompanyRecord,
  ContainerState,
  CreateCompanyRequest,
  EnvironmentsResponse,
  OfficeLayoutResponse,
  PlatformEvent,
  UpgradePreviewResponse,
  UpgradeResultResponse,
  UpgradeRollbackResponse,
  UpgradeStatusResponse,
} from '@pixel-ai-office/shared'
import { z } from 'zod'
import { DockerError, MountSecurityError } from '../docker/dockerManager.ts'
import type { DockerManager } from '../docker/dockerManager.ts'
import { EnvImageError } from '../docker/envImages.ts'
import type { PreparedImport, ProjectSourceService } from '../github/projectSource.ts'
import type { CompanyStore } from './companyStore.ts'
import { ConfigLoadError, loadCompanyConfigDir } from '../configLoader.ts'
import { CompanyConfigUpgrader, NO_ACTIVITY } from './companyUpgrade.ts'
import type { UpgradeActivity } from './companyUpgrade.ts'
import { ServiceError } from './serviceError.ts'

export { ServiceError }

export interface CompanyServiceOptions {
  store: CompanyStore
  docker: DockerManager
  /** 已驗證過的公司範本 */
  template: CompanyConfig
  /** 範本所在資料夾（開公司時把四個設定檔複製一份給這家公司） */
  templateDir: string
  now?: () => Date
  generateId?: () => string
  /** 公司狀態改變前後要通知誰（agent 執行層：暫停前先讓正在跑的 agent 結束） */
  hooks?: CompanyLifecycleHooks
  /**
   * 公司改了就發事件（company.updated／company.archived，經 SSE 推給所有分頁）。
   * 所有改公司的入口（REST API、之後的 Telegram 指令…）都經過 CompanyService，所以只在這裡發
   */
  bus?: { publish: (event: PlatformEvent) => unknown }
  /** 一鍵升級部門分工（#89） */
  upgrade?: CompanyUpgradeOptions
  /** 接手現有專案（#100）：有給才能在開公司時從 GitHub 匯入 */
  projectSource?: ProjectSourceService
}

export interface CompanyUpgradeOptions {
  /** 以前的預設版本（config/history），判斷哪些是使用者自己改的 */
  historyDir?: string | null
  /** 這家公司正在跑／排隊的工作與案件（判斷能不能升級） */
  activity?: UpgradeActivity
  /** 設定換了之後：丟掉快取的部門與流程、重讀 agent 清單 */
  afterConfigChange?: (companyId: string) => Promise<void> | void
}

export interface CompanyLifecycleHooks {
  /** 暫停前：停止這家公司正在跑的 agent（排隊中的不會開始） */
  beforePause?: (companyId: string) => Promise<void>
  /** 恢復後：被暫停的工作重新排隊 */
  afterResume?: (companyId: string) => Promise<void>
  /** 封存前：取消這家公司所有工作 */
  beforeArchive?: (companyId: string) => Promise<void>
  /** 改了優先設定後：重排隊伍（插隊只搶下一個空出來的名額，不打斷正在跑的） */
  afterPriorityChange?: (companyId: string) => Promise<void>
}

const zhTW = z.locales.zhTW()

/**
 * 公司的生命週期：開公司（從範本建立＋建立容器）、暫停、恢復、封存（結束公司，資料保留）。
 * 所有操作排成一列依序執行，避免同時改同一家公司的狀態檔。
 */
export class CompanyService {
  private readonly store: CompanyStore
  private readonly docker: DockerManager
  private readonly template: CompanyConfig
  private readonly templateDir: string
  private readonly now: () => Date
  private readonly generateId: () => string
  private readonly hooks: CompanyLifecycleHooks
  private readonly bus: CompanyServiceOptions['bus']
  private readonly upgrader: CompanyConfigUpgrader
  private readonly afterConfigChange: CompanyUpgradeOptions['afterConfigChange']
  private readonly projectSource: ProjectSourceService | undefined
  /** 這家公司正在跑／排隊的工作（#103 換環境前要確認沒有）；跟升級用同一個來源 */
  private activity: UpgradeActivity
  private queue: Promise<unknown> = Promise.resolve()

  constructor(options: CompanyServiceOptions) {
    this.store = options.store
    this.docker = options.docker
    this.template = options.template
    this.templateDir = options.templateDir
    this.now = options.now ?? (() => new Date())
    this.generateId = options.generateId ?? (() => `c-${randomBytes(4).toString('hex')}`)
    this.hooks = options.hooks ?? {}
    this.bus = options.bus
    this.upgrader = new CompanyConfigUpgrader({
      store: options.store,
      templateDir: options.templateDir,
      historyDir: options.upgrade?.historyDir ?? null,
      ...(options.upgrade?.activity ? { activity: options.upgrade.activity } : {}),
      now: this.now,
    })
    this.afterConfigChange = options.upgrade?.afterConfigChange
    this.projectSource = options.projectSource
    this.activity = options.upgrade?.activity ?? NO_ACTIVITY
  }

  /** 判斷能不能升級用的資料來源（index.ts 在流程引擎建好後接上） */
  setUpgradeActivity(activity: UpgradeActivity): void {
    this.upgrader.activity = activity
    this.activity = activity
  }

  /** 發公司改變的事件；發不出去（訂閱者壞掉）不影響操作本身 */
  private async emit(record: CompanyRecord, change: CompanyChange | 'archived'): Promise<void> {
    if (!this.bus) return
    try {
      const company = await this.withLiveState(record)
      this.bus.publish(
        change === 'archived'
          ? { type: 'company.archived', company }
          : { type: 'company.updated', change, company },
      )
    } catch {
      // 事件只是通知，畫面重連時會重抓公司清單
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn)
    this.queue = next.catch(() => undefined)
    return next
  }

  async list(options: { includeArchived?: boolean } = {}): Promise<CompanyRecord[]> {
    const all = await this.store.list()
    const visible = options.includeArchived ? all : all.filter((c) => c.status !== 'archived')
    return Promise.all(visible.map((c) => this.withLiveState(c)))
  }

  async get(id: string): Promise<CompanyRecord> {
    return this.withLiveState(await this.require(id))
  }

  create(input: unknown): Promise<CompanyRecord> {
    return this.serial(async () => {
      const parsed = createCompanyRequestSchema.safeParse(input, { error: zhTW.localeError })
      if (!parsed.success) {
        throw new ServiceError(
          400,
          'INVALID_REQUEST',
          '開公司的資料不對',
          parsed.error.issues.map((i) => ({
            path: formatPath(i.path),
            message: i.message,
          })),
        )
      }
      const req: CreateCompanyRequest = parsed.data
      const id = req.id ?? this.generateId()
      if (await this.store.get(id)) {
        throw new ServiceError(409, 'COMPANY_EXISTS', `公司 id「${id}」已經存在`)
      }
      // #100 從 GitHub 匯入：先在主機上把來源 clone 好（格式、允許清單、倉庫與分支在不在、大小都在這裡檢查），
      // 這一步失敗就什麼都不建立
      let prepared: PreparedImport | null = null
      if (req.source) {
        if (!this.projectSource) {
          throw new ServiceError(409, 'GITHUB_DISABLED', '這個平台沒有開「接手現有專案」')
        }
        prepared = await this.projectSource.prepareImport(req.source)
      }
      try {
        // #103 選用環境：有填就照填的；沒填時，匯入的照倉庫內容偵測到的，從空的開始就是基礎環境
        const envs =
          req.envs !== undefined ? normalizeEnvs(req.envs) : (prepared?.detection?.envs ?? [])
        // 這一組環境的映像檔還沒建就現在建（第一次要幾分鐘）；建不起來就什麼都不建立
        const built = await this.ensureEnvImage(envs)
        return await this.createRecord(req, id, prepared, envs, built)
      } finally {
        if (prepared) await this.projectSource?.discard(prepared)
      }
    })
  }

  private async createRecord(
    req: CreateCompanyRequest,
    id: string,
    prepared: PreparedImport | null,
    envs: CompanyEnvId[],
    built: { image: string; built: boolean; seconds: number; rebuilt?: boolean } | null,
  ): Promise<CompanyRecord> {
    {
      const all = await this.store.list()
      const tpl = this.template.company
      const usedFloors = new Set(all.map((c) => c.floor))
      const floor =
        tpl.floor !== null && !usedFloors.has(tpl.floor)
          ? tpl.floor
          : Math.max(0, ...all.map((c) => c.floor)) + 1
      const time = this.now().toISOString()
      const record: CompanyRecord = {
        schemaVersion: 1,
        id,
        name: req.name,
        floor,
        status: 'active',
        priority: req.priority ?? tpl.priority,
        settings: companySettingsSchema.parse({
          ...tpl.settings,
          ...stripUndefined(req.settings ?? {}),
        }),
        templateId: tpl.templateId,
        createdAt: time,
        updatedAt: time,
        container: {
          name: this.docker.containerName(id),
          state: this.docker.enabled ? 'not-created' : 'disabled',
          lastError: null,
        },
        source: null,
        timeline: [],
        environment: {
          envs,
          image: null,
          probe: null,
          detected: prepared?.detection ?? null,
        },
      }
      if (built?.built) this.note(record, 'env.image-built', this.builtText(envs, built))
      // 這家公司自己的一份設定（之後可以各自調整部門、流程、格局）
      await mkdir(this.store.configDir(id), { recursive: true })
      for (const file of Object.values(CONFIG_FILES)) {
        await copyFile(join(this.templateDir, file), join(this.store.configDir(id), file))
      }
      for (const file of Object.values(OPTIONAL_CONFIG_FILES)) {
        await copyFile(join(this.templateDir, file), join(this.store.configDir(id), file)).catch(
          (err: unknown) => {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
          },
        )
      }
      // 部門工作說明（#65）：整個 prompts/ 一起複製，之後各公司可以各自調整
      await cp(join(this.templateDir, 'prompts'), join(this.store.configDir(id), 'prompts'), {
        recursive: true,
      }).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      })
      // 記下這家公司的部門分工是哪一版（#89：之後範本換了就顯示「有新版部門分工可升級」）
      await this.upgrader.recordCreated(id)
      await mkdir(this.store.workspaceDir(id), { recursive: true })
      await this.store.save(record)
      await this.dockerStep(record, async () => {
        await this.docker.create(this.containerTarget(record))
        return this.startUp(record)
      })
      if (prepared && this.projectSource) {
        try {
          if (this.docker.enabled && record.container.state !== 'running') {
            throw new ServiceError(
              409,
              'IMPORT_CONTAINER_FAILED',
              `公司容器沒有啟動，沒辦法把匯入的專案放進去：${record.container.lastError ?? `容器狀態 ${record.container.state}`}`,
            )
          }
          await this.projectSource.seedWorkspace(id, prepared)
        } catch (err) {
          // 匯入沒做成：這家公司不留（容器、設定、工作區都清掉），讓使用者處理好再開一次
          if (this.docker.enabled) await this.docker.remove(id).catch(() => undefined)
          await rm(this.store.companyDir(id), { recursive: true, force: true }).catch(
            () => undefined,
          )
          throw err
        }
        const src = prepared.source
        record.source = src
        record.timeline.push({
          at: this.now().toISOString(),
          type: 'source.imported',
          text: `從 GitHub 匯入 ${src.repo} 的分支 ${src.baseBranch}（${src.baseCommit.slice(0, 7)}，${src.fileCount} 個檔案、${src.commitCount} 個 commit）當成工作區的 main；工作區沒有 remote、沒有憑證。${this.detectionText(record)}`,
          caseId: null,
        })
        record.updatedAt = this.now().toISOString()
        await this.store.save(record)
      }
      await this.emit(record, 'created')
      return record
    }
  }

  act(id: string, action: CompanyAction): Promise<CompanyRecord> {
    return this.serial(async () => {
      const record = await this.require(id)
      if (record.status === 'archived') {
        throw new ServiceError(
          409,
          'COMPANY_ARCHIVED',
          `公司「${record.name}」已封存，不能再${actionName(action)}`,
        )
      }
      if (action === 'pause') {
        await this.hooks.beforePause?.(id)
        record.status = 'paused'
        await this.dockerStep(record, async () => {
          const state = await this.docker.status(id)
          if (state === 'running' || state === 'restarting' || state === 'paused')
            await this.docker.stop(id)
        })
      } else if (action === 'resume') {
        record.status = 'active'
        await this.dockerStep(record, () => this.ensureRunning(record))
        await this.hooks.afterResume?.(id)
      } else {
        // 封存：刪容器，工作區與容器家目錄 volume 都保留
        await this.hooks.beforeArchive?.(id)
        record.status = 'archived'
        await this.dockerStep(record, () => this.docker.remove(id))
      }
      await this.emit(
        record,
        action === 'pause' ? 'paused' : action === 'resume' ? 'resumed' : 'archived',
      )
      return record
    })
  }

  /** 設定／取消優先公司（排隊時插隊）。不動容器；改完通知 agent 執行層重排隊伍 */
  setPriority(id: string, input: unknown): Promise<CompanyRecord> {
    return this.serial(async () => {
      const parsed = setPriorityRequestSchema.safeParse(input ?? {}, { error: zhTW.localeError })
      if (!parsed.success) {
        throw new ServiceError(
          400,
          'INVALID_REQUEST',
          '優先設定的資料不對（要是 { "priority": true／false }）',
          parsed.error.issues.map((i) => ({ path: formatPath(i.path), message: i.message })),
        )
      }
      const record = await this.require(id)
      if (record.status === 'archived') {
        throw new ServiceError(
          409,
          'COMPANY_ARCHIVED',
          `公司「${record.name}」已封存，不能再改優先`,
        )
      }
      if (record.priority !== parsed.data.priority) {
        record.priority = parsed.data.priority
        record.updatedAt = this.now().toISOString()
        await this.store.save(record)
        await this.hooks.afterPriorityChange?.(id)
        await this.emit(record, 'priority')
      }
      return this.withLiveState(record)
    })
  }

  private async ensureRunning(record: CompanyRecord): Promise<string | null> {
    let state = await this.docker.status(record.id)
    if (state === 'missing' || state === 'not-created') {
      // 容器不在了（被刪掉、或暫停時換了環境）：照這家公司的環境重建；映像檔不在就現在建
      const built = await this.ensureEnvImage(record.environment.envs, 'docker')
      if (built?.built) {
        this.note(record, 'env.image-built', this.builtText(record.environment.envs, built))
      }
      await this.docker.create(this.containerTarget(record))
      state = 'created'
    }
    if (state !== 'running') return this.startUp(record)
    return this.initWorkspaceRepo(record)
  }

  /* ───────── 容器的環境（#103，docs/20_容器環境說明.md） ───────── */

  /** 這家公司的容器要用哪個映像檔、帶哪些環境變數 */
  private containerTarget(record: CompanyRecord): {
    companyId: string
    workspaceDir: string
    image: string
    env: Record<string, string>
  } {
    const envs = normalizeEnvs(record.environment.envs)
    return {
      companyId: record.id,
      workspaceDir: this.store.workspaceDir(record.id),
      image: this.docker.images.tagFor(envs),
      env: containerEnvFor(envs),
    }
  }

  /**
   * 啟動容器之後要做的事：有 PostgreSQL 就等它好（沒開就開）、工作區初始化成 git 倉庫、實際查一次版本。
   * 回傳警告（容器正常但有東西沒做成），沒有就是 null
   */
  private async startUp(record: CompanyRecord): Promise<string | null> {
    await this.docker.start(record.id)
    const warnings: string[] = []
    const envs = normalizeEnvs(record.environment.envs)
    record.environment.image = this.docker.images.tagFor(envs)
    if (envs.includes('postgres')) {
      const pg = await this.docker.ensurePostgres(record.id)
      if (!pg.ok) warnings.push(`容器裡測試用的 PostgreSQL 沒有啟動：${pg.result}`)
    }
    const repo = await this.initWorkspaceRepo(record)
    if (repo) warnings.push(repo)
    await this.probeInto(record)
    return warnings.length > 0 ? warnings.join('；') : null
  }

  /** 在容器裡實際查版本，記在公司狀態（查不到就留原本的） */
  private async probeInto(record: CompanyRecord): Promise<boolean> {
    const probe = await this.docker.probeEnvironment(record.id).catch(() => null)
    if (!probe) return false
    record.environment.probe = {
      at: this.now().toISOString(),
      image: probe.image,
      tools: probe.tools,
    }
    if (probe.image) record.environment.image = probe.image
    return true
  }

  /**
   * 啟動平台時呼叫：容器在跑、但還沒查過版本的公司（#103 之前開的公司）補查一次，
   * 這樣「這家公司的環境」寫的是容器裡真的有的東西（舊容器沒有 python3、g++）
   */
  probeMissing(): Promise<number> {
    return this.serial(async () => {
      if (!this.docker.enabled) return 0
      let n = 0
      for (const rec of await this.store.list()) {
        if (rec.status !== 'active' || rec.environment.probe) continue
        try {
          if ((await this.docker.status(rec.id)) !== 'running') continue
          if (await this.probeInto(rec)) {
            await this.store.save(rec)
            n += 1
          }
        } catch {
          // 查不到就算了：工作內容會寫「平台還沒查過」
        }
      }
      return n
    })
  }

  /**
   * 這一組環境的映像檔還沒建（或基礎映像檔換了）就現在建。沒開 Docker 回 null。
   * 建不起來：開公司／換環境時回 409（什麼都不動）；恢復公司時（as='docker'）當成容器錯誤記在 lastError
   */
  private async ensureEnvImage(
    envs: readonly CompanyEnvId[],
    as: 'service' | 'docker' = 'service',
  ): Promise<{ image: string; built: boolean; seconds: number; rebuilt?: boolean } | null> {
    if (!this.docker.enabled) return null
    const list = normalizeEnvs(envs)
    // 只有基礎環境：照舊（映像檔不在時，建立容器那一步會說要先 npm run docker:build-image）
    if (list.length === 0) return null
    try {
      return await this.docker.images.ensure(list)
    } catch (err) {
      if (!(err instanceof EnvImageError)) throw err
      if (as === 'docker') throw new DockerError(err.message)
      throw new ServiceError(409, 'ENV_IMAGE_FAILED', err.message)
    }
  }

  private builtText(
    envs: readonly CompanyEnvId[],
    built: { image: string; seconds: number; rebuilt?: boolean },
  ): string {
    return built.rebuilt
      ? `基礎映像檔重建過，平台重建了「${envSetName(envs)}」的映像檔 ${built.image}（${built.seconds} 秒）`
      : `第一次用到「${envSetName(envs)}」，平台建了映像檔 ${built.image}（${built.seconds} 秒）`
  }

  private detectionText(record: CompanyRecord): string {
    const d = record.environment.detected
    const chosen = envSetName(record.environment.envs)
    if (!d) return `環境：${chosen}`
    const found =
      d.envs.length > 0 ? d.envs.map((e) => COMPANY_ENV_INFO[e].name).join('、') : '沒有'
    return `從倉庫內容看出需要的選用環境：${found}；這家公司用的是「${chosen}」`
  }

  private note(record: CompanyRecord, type: CompanyEvent['type'], text: string): void {
    record.timeline = [
      ...record.timeline,
      { at: this.now().toISOString(), type, text: text.slice(0, 4000), caseId: null },
    ].slice(-COMPANY_TIMELINE_MAX)
  }

  /** 有哪些選用環境、每一組的映像檔建好了沒（開公司的表單用） */
  async environments(): Promise<EnvironmentsResponse> {
    const options = COMPANY_ENV_IDS.map((id) => ({ id, ...COMPANY_ENV_INFO[id] }))
    const baseImage = this.docker.images.baseImage
    if (!this.docker.enabled) {
      return { dockerEnabled: false, baseImage, baseBuilt: false, options, images: [] }
    }
    try {
      const { baseBuilt, images } = await this.docker.images.list()
      return { dockerEnabled: true, baseImage, baseBuilt, options, images }
    } catch {
      // 連不到 Docker：照樣讓使用者選，開公司時會看到真正的錯誤
      return { dockerEnabled: true, baseImage, baseBuilt: false, options, images: [] }
    }
  }

  /**
   * 換這家公司的環境：用新的映像檔重建容器，**工作區與家目錄 volume 都保留**。
   * 有工作在排隊、執行中、暫停中就不能換（409）。選的環境跟現在一樣也會重建（基礎映像檔重建之後，用這個把公司搬到新的映像檔）。
   * 映像檔建不起來：什麼都不動（原本的容器照常用）。
   */
  changeEnvironment(id: string, input: unknown): Promise<CompanyRecord> {
    return this.serial(async () => {
      const parsed = changeEnvironmentRequestSchema.safeParse(input ?? {}, {
        error: zhTW.localeError,
      })
      if (!parsed.success) {
        throw new ServiceError(
          400,
          'INVALID_REQUEST',
          '環境的資料不對（要是 { "envs": ["python", "postgres", "cpp"] } 這種寫法）',
          parsed.error.issues.map((i) => ({ path: formatPath(i.path), message: i.message })),
        )
      }
      const record = await this.require(id)
      this.rejectArchived(record, '換環境')
      const active = this.activity
        .runs(id)
        .filter((r) => (ACTIVE_RUN_STATUSES as readonly string[]).includes(r.status))
      if (active.length > 0) {
        throw new ServiceError(
          409,
          'ENV_CHANGE_BLOCKED',
          `公司「${record.name}」還有 ${active.length} 件工作在排隊、執行中或暫停中，現在不能換環境（換環境要重建容器）。等它們做完、或取消之後再換`,
          { runs: active.map((r) => ({ id: r.id, agentId: r.agentId, status: r.status })) },
        )
      }
      const envs = normalizeEnvs(parsed.data.envs)
      const before = normalizeEnvs(record.environment.envs)
      const built = await this.ensureEnvImage(envs)
      if (built?.built) this.note(record, 'env.image-built', this.builtText(envs, built))
      record.environment = { ...record.environment, envs, image: null, probe: null }
      this.note(
        record,
        'env.changed',
        before.join(',') === envs.join(',')
          ? `用「${envSetName(envs)}」現在的映像檔重建容器（工作區與家目錄都保留）`
          : `環境從「${envSetName(before)}」換成「${envSetName(envs)}」，重建容器（工作區與家目錄都保留）`,
      )
      await this.dockerStep(record, async () => {
        // 只刪容器：工作區（主機資料夾）與家目錄 volume 都留著
        await this.docker.remove(id)
        // 暫停中的公司：容器先不建，恢復時照新的環境建
        if (record.status !== 'active') return null
        await this.docker.create(this.containerTarget(record))
        return this.startUp(record)
      })
      await this.emit(record, 'environment')
      return this.withLiveState(record)
    })
  }

  /**
   * 工作區初始化成 git 倉庫（main＋初始提交，#70）；已經是倉庫就不動。
   * 失敗不讓開公司／恢復失敗（容器照常用），回傳原因記在 container.lastError
   */
  private async initWorkspaceRepo(record: CompanyRecord): Promise<string | null> {
    const r = await this.docker.initWorkspaceRepo(record.id)
    return r.ok ? null : `工作區沒有初始化成 git 倉庫：${r.result}`
  }

  /**
   * 執行 docker 動作；失敗不讓整個請求失敗，而是把錯誤記在 container.lastError。
   * fn 回傳字串 = 容器正常但有警告（例如工作區 git 倉庫沒初始化），也記在 lastError
   */
  private async dockerStep(
    record: CompanyRecord,
    fn: () => Promise<string | null | void>,
  ): Promise<void> {
    if (this.docker.enabled) {
      try {
        const warning = await fn()
        record.container.state = await this.docker.status(record.id)
        record.container.lastError = typeof warning === 'string' ? warning : null
      } catch (err) {
        if (!(err instanceof DockerError) && !(err instanceof MountSecurityError)) throw err
        record.container.state = 'error'
        record.container.lastError = err.message
      }
    } else {
      record.container.state = 'disabled'
    }
    record.updatedAt = this.now().toISOString()
    await this.store.save(record)
  }

  private async withLiveState(record: CompanyRecord): Promise<CompanyRecord> {
    if (!this.docker.enabled)
      return { ...record, container: { ...record.container, state: 'disabled' } }
    let state: ContainerState
    try {
      state = await this.docker.status(record.id)
    } catch (err) {
      return {
        ...record,
        container: { ...record.container, state: 'error', lastError: (err as Error).message },
      }
    }
    return { ...record, container: { ...record.container, state } }
  }

  /** 辦公室畫面（#66）：讀這家公司自己的 layout.json 與部門（每次重讀，改了格局重新整理畫面就生效） */
  async office(id: string): Promise<OfficeLayoutResponse> {
    const record = await this.require(id)
    let config: CompanyConfig
    try {
      config = await loadCompanyConfigDir(this.store.configDir(id))
    } catch (err) {
      if (err instanceof ConfigLoadError) {
        throw new ServiceError(500, 'CONFIG_INVALID', err.message, err.errors)
      }
      throw err
    }
    return {
      companyId: record.id,
      companyName: record.name,
      layout: config.layout,
      departments: config.departments.departments.map((d) => ({
        id: d.id,
        name: d.name,
        agents: d.agents.map((a) => ({ id: a.id, name: a.name })),
      })),
    }
  }

  /* ───────── 一鍵升級部門分工（#89） ───────── */

  /** 每家公司（不含封存）要不要升級、能不能還原 */
  async upgradeStatus(): Promise<UpgradeStatusResponse> {
    const template = await this.upgrader.template()
    const companies: UpgradeStatusResponse['companies'] = []
    for (const c of (await this.store.list()).filter((x) => x.status !== 'archived')) {
      try {
        const s = await this.upgrader.quickState(c.id, template)
        companies.push({
          companyId: c.id,
          state: s.state,
          companyVersion: s.companyVersion,
          rollbackAvailable: s.rollbackAvailable,
          error: null,
        })
      } catch (err) {
        companies.push({
          companyId: c.id,
          state: 'error',
          companyVersion: null,
          rollbackAvailable: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return { templateVersion: template.version, companies }
  }

  async previewUpgrade(id: string): Promise<UpgradePreviewResponse> {
    const record = await this.require(id)
    this.rejectArchived(record, '升級部門分工')
    return this.upgrader.preview(id, record.name)
  }

  /** 升級：先檢查沒有在跑的工作與進行中的案件，備份設定，換成新版（已經是新版就什麼都不做） */
  upgrade(id: string): Promise<UpgradeResultResponse> {
    return this.serial(async () => {
      const record = await this.require(id)
      this.rejectArchived(record, '升級部門分工')
      const result = await this.upgrader.upgrade(id)
      if (result.changed) await this.configChanged(record, 'config-upgraded')
      return result
    })
  }

  /** 還原最近一次升級前的備份 */
  rollbackUpgrade(id: string): Promise<UpgradeRollbackResponse> {
    return this.serial(async () => {
      const record = await this.require(id)
      this.rejectArchived(record, '還原部門分工')
      const result = await this.upgrader.rollback(id)
      await this.configChanged(record, 'config-rolled-back')
      return result
    })
  }

  private async configChanged(
    record: CompanyRecord,
    change: 'config-upgraded' | 'config-rolled-back',
  ): Promise<void> {
    record.updatedAt = this.now().toISOString()
    await this.store.save(record)
    await this.afterConfigChange?.(record.id)
    await this.emit(record, change)
  }

  private rejectArchived(record: CompanyRecord, what: string): void {
    if (record.status === 'archived') {
      throw new ServiceError(409, 'COMPANY_ARCHIVED', `公司「${record.name}」已封存，不能再${what}`)
    }
  }

  private async require(id: string): Promise<CompanyRecord> {
    const record = await this.store.get(id)
    if (!record) throw new ServiceError(404, 'COMPANY_NOT_FOUND', `找不到公司「${id}」`)
    return record
  }
}

function actionName(action: CompanyAction): string {
  return { pause: '暫停', resume: '恢復', archive: '封存' }[action]
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>
}
