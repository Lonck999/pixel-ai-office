import { randomBytes } from 'node:crypto'
import { copyFile, cp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  CONFIG_FILES,
  OPTIONAL_CONFIG_FILES,
  companySettingsSchema,
  createCompanyRequestSchema,
  formatPath,
  setPriorityRequestSchema,
} from '@pixel-ai-office/shared'
import type {
  CompanyAction,
  CompanyChange,
  CompanyConfig,
  CompanyRecord,
  ContainerState,
  CreateCompanyRequest,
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
import type { PreparedImport, ProjectSourceService } from '../github/projectSource.ts'
import type { CompanyStore } from './companyStore.ts'
import { ConfigLoadError, loadCompanyConfigDir } from '../configLoader.ts'
import { CompanyConfigUpgrader } from './companyUpgrade.ts'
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
  }

  /** 判斷能不能升級用的資料來源（index.ts 在流程引擎建好後接上） */
  setUpgradeActivity(activity: UpgradeActivity): void {
    this.upgrader.activity = activity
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
        return await this.createRecord(req, id, prepared)
      } finally {
        if (prepared) await this.projectSource?.discard(prepared)
      }
    })
  }

  private async createRecord(
    req: CreateCompanyRequest,
    id: string,
    prepared: PreparedImport | null,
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
      }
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
        await this.docker.create({ companyId: id, workspaceDir: this.store.workspaceDir(id) })
        await this.docker.start(id)
        return this.initWorkspaceRepo(record)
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
          text: `從 GitHub 匯入 ${src.repo} 的分支 ${src.baseBranch}（${src.baseCommit.slice(0, 7)}，${src.fileCount} 個檔案、${src.commitCount} 個 commit）當成工作區的 main；工作區沒有 remote、沒有憑證`,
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
      await this.docker.create({
        companyId: record.id,
        workspaceDir: this.store.workspaceDir(record.id),
      })
      state = 'created'
    }
    if (state !== 'running') await this.docker.start(record.id)
    return this.initWorkspaceRepo(record)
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
