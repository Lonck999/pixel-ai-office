import { randomBytes } from 'node:crypto'
import { join, posix } from 'node:path'
import {
  ENV_SECTION_TITLE,
  LineSplitter,
  describeCompanyEnvironment,
  fakeScriptSchema,
  normalizeEnvs,
  pgDatabaseUrl,
  pgRunDatabase,
  formatPath,
  parseAgentEventLine,
  quotaResetsText,
  quotaWindowIdOf,
  quotaWindowLabel,
  startRunRequestSchema,
} from '@pixel-ai-office/shared'
import type {
  AgentEvent,
  AgentKey,
  AgentListResponse,
  AgentMode,
  AgentRun,
  AgentStatus,
  ClaudeJobOptions,
  QuotaSnapshot,
  QuotaStatus,
  RunStatus,
  RunnerJob,
  SlotsInfo,
  ToolActivity,
} from '@pixel-ai-office/shared'
import { z } from 'zod'
import { ServiceError } from '../companies/companyService.ts'
import type { ClaudeAuthMode } from '../config.ts'
import { TEST_FAULT_MARK } from '../testFaults.ts'
import type { TestFaults } from '../testFaults.ts'
import type { EventBus } from './eventBus.ts'
import { hasQuotaProblem, quotaProblems } from './quota.ts'
import type {
  QuotaProblems,
  QuotaProvider,
  QuotaRuleOptions,
  RateLimitObservation,
} from './quota.ts'
import type { RunnerHandle, RunnerLauncher } from './runnerLauncher.ts'
import type { RuntimeState, RuntimeStore } from './runtimeStore.ts'
import { agentKeyOf, computeAgentStatuses, pickRunsToStart } from './scheduler.ts'
import type { AgentMeta, CompanyInfo, DepartmentInfo } from './scheduler.ts'

/** 公司資料從哪裡來（CompanyStore＋各公司設定檔）；測試可換成假的 */
export interface CompanyDirectory {
  /** 所有公司（含封存） */
  list(): Promise<CompanyInfo[]>
  /** 這家公司的部門與 agent（讀這家公司自己的 departments.json） */
  departments(companyId: string): Promise<DepartmentInfo[]>
  /** 主機上的工作區（local launcher 用） */
  workspaceDir(companyId: string): string
  /**
   * claude 模式要帶進 runner 的部門設定（工作說明、工具權限、交付格式，#65）；
   * 找不到部門或 agent 回 null。沒有實作這個方法就不能用 claude 模式
   */
  claudeOptions?(key: AgentKey, formatId?: string): Promise<ClaudeJobOptions | null>
}

export interface AgentRunManagerSettings {
  maxConcurrent: number
  quotaPausePercent: number
  /** 每週額度另外的暫停線（PAO_QUOTA_WEEKLY_PAUSE_PERCENT）；不給或 null = 跟 quotaPausePercent 一樣 */
  quotaWeeklyPausePercent?: number | null
  quotaPollMs: number
  cancelGraceMs: number
  defaultMode: AgentMode
  auth: ClaudeAuthMode
  containerWorkspace: string
  /** 暫停原因裡的時間用哪個時區（PAO_NIGHT_TZ；不給 = 台灣時間） */
  timeZone?: string
  /**
   * 每次工作分一段不重疊的連接埠（同一個公司容器裡最多同時 3 件工作，各跑各的伺服器才不會撞）：
   * 第 i 件用 base + i × count 起的 count 個。不給 = 不分（工作內容也不寫）
   */
  ports?: { base: number; count: number }
}

/** 工作內容最後附的連接埠說明（每次啟動重新附，換成這次分到的區段） */
export const PORT_SECTION_TITLE = '## 這次工作可以用的連接埠'
export function withPortSection(prompt: string, ports: { base: number; count: number }): string {
  return withRunSections(prompt, null, ports)
}

/**
 * 工作內容最後由平台附的段落（每次啟動重新附）：「這家公司的環境」（#103，有給才附）＋「這次工作可以用的連接埠」。
 * 重新排隊再啟動時，先把上次附的拿掉再附這次的（連接埠區段、資料庫名稱可能不一樣）
 */
export function withRunSections(
  prompt: string,
  environment: string | null,
  ports: { base: number; count: number } | null,
): string {
  let head = prompt
  for (const title of [ENV_SECTION_TITLE, PORT_SECTION_TITLE]) {
    const at = head.indexOf(`\n\n${title}`)
    if (at >= 0) head = head.slice(0, at)
  }
  const parts = [head]
  if (environment) parts.push('', environment)
  if (ports) parts.push('', portSection(ports))
  return parts.join('\n')
}

function portSection(ports: { base: number; count: number }): string {
  const last = ports.base + ports.count - 1
  return [
    PORT_SECTION_TITLE,
    `- 只能用 ${ports.base}～${last}（環境變數 \`PAO_PORT_BASE=${ports.base}\`、\`PAO_PORT_COUNT=${ports.count}\`；\`PORT\` 已經設成 ${ports.base}）。同一個容器裡同時有別的工作在跑、各用各的一段，用別的連接埠會撞到別人。`,
    '- 你啟動的伺服器、資料庫、瀏覽器，做完要自己停掉；這次工作結束後，平台會強制結束還留著的程序。',
  ].join('\n')
}

export type Logger = (level: 'info' | 'warn' | 'error', message: string, data?: object) => void

export interface AgentRunManagerOptions {
  directory: CompanyDirectory
  launcher: RunnerLauncher
  quota: QuotaProvider
  store: RuntimeStore
  bus: EventBus
  settings: AgentRunManagerSettings
  log?: Logger
  now?: () => Date
  newRunId?: () => string
  /**
   * 夜間自動模式（docs/12）：現在要不要用夜間額度規則（5 小時額度不設暫停線、用完才停）。
   * 不給 = 一直是白天規則
   */
  nightRules?: () => boolean
  /**
   * 重大失敗偵測（docs/12「重大失敗通知」）：工作結束（成功／失敗）與存檔失敗時通知。
   * 不給 = 不偵測
   */
  failures?: RunFailureObserver
  /**
   * 測試用：故意製造狀況（PAO_TEST_FAULTS，server/src/testFaults.ts）。
   * 沒開 = 不給（undefined／null），下面所有 `this.o.faults?.…` 都不會做任何事
   */
  faults?: TestFaults | null
}

/** 工作失敗的原因：launch = runner 啟動不了；crash = runner 結束了但沒有回報結果；reported = runner 回報失敗 */
export type RunFailureCause = 'launch' | 'crash' | 'reported'

export interface RunFailureInfo {
  cause: RunFailureCause
  /** runner 的結束代碼（啟動失敗是 null） */
  exitCode: number | null
  /** 錯誤訊息（含 stderr 最後幾行） */
  detail: string
}

/** 重大失敗偵測要聽的事（CriticalAlertMonitor 實作） */
export interface RunFailureObserver {
  runFailed(run: AgentRun, info: RunFailureInfo): void
  runSucceeded(run: AgentRun): void
  persistFailed(what: string, err: unknown): void
}

/** 執行中的工作被中斷的原因 */
type Interrupt = 'user' | 'quota' | 'company' | 'shutdown'

interface ProcState {
  handle: RunnerHandle
  interrupt: Interrupt | null
  finish: Extract<AgentEvent, { type: 'session.finished' }> | null
  killTimer: NodeJS.Timeout | null
  /** 事件依序寫檔 */
  writeChain: Promise<void>
  stderrTail: string
  invalidLines: number
  exited: Promise<void>
  resolveExited: () => void
  /** 這次啟動分到的連接埠區段是第幾段（沒有分是 null） */
  portBlock: number | null
}

const zhTW = z.locales.zhTW()

/**
 * agent 執行管理：排隊（全平台名額、優先公司插隊）、啟動 runner、把事件轉成 agent 狀態、
 * 額度不足暫停、公司暫停、存檔，並把變化發到事件匯流排（SSE）。
 */
export class AgentRunManager {
  private readonly o: AgentRunManagerOptions
  private readonly log: Logger
  private readonly now: () => Date
  private readonly newRunId: () => string
  private state: RuntimeState = {
    schemaVersion: 1,
    nextSeq: 1,
    quotaPause: null,
    agents: {},
    runs: [],
  }
  private readonly procs = new Map<string, ProcState>()
  private readonly activities = new Map<string, ToolActivity | null>()
  /** 正在用（或還在清）的連接埠區段 */
  private readonly portBlocks = new Set<number>()
  /** 工作結束後還在進行的清理（平台關閉時等一下，不擋其他事） */
  private readonly cleanups = new Set<Promise<void>>()
  private companies = new Map<string, CompanyInfo>()
  private readonly departments = new Map<string, DepartmentInfo[]>()
  /** 暫停／封存進行中時，先把公司當成已暫停，避免這段時間又被排程 */
  private readonly companyOverride = new Map<string, CompanyInfo['status']>()
  private lastSnapshot: QuotaSnapshot | null = null
  private lastSnapshotJson = ''
  private readonly lastEmitted = new Map<string, string>()
  private lastSlotsJson = ''
  private pumpChain: Promise<void> = Promise.resolve()
  /**
   * 還沒寫完的檔案（工作紀錄、log、狀態檔）。close() 要等它們寫完：
   * 不然 runner 結束後才寫進去的事件會跟「刪掉資料目錄」撞在一起（Windows 上 rmdir 會 ENOTEMPTY）
   */
  private readonly pendingWrites = new Set<Promise<unknown>>()
  private pollTimer: NodeJS.Timeout | null = null
  /** 測試注入（PAO_TEST_FAULTS）排好還沒到時間的額度注入；沒開就一直是空的 */
  private readonly faultTimers = new Set<NodeJS.Timeout>()
  private closed = false
  /**
   * 夜間規則下開始的工作（docs/12）：09:00 換回白天規則時，這些工作讓它跑完；
   * 白天規則的「剩 ≤ 20%」等它們跑完才暫停（這段時間不開始新工作）
   */
  private readonly nightLaunched = new Set<string>()

  constructor(options: AgentRunManagerOptions) {
    this.o = options
    this.log = options.log ?? (() => {})
    this.now = options.now ?? (() => new Date())
    this.newRunId =
      options.newRunId ?? (() => `r-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`)
  }

  get settings(): AgentRunManagerSettings {
    return this.o.settings
  }

  get quotaProvider(): QuotaProvider {
    return this.o.quota
  }

  /** 載入存檔、開始定期查額度 */
  async init(options: { startPolling?: boolean } = {}): Promise<void> {
    this.state = await this.o.store.load()
    // 上次平台關掉時還在跑的工作：runner 已因 stdin 關閉而自行取消，重新排隊（下次是全新對話）
    const interrupted: AgentRun[] = []
    for (const r of this.state.runs) {
      if (r.status === 'running') {
        r.status = 'queued'
        interrupted.push(r)
        this.log('warn', `工作 ${r.id} 在平台重新啟動時中斷，重新排隊`)
      }
    }
    await this.refreshCompanies()
    await this.cleanupInterrupted(interrupted)
    await this.readQuota()
    await this.o.store.save(this.state)
    if (options.startPolling !== false) {
      this.pollTimer = setInterval(() => {
        void this.checkQuota().catch((err: unknown) =>
          this.log('error', `查額度失敗：${String(err)}`),
        )
      }, this.o.settings.quotaPollMs)
      this.pollTimer.unref()
    }
    void this.pump()
  }

  /**
   * 平台被直接砍掉（沒有走 close）時，容器裡上一次的程序不一定跟著結束（#102 實跑：中斷的整體驗收重跑時，
   * 上一次寫的腳本還在、連接埠上還有程序）。重跑前先把那件工作留下的程序與資料庫清掉；清不了只記下來，照樣重跑
   */
  private async cleanupInterrupted(runs: AgentRun[]): Promise<void> {
    const launcher = this.o.launcher
    if (!launcher.cleanupLeftovers) return
    for (const run of runs) {
      const company = this.companies.get(run.companyId)
      if (!company) continue
      const database = this.runDatabase(company, run.id)
      try {
        const r = await launcher.cleanupLeftovers({
          runId: run.id,
          containerName: company.containerName,
          ...(database ? { database } : {}),
        })
        this.log('info', `工作 ${run.id} 重跑前清掉上一次留下的：${r.note}`)
      } catch (err) {
        this.log('warn', `工作 ${run.id} 重跑前清不掉上一次留下的：${String(err)}`)
      }
    }
  }

  /** #103：有 PostgreSQL 而且在容器裡跑時，這件工作自己的資料庫 */
  private runDatabase(company: CompanyInfo, runId: string): { name: string; url: string } | null {
    const inContainer = this.o.launcher.kind === 'docker'
    return inContainer && normalizeEnvs(company.environment?.envs).includes('postgres')
      ? { name: pgRunDatabase(runId), url: pgDatabaseUrl(pgRunDatabase(runId)) }
      : null
  }

  /** 平台關閉：停止查額度；正在跑的請 runner 結束，下次啟動重新排隊 */
  async close(): Promise<void> {
    this.closed = true
    if (this.pollTimer) clearInterval(this.pollTimer)
    for (const t of this.faultTimers) clearTimeout(t)
    this.faultTimers.clear()
    const waits = [...this.procs.entries()].map(([runId, p]) => {
      const run = this.findRun(runId)
      if (run && run.status === 'running') this.interrupt(run, 'shutdown')
      return p.exited
    })
    await this.waitWithTimeout(waits, this.o.settings.cancelGraceMs + 2000)
    await this.waitWithTimeout([...this.cleanups], this.o.settings.cancelGraceMs + 2000)
    await this.flushWrites()
    await this.o.store.save(this.state)
  }

  /** 等所有還沒寫完的工作紀錄與狀態檔寫完 */
  async flushWrites(): Promise<void> {
    while (this.pendingWrites.size > 0) {
      await Promise.allSettled([...this.pendingWrites])
    }
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.pendingWrites.add(p)
    void p.finally(() => this.pendingWrites.delete(p)).catch(() => undefined)
    return p
  }

  /* ───────── 查詢 ───────── */

  slots(): SlotsInfo {
    return {
      used: this.state.runs.filter((r) => r.status === 'running').length,
      max: this.o.settings.maxConcurrent,
      queued: this.state.runs.filter((r) => r.status === 'queued').length,
    }
  }

  quotaStatus(): QuotaStatus {
    const status: QuotaStatus = {
      provider: this.o.quota.kind,
      snapshot: this.lastSnapshot,
      pauseAtPercent: this.o.settings.quotaPausePercent,
      paused: this.state.quotaPause,
    }
    if (this.o.nightRules) status.nightRules = this.nightRulesActive()
    return status
  }

  /** 現在是不是用夜間額度規則（docs/12） */
  nightRulesActive(): boolean {
    return this.o.nightRules?.() ?? false
  }

  /** 現在的規則算出來的額度問題（夜間：5 小時額度用完才算） */
  quotaProblemsNow(snap: QuotaSnapshot | null = this.lastSnapshot): QuotaProblems {
    return quotaProblems(snap, this.o.settings.quotaPausePercent, this.ruleOptions())
  }

  private ruleOptions(): QuotaRuleOptions {
    return {
      fiveHourHardOnly: this.nightRulesActive(),
      weeklyPausePercent: this.o.settings.quotaWeeklyPausePercent ?? null,
    }
  }

  /**
   * 09:00 換回白天規則時（docs/12）：還有夜間開始的工作在跑、而且只是「剩 ≤ 暫停線」（不是已達上限），
   * 先不暫停、不中斷，讓它們跑完；這段時間也不開始新工作
   */
  private deferForNightRuns(problems: QuotaProblems): boolean {
    if (this.nightRulesActive() || problems.hardLimit.length > 0) return false
    return this.state.runs.some((r) => r.status === 'running' && this.nightLaunched.has(r.id))
  }

  async listAgents(companyId?: string): Promise<AgentListResponse> {
    await this.refreshCompanies()
    const agents = this.computeStatuses().filter((a) => !companyId || a.companyId === companyId)
    return {
      agents,
      slots: this.slots(),
      quota: this.quotaStatus(),
      defaultMode: this.o.settings.defaultMode,
      auth: this.o.settings.auth,
    }
  }

  listRuns(filter: { companyId?: string; status?: RunStatus } = {}): AgentRun[] {
    return this.state.runs
      .filter(
        (r) =>
          (!filter.companyId || r.companyId === filter.companyId) &&
          (!filter.status || r.status === filter.status),
      )
      .sort((a, b) => b.seq - a.seq)
  }

  getRun(runId: string): AgentRun {
    const run = this.findRun(runId)
    if (!run) throw new ServiceError(404, 'RUN_NOT_FOUND', `找不到工作「${runId}」`)
    return run
  }

  async runEvents(runId: string): Promise<AgentEvent[]> {
    return this.o.store.readEvents(this.getRun(runId))
  }

  /* ───────── 開始、取消 ───────── */

  async startRun(key: AgentKey, body: unknown): Promise<AgentRun> {
    const parsed = startRunRequestSchema.safeParse(body ?? {}, { error: zhTW.localeError })
    if (!parsed.success) {
      throw new ServiceError(
        400,
        'INVALID_REQUEST',
        '開始工作的資料不對',
        parsed.error.issues.map((i) => ({ path: formatPath(i.path), message: i.message })),
      )
    }
    const req = parsed.data
    await this.refreshCompanies()
    const company = this.companies.get(key.companyId)
    if (!company) throw new ServiceError(404, 'COMPANY_NOT_FOUND', `找不到公司「${key.companyId}」`)
    if (company.status === 'archived') {
      throw new ServiceError(409, 'COMPANY_ARCHIVED', `公司「${company.name}」已封存，不能再派工作`)
    }
    const dept = (this.departments.get(key.companyId) ?? []).find((d) => d.id === key.departmentId)
    if (!dept) {
      throw new ServiceError(
        404,
        'DEPARTMENT_NOT_FOUND',
        `公司「${company.name}」沒有部門「${key.departmentId}」`,
      )
    }
    if (!dept.agents.some((a) => a.id === key.agentId)) {
      throw new ServiceError(
        404,
        'AGENT_NOT_FOUND',
        `部門「${dept.name}」沒有 agent「${key.agentId}」`,
      )
    }
    const mode = req.mode ?? this.o.settings.defaultMode
    if (mode === 'claude') {
      if (this.o.settings.auth === 'none') {
        throw new ServiceError(
          409,
          'CLAUDE_NOT_LOGGED_IN',
          '還沒設定 Claude 登入方式（PAO_CLAUDE_AUTH=none），目前只能用 fake 模式',
        )
      }
      if (this.o.launcher.kind !== 'docker') {
        throw new ServiceError(
          409,
          'CLAUDE_NEEDS_DOCKER',
          'claude 模式只能在公司容器裡跑（需要 Docker）',
        )
      }
    }
    // claude 模式：照部門設定帶工作說明與工具權限（沒有就不跑，不放寬）
    let claude: ClaudeJobOptions | null = null
    if (mode === 'claude') {
      claude = (await this.o.directory.claudeOptions?.(key, req.formatId)) ?? null
      // #94：這次工作只能寫指定的路徑（整體驗收在主線工作樹只能寫 verification/）
      if (claude?.toolProfile && req.restrictWritePaths) {
        claude = {
          ...claude,
          toolProfile: { ...claude.toolProfile, writePaths: [...req.restrictWritePaths] },
        }
      }
      if (!claude) {
        throw new ServiceError(
          409,
          'CLAUDE_NO_DEPARTMENT_CONFIG',
          `部門「${dept.name}」沒有可用的工作說明或工具權限設定，不能用 claude 模式`,
        )
      }
    }
    const k = agentKeyOf(key)
    const busy = this.state.runs.find(
      (r) =>
        agentKeyOf(r) === k &&
        (r.status === 'queued' || r.status === 'running' || r.status === 'paused'),
    )
    if (busy) {
      throw new ServiceError(
        409,
        'AGENT_BUSY',
        `這個 agent 已經有工作（${busy.id}，${busy.status}）`,
      )
    }
    const time = this.now().toISOString()
    const run: AgentRun = {
      id: this.newRunId(),
      ...key,
      prompt: req.prompt,
      mode,
      fake: mode === 'fake' ? fakeScriptSchema.parse(stripUndefined(req.fake ?? {})) : null,
      claude,
      workdir: req.workdir ?? null,
      status: 'queued',
      seq: this.state.nextSeq++,
      attempt: 0,
      pausedReason: null,
      createdAt: time,
      startedAt: null,
      finishedAt: null,
      outcome: null,
      summary: null,
      question: null,
      error: null,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      eventCount: 0,
    }
    this.state.runs.push(run)
    // 新工作（例如使用者回答問題後重派）會清掉「等使用者／等交付」
    this.setMeta(k, { state: 'idle', question: null, waitingFor: null })
    this.log('info', `新工作 ${run.id}：${k}（${mode}）`)
    this.changed(run)
    await this.pump()
    return run
  }

  async cancelRun(runId: string): Promise<AgentRun> {
    const run = this.getRun(runId)
    if (run.status === 'queued' || run.status === 'paused' || run.status === 'waiting_user') {
      run.status = 'cancelled'
      run.outcome = run.outcome ?? 'cancelled'
      run.pausedReason = null
      run.finishedAt = this.now().toISOString()
      this.setMeta(agentKeyOf(run), {
        state: 'idle',
        question: null,
        lastOutcome: 'cancelled',
        lastRunId: run.id,
      })
      this.changed(run)
      void this.pump()
      return run
    }
    if (run.status === 'running') {
      this.interrupt(run, 'user')
      return run
    }
    throw new ServiceError(409, 'RUN_FINISHED', `工作「${runId}」已經結束（${run.status}）`)
  }

  /** 流程引擎（#64）用：設定 agent 在等別的部門交付（不佔名額） */
  async setWaitingHandoff(key: AgentKey, waitingFor: string | null): Promise<AgentStatus> {
    return this.setIdleOrHandoff(key, 'waiting_handoff', waitingFor)
  }

  /** 流程引擎（#64）用：不丟錯地找一件工作 */
  peekRun(runId: string): AgentRun | undefined {
    return this.findRun(runId)
  }

  /** 這個 agent 有沒有進行中的工作（排隊／執行／暫停）；同一個 agent 一次只能一件 */
  hasActiveRun(key: AgentKey): boolean {
    const k = agentKeyOf(key)
    return this.state.runs.some(
      (r) =>
        agentKeyOf(r) === k &&
        (r.status === 'queued' || r.status === 'running' || r.status === 'paused'),
    )
  }

  /** 流程引擎用：平台記錄的等待狀態（沒有紀錄就是 null） */
  agentWaitState(
    key: AgentKey,
  ): { state: AgentMeta['state']; question: string | null; waitingFor: string | null } | null {
    const m = this.state.agents[agentKeyOf(key)]
    return m ? { state: m.state, question: m.question, waitingFor: m.waitingFor } : null
  }

  /**
   * 流程引擎用：設定等使用者／等交付／閒置（不佔名額）。
   * agent 有進行中的工作時不動（回 false），工作結束後流程引擎會再設一次。
   */
  applyWaitState(
    key: AgentKey,
    desired: { state: AgentMeta['state']; question: string | null; waitingFor: string | null },
  ): boolean {
    if (this.hasActiveRun(key)) return false
    const k = agentKeyOf(key)
    const cur = this.state.agents[k]
    if (
      cur &&
      cur.state === desired.state &&
      cur.question === desired.question &&
      cur.waitingFor === desired.waitingFor
    ) {
      return true
    }
    // 只取這三個欄位（呼叫端可能傳更多東西進來）
    this.setMeta(k, {
      state: desired.state,
      question: desired.question,
      waitingFor: desired.waitingFor,
    })
    this.persist()
    this.emitStatuses()
    return true
  }

  async setIdle(key: AgentKey): Promise<AgentStatus> {
    return this.setIdleOrHandoff(key, 'idle', null)
  }

  private async setIdleOrHandoff(
    key: AgentKey,
    state: 'idle' | 'waiting_handoff',
    waitingFor: string | null,
  ): Promise<AgentStatus> {
    await this.refreshCompanies()
    const k = agentKeyOf(key)
    const found = this.computeStatuses().find((a) => agentKeyOf(a) === k)
    if (!found) throw new ServiceError(404, 'AGENT_NOT_FOUND', `找不到 agent「${k}」`)
    this.setMeta(k, { state, waitingFor, question: null })
    this.persist()
    this.emitStatuses()
    return this.computeStatuses().find((a) => agentKeyOf(a) === k) as AgentStatus
  }

  /* ───────── 額度 ───────── */

  /** 查額度；到暫停線就暫停（定期執行，也可由 API 觸發） */
  async checkQuota(): Promise<QuotaStatus> {
    const snap = await this.readQuota()
    const problems = this.quotaProblemsNow(snap)
    if (!this.state.quotaPause && hasQuotaProblem(problems) && snap) {
      if (!this.deferForNightRuns(problems)) this.triggerQuotaPause(snap, problems)
    } else if (this.state.quotaPause && snap) {
      // 已經因為 % 暫停，之後才收到 rejected（已達上限）：改寫暫停原因（原本的留在 history）
      const known = new Set(this.state.quotaPause.hardLimit ?? [])
      if (problems.hardLimit.some((id) => !known.has(id))) this.upgradeQuotaPause(snap, problems)
    }
    return this.quotaStatus()
  }

  /**
   * claude 模式工作的 rate_limit 事件 → 額度來源（只有真的額度來源會收），收完馬上檢查要不要暫停。
   * 開發用 API（POST /api/dev/quota/rate-limit）也走這裡
   */
  async observeRateLimit(ev: RateLimitObservation): Promise<QuotaStatus> {
    const provider = this.o.quota
    if (!provider.observeRateLimit) return this.quotaStatus()
    // 測試注入的 5 小時額度用完還沒到重置時間：被中斷的工作收尾時送來的「還可以用」不能把它蓋掉
    // （真的用完時不會再收到 allowed）。真的 rejected 照樣收
    if (
      this.o.faults?.quotaHoldUntil() != null &&
      quotaWindowIdOf(ev.window) === 'fiveHour' &&
      ev.status !== 'rejected'
    ) {
      return this.quotaStatus()
    }
    try {
      await provider.observeRateLimit(ev)
    } catch (err) {
      this.log('error', `記錄額度失敗：${String(err)}`)
    }
    return this.checkQuota()
  }

  /**
   * 使用者按「恢復」：額度回到暫停線以上才可以。
   * 夜間規則時（docs/12）5 小時額度只要還沒用完就可以恢復；每週額度照樣要在暫停線以上。
   * 夜間自動恢復也走這裡（by = 'night-auto'）
   */
  async resumeAfterQuota(by: 'user' | 'night-auto' = 'user'): Promise<QuotaStatus> {
    if (!this.state.quotaPause) {
      throw new ServiceError(409, 'QUOTA_NOT_PAUSED', '目前沒有因為額度暫停')
    }
    const snap = await this.readQuota()
    const problems = this.quotaProblemsNow(snap)
    if (problems.hardLimit.length > 0) {
      throw new ServiceError(
        409,
        'QUOTA_STILL_LOW',
        `額度已達上限（${problems.hardLimit.map(quotaWindowLabel).join('、')}），重置前不能恢復`,
      )
    }
    if (problems.windows.length > 0) {
      const night = this.nightRulesActive()
      throw new ServiceError(
        409,
        'QUOTA_STILL_LOW',
        night && !problems.windows.includes('weekly')
          ? `5 小時額度已經用完，重置前不能恢復（夜間規則：5 小時額度沒有 ${this.o.settings.quotaPausePercent}% 暫停線）`
          : `額度還在 ${this.o.settings.quotaPausePercent}% 以下（${problems.windows.map(windowName).join('、')}），不能恢復`,
      )
    }
    this.state.quotaPause = null
    for (const r of this.state.runs) {
      if (r.status === 'paused' && r.pausedReason === 'quota') {
        r.status = 'queued'
        r.pausedReason = null
        this.publishRun(r)
      }
    }
    this.o.bus.publish({ type: 'quota.resumed', at: this.now().toISOString() })
    this.log(
      'info',
      by === 'night-auto' ? '夜間自動恢復：額度暫停解除' : '使用者恢復：額度暫停解除',
    )
    this.persist()
    this.emitStatuses()
    await this.pump()
    return this.quotaStatus()
  }

  /** 暫停原因的文字：有已達上限的額度就寫「額度已達上限」＋重置時間（台灣時間），否則「額度不足」 */
  private quotaPauseReason(snap: QuotaSnapshot, problems: QuotaProblems): string {
    const reason = this.realQuotaPauseReason(snap, problems)
    // 測試注入造成的暫停要看得出來（畫面、Telegram、晨報都引用這段文字）
    const injected =
      this.o.faults?.quotaHoldUntil() != null &&
      (problems.hardLimit.includes('fiveHour') || problems.windows.includes('fiveHour'))
    return injected
      ? `${TEST_FAULT_MARK}（5 小時額度是平台故意注入的，不是真的用完）${reason}`
      : reason
  }

  private realQuotaPauseReason(snap: QuotaSnapshot, problems: QuotaProblems): string {
    const detail = problems.windows
      .filter((w) => !problems.hardLimit.includes(w))
      .map((w) => `${windowName(w)}剩 ${snap[w]?.remainingPercent ?? '?'}%`)
      .join('、')
    const hard = problems.hardLimit.map(quotaWindowLabel).join('、')
    if (hard === '') {
      if (this.nightRulesActive() && !problems.windows.includes('weekly')) {
        // 夜間規則：5 小時額度沒有暫停線，會停一定是用完了（剩 0%）
        const resets = formatResets(snap.fiveHour?.resetsAt ?? null, this.o.settings.timeZone)
        return `5 小時額度已用完（${detail}，夜間規則），全部暫停${resets ? `，${resets}重置` : ''}，夜間會在重置後自動恢復`
      }
      return `額度不足（${detail}，暫停線 ${this.o.settings.quotaPausePercent}%），全部暫停，等使用者恢復`
    }
    const resets = quotaResetsText(
      { hardLimit: problems.hardLimit, snapshot: snap },
      this.o.settings.timeZone,
    )
    // 夜間規則、而且只有 5 小時額度已達上限：夜間模式會在重置後自動恢復（docs/12），不要寫「等使用者恢復」
    const nightAuto =
      this.nightRulesActive() &&
      problems.hardLimit.every((id) => id === 'fiveHour') &&
      !problems.windows.includes('weekly')
    return `額度已達上限（${hard}${detail ? `；${detail}` : ''}），全部暫停${resets ? `，${resets}重置` : ''}，${nightAuto ? '夜間會在重置後自動恢復' : '等使用者恢復'}`
  }

  /**
   * 暫停中又收到新的已達上限（例如先因每週剩 12% 暫停，之後 SDK 回報 rejected）：
   * 改寫暫停原因、合併 windows／hardLimit、換成新的額度快照；原本的原因放進 history。
   * 不會再中斷工作（暫停時已經都停了），但會再發一次 quota.paused（畫面與 Telegram 換成「已達上限」）
   */
  private upgradeQuotaPause(snap: QuotaSnapshot, problems: QuotaProblems): void {
    const prev = this.state.quotaPause
    if (!prev) return
    const merged: QuotaProblems = {
      windows: [...new Set([...prev.windows, ...problems.windows])],
      hardLimit: [...new Set([...(prev.hardLimit ?? []), ...problems.hardLimit])],
    }
    const at = this.now().toISOString()
    const pause = {
      ...prev,
      reason: this.quotaPauseReason(snap, merged),
      windows: merged.windows,
      hardLimit: merged.hardLimit,
      updatedAt: at,
      snapshot: snap,
      history: [
        ...(prev.history ?? []),
        {
          at: prev.updatedAt ?? prev.at,
          reason: prev.reason,
          windows: prev.windows,
          hardLimit: prev.hardLimit ?? [],
        },
      ],
    }
    this.state.quotaPause = pause
    this.log('warn', `暫停原因更新：${pause.reason}`, { before: prev.reason })
    this.o.bus.publish({ type: 'quota.paused', pause })
    this.persist()
  }

  /**
   * 測試注入 (D)：這件工作開始 delaySec 秒後（還在跑才做）送一筆 5 小時額度 rejected，
   * 之後的暫停、排自動恢復、恢復、重新排隊全部是原本的流程。沒開測試注入時直接返回
   */
  private armQuotaFault(run: AgentRun): void {
    const faults = this.o.faults
    if (!faults || !this.o.quota.observeRateLimit) return
    const t = faults.quotaTrigger(this.state.runs.length, run.departmentId)
    if (!t) return
    const timer = setTimeout(() => {
      this.faultTimers.delete(timer)
      // 這件已經結束了（或被別的原因中斷）：不注入，留給下一件
      if (this.closed || !this.procs.has(run.id) || run.status !== 'running') return
      if (faults.quotaTrigger(this.state.runs.length, run.departmentId) === null) return
      const resetsAt = Math.ceil((this.now().getTime() + t.resetInMinutes * 60_000) / 1000)
      faults.markQuota(run.id, resetsAt)
      this.writeInjectedNote(run, resetsAt)
      void this.injectRateLimit({
        status: 'rejected',
        window: 'five_hour',
        utilization: null,
        resetsAt,
      }).catch((err: unknown) =>
        this.log('error', `${TEST_FAULT_MARK}額度注入失敗：${String(err)}`),
      )
    }, t.delaySec * 1000)
    timer.unref()
    this.faultTimers.add(timer)
  }

  private writeInjectedNote(run: AgentRun, resetsAt: number): void {
    const proc = this.procs.get(run.id)
    if (!proc) return
    this.writeLog(
      run,
      proc,
      `[測試注入] 平台故意送出 5 小時額度 rejected（重置 ${new Date(resetsAt * 1000).toISOString()}）；這不是 Claude 回報的\n`,
    )
  }

  /** 測試注入的額度事件：不經過 observeRateLimit 的「注入期間不收 allowed」那一關 */
  private async injectRateLimit(ev: RateLimitObservation): Promise<QuotaStatus> {
    try {
      await this.o.quota.observeRateLimit?.(ev)
    } catch (err) {
      this.log('error', `記錄額度失敗：${String(err)}`)
    }
    return this.checkQuota()
  }

  private triggerQuotaPause(snap: QuotaSnapshot, problems: QuotaProblems): void {
    // 已經暫停了（例如輪詢與排程同時查到）：不重複暫停
    if (this.state.quotaPause) return
    const running = this.state.runs.filter((r) => r.status === 'running')
    const windows = problems.windows
    const reason = this.quotaPauseReason(snap, problems)
    const pause = {
      reason,
      windows,
      hardLimit: problems.hardLimit,
      at: this.now().toISOString(),
      snapshot: snap,
      interruptedRunIds: running.map((r) => r.id),
    }
    this.state.quotaPause = pause
    for (const r of running) this.interrupt(r, 'quota')
    this.log('warn', pause.reason, { interrupted: pause.interruptedRunIds })
    this.o.bus.publish({ type: 'quota.paused', pause })
    this.persist()
    this.emitStatuses()
  }

  private async readQuota(): Promise<QuotaSnapshot | null> {
    try {
      const snap = await this.o.quota.get()
      this.lastSnapshot = snap
      const json = JSON.stringify(snap)
      if (snap && json !== this.lastSnapshotJson) {
        this.lastSnapshotJson = json
        this.o.bus.publish({ type: 'quota.updated', snapshot: snap })
      }
      return snap
    } catch (err) {
      this.log('error', `讀額度失敗：${String(err)}`)
      return this.lastSnapshot
    }
  }

  /* ───────── 公司暫停／恢復／封存（CompanyService 的 hooks） ───────── */

  async pauseCompany(companyId: string): Promise<void> {
    this.companyOverride.set(companyId, 'paused')
    this.applyOverrides()
    const waits = this.state.runs
      .filter((r) => r.companyId === companyId && r.status === 'running')
      .map((r) => {
        this.interrupt(r, 'company')
        return this.procs.get(r.id)?.exited ?? Promise.resolve()
      })
    this.emitStatuses()
    await this.waitWithTimeout(waits, this.o.settings.cancelGraceMs + 2000)
  }

  /** 公司資料改了（例如優先設定）：重讀公司清單、重算排隊位置並通知畫面，有空名額就開始下一件 */
  async companiesChanged(): Promise<void> {
    await this.refreshCompanies()
    this.emitStatuses()
    await this.pump()
  }

  /** 公司的部門設定換了（#89 升級／還原）：丟掉快取的部門清單，重讀並通知畫面 */
  async companyConfigChanged(companyId: string): Promise<void> {
    this.departments.delete(companyId)
    await this.companiesChanged()
  }

  async resumeCompany(companyId: string): Promise<void> {
    this.companyOverride.delete(companyId)
    await this.refreshCompanies()
    for (const r of this.state.runs) {
      if (r.companyId === companyId && r.status === 'paused' && r.pausedReason === 'company') {
        r.status = 'queued'
        r.pausedReason = null
        this.publishRun(r)
      }
    }
    this.persist()
    this.emitStatuses()
    await this.pump()
  }

  async archiveCompany(companyId: string): Promise<void> {
    this.companyOverride.set(companyId, 'archived')
    this.applyOverrides()
    const waits: Array<Promise<void>> = []
    for (const r of this.state.runs.filter((x) => x.companyId === companyId)) {
      if (r.status === 'running') {
        this.interrupt(r, 'user')
        waits.push(this.procs.get(r.id)?.exited ?? Promise.resolve())
      } else if (r.status === 'queued' || r.status === 'paused') {
        r.status = 'cancelled'
        r.outcome = 'cancelled'
        r.finishedAt = this.now().toISOString()
        this.publishRun(r)
      }
    }
    this.persist()
    await this.waitWithTimeout(waits, this.o.settings.cancelGraceMs + 2000)
  }

  /* ───────── 排程 ───────── */

  /** 有空名額就依排隊規則開始下一件（依序執行，不會同時開超過名額） */
  pump(): Promise<void> {
    this.pumpChain = this.pumpChain
      .then(() => this.pumpOnce())
      .catch((err: unknown) => this.log('error', `排程失敗：${String(err)}`))
    return this.pumpChain
  }

  private async pumpOnce(): Promise<void> {
    if (this.closed || this.state.quotaPause) return
    const slots = this.slots()
    if (slots.queued === 0 || slots.used >= slots.max) return
    await this.refreshCompanies()
    // 每次開始新工作前先看額度
    const snap = await this.readQuota()
    const problems = this.quotaProblemsNow(snap)
    if (hasQuotaProblem(problems) && snap) {
      // 09:00 後夜間開始的工作還在跑：先不暫停，也不開始新工作（docs/12）
      if (!this.deferForNightRuns(problems)) this.triggerQuotaPause(snap, problems)
      return
    }
    const toStart = pickRunsToStart(
      this.state.runs,
      this.companies,
      this.slots().used,
      this.o.settings.maxConcurrent,
      this.state.quotaPause !== null,
    )
    for (const run of toStart) this.launch(run)
  }

  private launch(run: AgentRun): void {
    const company = this.companies.get(run.companyId)
    if (!company) return
    run.status = 'running'
    run.attempt += 1
    run.startedAt = this.now().toISOString()
    run.finishedAt = null
    run.outcome = null
    run.summary = null
    run.question = null
    run.error = null
    run.pausedReason = null
    // 分一段沒人在用的連接埠（寫進工作內容，也放進 runner 的環境變數）
    let portBlock: number | null = null
    const portCfg = this.o.settings.ports
    const needsPorts = run.mode === 'fake' || run.claude?.toolProfile?.bash.policy !== 'none'
    if (portCfg && needsPorts) {
      portBlock = 0
      while (this.portBlocks.has(portBlock)) portBlock += 1
      if (portCfg.base + (portBlock + 1) * portCfg.count > 65_000) portBlock = null
    }
    const ports =
      portCfg && portBlock !== null
        ? { base: portCfg.base + portBlock * portCfg.count, count: portCfg.count }
        : null
    // #103：這家公司的環境（裝了什麼、PostgreSQL 怎麼連）每次派工都附；有 PostgreSQL 而且在容器裡跑，這次工作有自己的資料庫名稱
    const inContainer = this.o.launcher.kind === 'docker'
    const envs = normalizeEnvs(company.environment?.envs)
    const database = this.runDatabase(company, run.id)
    const envSection = company.environment
      ? describeCompanyEnvironment({
          envs,
          probe: company.environment.probe,
          inContainer,
          runDatabase: database?.name ?? null,
        })
      : null
    if (ports || envSection) {
      run.prompt = withRunSections(run.prompt, envSection, ports).slice(0, 100_000)
    }
    const job: RunnerJob = {
      v: 1,
      runId: run.id,
      mode: run.mode,
      prompt: run.prompt,
      cwd: runCwd(
        this.o.launcher.kind === 'docker'
          ? this.o.settings.containerWorkspace
          : this.o.directory.workspaceDir(run.companyId),
        run.workdir,
        this.o.launcher.kind === 'docker',
      ),
    }
    if (run.fake) job.fake = run.fake
    if (run.mode === 'claude' && run.claude) job.claude = run.claude
    if (ports) job.ports = ports
    let handle: RunnerHandle
    try {
      handle = this.o.launcher.launch({
        job,
        companyId: run.companyId,
        containerName: company.containerName,
        ...(database ? { database } : {}),
      })
    } catch (err) {
      run.status = 'failed'
      run.error = `無法啟動 runner：${err instanceof Error ? err.message : String(err)}`
      run.finishedAt = this.now().toISOString()
      this.setMeta(agentKeyOf(run), { state: 'idle', lastOutcome: 'failed', lastRunId: run.id })
      this.log('error', run.error)
      this.changed(run)
      this.notifyFailure(run, { cause: 'launch', exitCode: null, detail: run.error })
      return
    }
    let resolveExited: () => void = () => {}
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve
    })
    const proc: ProcState = {
      handle,
      interrupt: null,
      finish: null,
      killTimer: null,
      writeChain: Promise.resolve(),
      stderrTail: '',
      invalidLines: 0,
      exited,
      resolveExited,
      portBlock,
    }
    if (portBlock !== null) this.portBlocks.add(portBlock)
    this.procs.set(run.id, proc)
    if (this.nightRulesActive()) this.nightLaunched.add(run.id)
    else this.nightLaunched.delete(run.id)
    this.log('info', `開始工作 ${run.id}（第 ${run.attempt} 次，全新對話）：${handle.description}`)
    this.armQuotaFault(run)
    const splitter = new LineSplitter()
    handle.onStdout((chunk) => {
      for (const line of splitter.push(chunk)) this.onLine(run, proc, line)
    })
    handle.onStderr((chunk) => {
      proc.stderrTail = (proc.stderrTail + chunk).slice(-2000)
      this.writeLog(run, proc, chunk)
    })
    handle.onExit((info) => {
      for (const line of splitter.end()) this.onLine(run, proc, line)
      this.onExit(run, proc, info)
    })
    this.changed(run)
  }

  private onLine(run: AgentRun, proc: ProcState, line: string): void {
    const parsed = parseAgentEventLine(line)
    if (parsed === null) return
    if (!parsed.ok) {
      proc.invalidLines += 1
      this.writeLog(run, proc, `[看不懂的輸出] ${parsed.reason}：${parsed.line}`)
      return
    }
    const ev = parsed.event
    run.eventCount += 1
    proc.writeChain = this.track(
      proc.writeChain
        .then(() => this.o.store.appendEvent(run, ev))
        .catch((err: unknown) => this.log('error', `寫工作紀錄失敗：${String(err)}`)),
    )
    this.o.bus.publish({
      type: 'run.event',
      runId: run.id,
      companyId: run.companyId,
      departmentId: run.departmentId,
      agentId: run.agentId,
      event: ev,
    })
    switch (ev.type) {
      case 'tool.started':
        this.activities.set(run.id, { tool: ev.tool, kind: ev.kind, detail: ev.detail })
        this.emitStatuses()
        break
      case 'tool.finished':
        this.activities.set(run.id, null)
        this.emitStatuses()
        break
      case 'usage':
        run.usage = {
          inputTokens: run.usage.inputTokens + (ev.inputTokens ?? 0),
          outputTokens: run.usage.outputTokens + (ev.outputTokens ?? 0),
          costUsd: run.usage.costUsd + (ev.costUsd ?? 0),
        }
        break
      case 'error':
        if (ev.fatal) run.error = ev.message
        break
      case 'waiting.user':
        run.question = ev.question
        if (run.status === 'running' && proc.interrupt === null) {
          // 等使用者不佔名額：馬上釋放，讓下一個排隊的開始
          run.status = 'waiting_user'
          this.activities.delete(run.id)
          this.setMeta(agentKeyOf(run), {
            state: 'waiting_user',
            question: ev.question,
            lastRunId: run.id,
          })
          this.scheduleKill(proc)
          this.changed(run)
          void this.pump()
        }
        break
      case 'rate_limit':
        // 只有 claude 模式的事件算真的額度；假 agent 的事件不能改真的額度
        if (run.mode === 'claude') {
          void this.observeRateLimit({
            status: ev.status,
            window: ev.window,
            utilization: ev.utilization,
            resetsAt: ev.resetsAt,
          }).catch((err: unknown) => this.log('error', `處理額度事件失敗：${String(err)}`))
        }
        break
      case 'session.finished':
        proc.finish = ev
        run.outcome = ev.outcome
        run.summary = ev.summary
        this.scheduleKill(proc)
        break
      default:
        break
    }
  }

  private onExit(
    run: AgentRun,
    proc: ProcState,
    info: { code: number | null; error: string | null },
  ): void {
    if (proc.killTimer) clearTimeout(proc.killTimer)
    this.procs.delete(run.id)
    this.activities.delete(run.id)
    const fin = proc.finish
    const k = agentKeyOf(run)
    const time = this.now().toISOString()
    if (run.status === 'waiting_user') {
      run.finishedAt = time
      this.setMeta(k, { lastOutcome: fin?.outcome ?? 'ok', lastRunId: run.id })
    } else if (proc.interrupt === 'quota' || proc.interrupt === 'company') {
      const reason = proc.interrupt
      const stillPaused =
        reason === 'quota'
          ? this.state.quotaPause !== null
          : this.companies.get(run.companyId)?.status !== 'active'
      // 被暫停：之後恢復時從頭開一個新對話（不接續）
      run.status = stillPaused ? 'paused' : 'queued'
      run.pausedReason = stillPaused ? reason : null
      run.outcome = fin?.outcome ?? 'cancelled'
      run.summary = fin?.summary ?? null
      this.setMeta(k, { state: 'idle', lastOutcome: 'cancelled', lastRunId: run.id })
    } else if (proc.interrupt === 'shutdown') {
      run.status = 'queued'
    } else if (fin) {
      run.status =
        fin.outcome === 'ok' ? 'succeeded' : fin.outcome === 'failed' ? 'failed' : 'cancelled'
      run.finishedAt = time
      this.setMeta(k, { state: 'idle', lastOutcome: fin.outcome, lastRunId: run.id })
    } else {
      run.status = proc.interrupt === 'user' ? 'cancelled' : 'failed'
      run.outcome = proc.interrupt === 'user' ? 'cancelled' : 'failed'
      if (run.status === 'failed') {
        const tail = proc.stderrTail.trim().split('\n').slice(-3).join(' / ')
        run.error =
          run.error ??
          `runner 結束了但沒有回報結果（結束代碼 ${info.code ?? '無'}${info.error ? `，${info.error}` : ''}）${tail ? `：${tail}` : ''}`
      }
      run.finishedAt = time
      this.setMeta(k, { state: 'idle', lastOutcome: run.outcome, lastRunId: run.id })
    }
    if (proc.invalidLines > 0) {
      this.log('warn', `工作 ${run.id} 有 ${proc.invalidLines} 行看不懂的輸出（已記在 .log）`)
    }
    this.log('info', `工作 ${run.id} 結束：${run.status}${run.error ? `（${run.error}）` : ''}`)
    const wasNight = this.nightLaunched.delete(run.id)
    this.changed(run)
    if (run.status === 'failed') {
      this.notifyFailure(run, {
        cause: fin ? 'reported' : 'crash',
        exitCode: info.code,
        detail: run.error ?? info.error ?? run.summary ?? '',
      })
    } else if (run.status === 'succeeded') {
      try {
        this.o.failures?.runSucceeded(run)
      } catch (err) {
        this.log('error', `重大失敗偵測出錯：${String(err)}`)
      }
    }
    // 這次工作留下的程序（忘了關的伺服器等）：清掉之後才把連接埠區段讓給下一件
    const cleaning = (proc.handle.cleanup ? proc.handle.cleanup() : Promise.resolve(null))
      .then((r) => {
        if (r && (r.killed !== 0 || r.note.includes('資料庫')))
          this.log('info', `工作 ${run.id} 結束後清理：${r.note}`)
      })
      .catch((err: unknown) => this.log('warn', `工作 ${run.id} 結束後清理失敗：${String(err)}`))
      .then(() => {
        if (proc.portBlock !== null) this.portBlocks.delete(proc.portBlock)
        this.cleanups.delete(cleaning)
      })
    this.cleanups.add(cleaning)
    proc.resolveExited()
    // 夜間開始的最後一件跑完：白天規則該暫停就暫停（排隊是空的時候 pump 不會查額度）
    if (wasNight && !this.nightRulesActive() && !this.closed) {
      void this.checkQuota().catch((err: unknown) =>
        this.log('error', `查額度失敗：${String(err)}`),
      )
    }
    void this.pump()
  }

  private interrupt(run: AgentRun, reason: Interrupt): void {
    const proc = this.procs.get(run.id)
    if (!proc) return
    // 先記下的原因優先（例如額度暫停後使用者又按取消，仍算取消）
    if (proc.interrupt === null || reason === 'user') proc.interrupt = reason
    proc.handle.requestCancel()
    this.scheduleKill(proc)
  }

  private scheduleKill(proc: ProcState): void {
    if (proc.killTimer) return
    proc.killTimer = setTimeout(() => {
      this.log('warn', 'runner 沒有在時間內結束，強制結束')
      void proc.handle.kill()
    }, this.o.settings.cancelGraceMs)
    proc.killTimer.unref()
  }

  /* ───────── 內部：狀態、存檔、發事件 ───────── */

  private findRun(runId: string): AgentRun | undefined {
    return this.state.runs.find((r) => r.id === runId)
  }

  private setMeta(key: string, patch: Partial<AgentMeta>): void {
    const prev: AgentMeta = this.state.agents[key] ?? {
      state: 'idle',
      question: null,
      waitingFor: null,
      lastOutcome: null,
      lastRunId: null,
      updatedAt: this.now().toISOString(),
    }
    this.state.agents[key] = { ...prev, ...patch, updatedAt: this.now().toISOString() }
  }

  private async refreshCompanies(): Promise<void> {
    const list = await this.o.directory.list()
    const map = new Map<string, CompanyInfo>()
    for (const c of list) map.set(c.id, { ...c })
    this.companies = map
    this.applyOverrides()
    for (const c of list) {
      if (c.status === 'archived' || this.departments.has(c.id)) continue
      try {
        this.departments.set(c.id, await this.o.directory.departments(c.id))
      } catch (err) {
        this.log(
          'warn',
          `讀不到公司「${c.id}」的部門設定：${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  private applyOverrides(): void {
    for (const [id, status] of this.companyOverride) {
      const c = this.companies.get(id)
      if (!c) continue
      // 暫停中的覆寫在資料也變成暫停後就不需要了，但留著無妨；恢復時會清掉
      c.status = status
    }
  }

  private computeStatuses(): AgentStatus[] {
    return computeAgentStatuses({
      companies: this.companies,
      departments: this.departments,
      runs: this.state.runs,
      meta: new Map(Object.entries(this.state.agents)),
      activities: this.activities,
      quotaPaused: this.state.quotaPause !== null,
      now: this.now().toISOString(),
    })
  }

  private persist(): void {
    void this.track(
      this.o.store.save(this.state).catch((err: unknown) => {
        try {
          this.o.failures?.persistFailed('agent 狀態檔（agent-runtime/state.json）', err)
        } catch (e) {
          this.log('error', `重大失敗偵測出錯：${String(e)}`)
        }
      }),
    )
  }

  private notifyFailure(run: AgentRun, info: RunFailureInfo): void {
    try {
      this.o.failures?.runFailed({ ...run }, info)
    } catch (err) {
      this.log('error', `重大失敗偵測出錯：${String(err)}`)
    }
  }

  private publishRun(run: AgentRun): void {
    this.o.bus.publish({ type: 'run.updated', run: { ...run } })
  }

  /** 工作有變化：存檔、發 run.updated、發有變的 agent 狀態與名額 */
  private changed(run: AgentRun): void {
    this.persist()
    this.publishRun(run)
    this.emitStatuses()
  }

  private emitStatuses(): void {
    for (const a of this.computeStatuses()) {
      const k = agentKeyOf(a)
      // updatedAt 不算變化（只有狀態內容變了才發）
      const json = JSON.stringify({ ...a, updatedAt: '' })
      if (this.lastEmitted.get(k) !== json) {
        this.lastEmitted.set(k, json)
        this.o.bus.publish({ type: 'agent.status', agent: a })
      }
    }
    const slots = this.slots()
    const json = JSON.stringify(slots)
    if (json !== this.lastSlotsJson) {
      this.lastSlotsJson = json
      this.o.bus.publish({ type: 'slots.updated', ...slots })
    }
  }

  private writeLog(run: AgentRun, proc: ProcState, text: string): void {
    proc.writeChain = this.track(
      proc.writeChain
        .then(() => this.o.store.appendLog(run, text))
        .catch((err: unknown) => this.log('error', `寫工作紀錄失敗：${String(err)}`)),
    )
  }

  private async waitWithTimeout(waits: Array<Promise<void>>, ms: number): Promise<void> {
    if (waits.length === 0) return
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.all(waits),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
      }),
    ])
    if (timer) clearTimeout(timer)
  }
}

/** 這次工作的工作目錄：工作區（容器裡 /workspace 或主機上的資料夾）＋選用的子目錄（例如 .worktrees/wi-1） */
export function runCwd(base: string, workdir: string | null, posixPaths: boolean): string {
  if (!workdir) return base
  return posixPaths ? posix.join(base, workdir) : join(base, workdir)
}

function formatResets(iso: string | null, timeZone?: string): string | null {
  return quotaResetsText(
    {
      hardLimit: ['fiveHour'],
      snapshot: {
        source: 'x',
        fiveHour: { remainingPercent: 0, resetsAt: iso },
        weekly: null,
        updatedAt: new Date(0).toISOString(),
      },
    },
    timeZone,
  )
}

function windowName(w: 'fiveHour' | 'weekly'): string {
  return w === 'fiveHour' ? '5 小時額度' : '每週額度'
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>
}
