import { randomBytes } from 'node:crypto'
import {
  agentFormatId,
  agentToolProfileId,
  answerQuestionRequestSchema,
  approvePlanRequestSchema,
  changeRequestCreateSchema,
  acceptanceCounts,
  checkAcceptanceCoverage,
  checkArchitectureForGate,
  checkDeliverableDetails,
  describeAcceptance,
  describeBaseline,
  summarizeBaseline,
  testsAcceptable,
  newFailures,
  CASE_KIND_NAMES,
  OPTIMIZE_GOAL_SCOPE_NAMES,
  checkOptimizationMetrics,
  checkPlanForGate,
  compareOptimizationMetrics,
  describeOptimizationMetric,
  optimizationKey,
  OPTIMIZATION_SCOPE_NAMES,
  checkScheduleRoles,
  checkScheduleCoverage,
  checkScheduleScaffold,
  applyCommandsPatch,
  dueAfterMinutesOf,
  estimateMinutesOf,
  createCaseRequestSchema,
  parseDetails,
  skillDecisionRequestSchema,
  decideChangeRequestSchema,
  fakeCaseScriptSchema,
  formatPath,
  normalizeEnvs,
  returnRequestSchema,
  summarizeCase,
} from '@pixel-ai-office/shared'
import type {
  AcceptanceCriterionResult,
  AcceptanceRound,
  AgentConfig,
  AgentKey,
  AgentMode,
  AgentRun,
  BaselineContext,
  CasePullRequest,
  CaseGate,
  CaseMismatch,
  CaseQuestion,
  CaseSummary,
  ChangeRequest,
  CompanyEnvId,
  Deliverable,
  DeliverableFormat,
  DepartmentConfig,
  FakeAction,
  FakeResultSpec,
  FlowCase,
  FlowConfig,
  FlowNode,
  FlowStep,
  Handoff,
  HandoffParty,
  ImpactAssessment,
  InboxResponse,
  OptimizationScope,
  OptimizationTrigger,
  LateWorkItem,
  MismatchReport,
  PlatformEvent,
  ProjectCommands,
  QuestionChoice,
  QuestionKind,
  Reassignment,
  RequirementVersion,
  RequirementVersionsResponse,
  TimelineEntry,
  WorkItem,
  WorkItemOptimization,
  WorkItemSpec,
} from '@pixel-ai-office/shared'
import { z } from 'zod'
import type { AgentRunManager, Logger } from '../agents/agentRunManager.ts'
import type { EventBus } from '../agents/eventBus.ts'
import { agentKeyOf } from '../agents/scheduler.ts'
import { ServiceError } from '../companies/companyService.ts'
import { ConfigLoadError } from '../configLoader.ts'
import type { CaseStore } from './caseStore.ts'
import { checkFakeScript } from './flowDirectory.ts'
import type { FlowCompanyConfig, FlowDirectory } from './flowDirectory.ts'
import {
  feedsGate,
  findDepartment,
  findFlow,
  findNode,
  joinNode,
  knownWorkRoles,
  outEdges,
  roleCandidates,
  roleNeedsUi,
  ownerDepartmentId,
  requirementsDepartment,
  allowedRequests,
  requirementsNode,
  resolveRequest,
  splitTarget,
  startNode,
} from './flowGraph.ts'
import type { DepartmentNode } from './flowGraph.ts'
import { buildPrompt } from './prompt.ts'
import type { DocumentStore } from '../library/documentStore.ts'
import type { ResearchIndex } from '../library/researchIndex.ts'
import { SkillLibraryError } from '../library/skillLibrary.ts'
import type { SkillLibrary } from '../library/skillLibrary.ts'
import type { CommitResult, SyncResult, TreeState, WorkspaceGitApi } from './workspaceGit.ts'
import { TEST_FAULT_MARK } from '../testFaults.ts'
import type { TestFaults } from '../testFaults.ts'
import { WORKSPACE_DOC_DIR } from '../library/documentStore.ts'
import {
  changedDirtyPaths,
  describeFindings,
  findViolations,
  hasViolation,
} from './worktreeGuard.ts'
import type { GuardSnapshot, MainWriter } from './worktreeGuard.ts'

/**
 * 流程引擎（#64）：照各公司的 flows.json＋departments.json 推動案件。
 *
 * - 使用者提出想法 → 案件負責部門（入口流程起點後第一個部門，預設專案經理）開案 → 照流程圖一關一關派
 * - 每次派工作都是新的 agent 對話（AgentRunManager），交付回來（deliverable 事件）再決定下一關
 * - 退件照 reject 邊退回；同一項退件到上限、或 agent 卡住太久 → 案件負責部門找使用者
 * - 只有 canContactUser 的部門能直接問使用者；其他部門的問題由案件負責部門轉
 * - 規劃書經使用者確認關卡（userGate，公司設定可關掉）；整個流程走完要使用者點頭才結案
 * - 文件部門（receivesAllDeliverables）每一關都收到副本；技能部門（reachableFromAnyDepartment）任何部門都能找
 *
 * 所有改變都依序執行（serial），做完一批就派出等待中的步驟、同步 agent 狀態、存檔、發 SSE 事件。
 */

export interface FlowEngineSettings {
  /** 同一個工作項目退件幾次就找使用者（預設 3） */
  maxRejects: number
  /** 執行中幾分鐘沒有進度就算卡住（預設 30） */
  stuckMinutes: number
  /** 等使用者的事情幾小時提醒一次（預設 24） */
  reminderHours: number
  /** 多久檢查一次卡住與提醒（毫秒）；0 = 不自動檢查（測試手動呼叫 tick） */
  tickMs: number
  /** 派工作用的模式（跟 agent 執行層的預設模式一樣） */
  mode: AgentMode
  /**
   * #92：一個案件最多幾個優化工作項目（排程排的、驗證／審查提出的、整體優化都算；預設 3）。
   * 用完了驗證／審查再提出的優化需求與整體優化就不開，只記在時間軸
   */
  maxOptimizationItems?: number
  /** #101：優化案件（kind=optimize）最多幾個優化工作項目（預設 8）；整個案件都是優化，不另外排整體優化 */
  optimizeCaseMaxItems?: number
  /**
   * #95：假 agent 真的在工作目錄寫檔、commit、合併（假劇本的 actions）。只有 git 在主機上跑
   * （PAO_WORKSPACE_GIT=host，沒有 Docker 的假模式端到端）才開；舊的容器映像檔裡的 runner 不認得 actions
   */
  fakeGitActions?: boolean
}

/** #92 優化工程師負責的工作項目角色 */
export const OPTIMIZATION_ROLE = 'optimization'
/** #92 開發工作項目少於這個數字的小案件不排整體優化 */
export const HOLISTIC_MIN_DEV_ITEMS = 3
/** #92 一個案件預設最多幾個優化工作項目 */
export const DEFAULT_MAX_OPTIMIZATION_ITEMS = 3
/** #101 優化案件預設最多幾個優化工作項目 */
export const DEFAULT_OPTIMIZE_CASE_MAX_ITEMS = 8
/** #101 基準的交付格式；基準報告不合格時平台最多退回重交幾次（之後案件照常繼續、沒有基準） */
export const BASELINE_FORMAT = 'baseline-report'

/**
 * #103：基準那一步照這家公司的環境要多跑什麼。有 Python 就跑 Python 的測試、有 PostgreSQL 就跑要資料庫的測試；
 * 沒有的環境不寫（那些測試照「跑不起來」處理，記在 notVerifiable）
 */
export function baselineEnvLines(envs: readonly CompanyEnvId[]): string[] {
  const list = normalizeEnvs(envs)
  const out: string[] = []
  if (list.includes('python')) {
    out.push(
      '- **這家公司有 Python**：專案有 Python 的部分（`pyproject.toml`、`requirements*.txt`…）就照專案的做法裝與跑——在主線工作樹**外面**建虛擬環境（例如 `python3 -m venv /tmp/baseline-venv`，不要在專案資料夾裡留下 `.venv`），裝相依套件，跑專案的測試（pytest／unittest…）。安裝與測試各寫一筆 `commands`（`summary` 註明是 Python 的）。',
    )
  }
  if (list.includes('postgres')) {
    out.push(
      '- **這家公司有 PostgreSQL**：專案的測試要資料庫的，照「這家公司的環境」先 `createdb "$PAO_PG_DATABASE"`，用環境變數把連線指到它（專案讀 `DATABASE_URL` 就在指令前面加 `DATABASE_URL="$PAO_DATABASE_URL"`；專案有自己的變數名稱就照它的），有 migration 就照專案的指令先跑，再跑測試。**不要改專案的設定檔**。要資料庫的測試因此跑得起來，就不要寫成 not-runnable。做完 `dropdb "$PAO_PG_DATABASE"`。',
    )
  }
  if (list.includes('cpp')) {
    out.push(
      '- **這家公司有 CMake**：專案有 `CMakeLists.txt` 就照專案的做法設定與建置（建置資料夾放在 `/tmp` 底下，例如 `cmake -S . -B /tmp/baseline-build -G Ninja && cmake --build /tmp/baseline-build`），有測試就跑 `ctest --test-dir /tmp/baseline-build --output-on-failure`；建置寫一筆 `kind` 是 build 的 `commands`，測試寫一筆 test。',
    )
  }
  return out
}
const BASELINE_MAX_RETRIES = 2
const BASELINE_FORMAT_FALLBACK: DeliverableFormat = {
  id: BASELINE_FORMAT,
  name: '基準報告',
  sections: [
    '每個指令的結果',
    '基準就失敗的測試',
    '這個環境沒辦法驗證的',
    '做了什麼',
    '還缺什麼',
    '要注意什麼',
  ],
}
/** #94 整體驗收的交付格式、退件次數的 key、驗證的人在主線工作樹能寫的範圍 */
export const ACCEPTANCE_FORMAT = 'acceptance-report'
const ACCEPTANCE_KEY = 'acceptance'

/** 專案的指令裡寫 null 的步驟：工作內容明講「沒有這一步，跳過」，不留空白的指令給人去跑（#105） */
const NO_INSTALL_STEP =
  '（沒有安裝步驟：這個專案不用安裝，跳過這一步，不要自己找指令來裝；寫文件時照寫「不用安裝」）'
const NO_BUILD_STEP = '（沒有建置步驟，跳過這一步）'
const NO_START_STEP = '（沒有要啟動的服務，跳過這一步）'
const ACCEPTANCE_WRITE_GLOBS = ['verification/**'] as const
/** 公司設定還沒有 acceptance-report 這個格式時（自己加了整體驗收節點的舊設定）用的段落 */
const ACCEPTANCE_FORMAT_FALLBACK: DeliverableFormat = {
  id: ACCEPTANCE_FORMAT,
  name: '整體驗收報告',
  sections: [
    '每項驗收條件的結果',
    '完整測試與建置的指令與結果',
    '做了什麼',
    '還缺什麼',
    '要注意什麼',
  ],
}
/** 有畫面的工作角色（跟畫面有關的優化由畫面驗證員驗證） */
const UI_WORK_ROLES = new Set(['frontend', 'ui-ux', 'interaction'])

export interface FlowEngineOptions {
  manager: AgentRunManager
  bus: EventBus
  directory: FlowDirectory
  store: CaseStore
  settings: FlowEngineSettings
  now?: () => Date
  newCaseId?: () => string
  log?: Logger
  /** 共用技能庫（#69）：有給才走「草稿 → 審查 → 驗證 →（外來）使用者點頭 → 放進技能庫」 */
  skills?: SkillLibrary
  /** 共用研究報告索引（#69）：資料蒐集部的報告收進來、檢查 reusedReports、提示裡附他公司報告 */
  research?: ResearchIndex
  /** 文件部門的文件（#69）：交接文件＋白話摘要存檔、寫進公司工作區 docs/ */
  documents?: DocumentStore
  /**
   * 公司工作區的 git（#70 第二次試跑）：有給才①每個開發工作項目一個 git worktree、
   * ②交付後把 docs/、verification/ commit 起來、③審查通過前確認工作分支真的合併進 main
   */
  git?: WorkspaceGitApi
  /**
   * 測試用：故意製造狀況（PAO_TEST_FAULTS，server/src/testFaults.ts）。
   * 沒開 = 不給（undefined／null），下面所有 `this.o.faults?.…` 都不會做任何事
   */
  faults?: TestFaults | null
}

const TERMINAL_RUN = new Set<AgentRun['status']>([
  'succeeded',
  'failed',
  'cancelled',
  'waiting_user',
])
const zhTW = z.locales.zhTW()
const OPEN_CHANGE = new Set<ChangeRequest['status']>(['drafting', 'assessing', 'waiting_user'])

type HandoffInit = Partial<Omit<Handoff, 'id' | 'caseId' | 'companyId' | 'createdAt'>> &
  Pick<Handoff, 'kind' | 'from' | 'to'>

type WaitDesired = {
  key: AgentKey
  state: 'idle' | 'waiting_user' | 'waiting_handoff'
  question: string | null
  waitingFor: string | null
}

const USER: HandoffParty = { kind: 'user', departmentId: null, agentId: null, nodeId: null }
const PLATFORM: HandoffParty = { kind: 'platform', departmentId: null, agentId: null, nodeId: null }

/**
 * 找使用者時問題裡寫的「可以選…」：只列真的有的選項
 * （實跑時沒有同職能的人可以改派、選項裡沒有改派，問題卻寫「可以選改派」）
 */
export function escalationOptionsText(choices: readonly QuestionChoice[]): string {
  const ids = new Set(choices.map((x) => x.id))
  const names = [
    ids.has('reassign') ? '改派' : '',
    ids.has('restart') ? '用新對話重做' : '',
    ids.has('cancel-item') ? '取消這個工作項目' : '',
  ].filter((x) => x !== '')
  return names.length > 0 ? `可以選${names.join('、')}，或寫文字指示` : '請寫文字指示'
}

function isOpen(c: FlowCase): boolean {
  return c.status !== 'closed' && c.status !== 'cancelled'
}

function parseBody<S extends z.ZodType>(schema: S, body: unknown, what: string): z.infer<S> {
  const parsed = schema.safeParse(body ?? {}, { error: zhTW.localeError })
  if (!parsed.success) {
    throw new ServiceError(
      400,
      'INVALID_REQUEST',
      `${what}的資料不對`,
      parsed.error.issues.map((i) => ({ path: formatPath(i.path), message: i.message })),
    )
  }
  return parsed.data as z.infer<S>
}

export class FlowEngine {
  private readonly o: FlowEngineOptions
  private readonly now: () => Date
  private readonly log: Logger
  private readonly newCaseId: () => string
  private readonly cases = new Map<string, FlowCase>()
  /** run id → 哪個案件的哪一步 */
  private readonly runIndex = new Map<string, { caseId: string; stepId: string }>()
  /** run id → 收到的交付（deliverable 事件） */
  private readonly deliverables = new Map<string, Deliverable>()
  /**
   * 審查正在主線工作樹合併時延後的 docs／verification commit（公司 id → 延後的交付）。
   * 平台的 git add／commit 跟審查的 git merge 同時跑會互相擋（index.lock、index 裡有 staged 改動時 merge 不做），
   * 也會讓審查回報的合併 commit 變成平台的文件 commit（#70 第三次試跑）。審查那一步結束後才補 commit。
   */
  private readonly deferredMainCommits = new Map<
    string,
    Array<{ caseId: string; stepId: string; runId: string; dept: string; message: string }>
  >()
  /** run id → 最後一次有進度的時間（毫秒） */
  private readonly lastProgress = new Map<string, number>()
  /** 流程引擎設過等待狀態的 agent */
  private readonly touchedAgents = new Map<string, AgentKey>()
  private readonly dirty = new Set<string>()
  /** #95：每次「可以跑任意指令」的工作開始前記下的主線工作樹狀態（run id → 狀態；重新啟動後就沒有了） */
  private readonly guardSnapshots = new Map<string, GuardSnapshot>()
  /** #95：在主線工作樹工作的部門（公司 id → 這段時間誰在、能寫哪裡、審查在合併哪個分支） */
  private readonly mainWriters = new Map<
    string,
    Array<MainWriter & { merge: { branch: string; base: string | null } | null }>
  >()
  /** #95：平台自己在 main 上做的 commit（docs／verification 進版控） */
  private readonly platformCommits = new Map<string, Set<string>>()
  /** #95：每個 worktree 最後一次有工作開始的順序（公司|路徑 → 順序） */
  private readonly worktreeUse = new Map<string, number>()
  private guardSeq = 0
  /** 排程規劃師開工前、交出排程時，公司工作區是不是還沒有專案（案件 id → 要不要專案骨架） */
  private readonly scaffoldNeeded = new Map<string, boolean>()
  /** #88：已經在時間軸記過「等依賴」的步驟（案件|步驟|在等的工作項目），不重複記 */
  private readonly depWaitNoted = new Set<string>()
  /** run id → 案件 id（工作紀錄、用量用；包含已經結束的工作） */
  private readonly runCases = new Map<string, string>()
  /** 依序處理的佇列；init 載入完案件前先擋著（這段時間收到的事件排在後面） */
  private chain: Promise<unknown>
  private releaseInit: () => void = () => {}
  private unsubscribe: (() => void) | null = null
  private timer: NodeJS.Timeout | null = null
  private closed = false

  constructor(options: FlowEngineOptions) {
    this.o = options
    this.now = options.now ?? (() => new Date())
    this.log = options.log ?? (() => {})
    this.newCaseId =
      options.newCaseId ??
      (() => `case-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`)
    this.chain = new Promise<void>((resolve) => {
      this.releaseInit = resolve
    })
    // 建立時就開始聽事件：agent 執行層重新啟動時馬上重跑的工作，結果不會漏掉
    this.unsubscribe = this.o.bus.subscribe((msg) => this.onBus(msg.event))
  }

  get settings(): FlowEngineSettings {
    return this.o.settings
  }

  /**
   * 載入所有案件、接續重新啟動前的工作。
   * 要在 AgentRunManager.init 之前建立 FlowEngine（才聽得到事件），init 可以在它之後呼叫。
   */
  async init(): Promise<void> {
    try {
      for (const c of await this.o.store.loadAll()) {
        this.cases.set(c.id, c)
        for (const s of c.steps) {
          if (s.currentRunId) this.runIndex.set(s.currentRunId, { caseId: c.id, stepId: s.id })
          for (const r of s.runIds) this.runCases.set(r, c.id)
        }
      }
    } finally {
      this.releaseInit()
    }
    await this.serial(async () => {
      for (const c of this.openCases()) {
        let resumed = false
        for (const s of c.steps) {
          if (s.status !== 'dispatched' || !s.currentRunId) continue
          const run = this.o.manager.peekRun(s.currentRunId)
          if (!run) {
            // 工作紀錄不見了（例如 agent 狀態檔被清掉）：用新對話重派
            this.runIndex.delete(s.currentRunId)
            s.currentRunId = null
            s.status = 'pending'
            resumed = true
          } else if (TERMINAL_RUN.has(run.status)) {
            await this.processRun(run.id)
            resumed = true
          }
        }
        if (resumed || c.steps.some((s) => s.status === 'dispatched' || s.status === 'pending')) {
          this.note(c, 'engine.restarted', '平台重新啟動，接續這個案件')
        }
      }
    })
    if (this.o.settings.tickMs > 0) {
      this.timer = setInterval(() => {
        void this.tick().catch((err: unknown) => this.log('error', `流程檢查失敗：${String(err)}`))
      }, this.o.settings.tickMs)
      this.timer.unref()
    }
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    this.unsubscribe?.()
    await this.chain.catch(() => undefined)
    await this.o.store.flush()
  }

  /** 等目前排著的處理都做完（測試用） */
  async idle(): Promise<void> {
    await this.chain.catch(() => undefined)
  }

  /* ───────── 查詢 ───────── */

  getCase(caseId: string): FlowCase {
    const c = this.cases.get(caseId)
    if (!c) throw new ServiceError(404, 'CASE_NOT_FOUND', `找不到案件「${caseId}」`)
    return c
  }

  /** 所有案件（唯讀；工作紀錄查詢用） */
  allCases(): FlowCase[] {
    return [...this.cases.values()]
  }

  /** 這件工作是哪個案件派的（不是流程引擎派的回 null） */
  caseOfRun(runId: string): { caseId: string; caseTitle: string; companyId: string } | null {
    const id = this.runCases.get(runId)
    const c = id ? this.cases.get(id) : undefined
    return c ? { caseId: c.id, caseTitle: c.title, companyId: c.companyId } : null
  }

  listCases(companyId?: string): CaseSummary[] {
    return [...this.cases.values()]
      .filter((c) => !companyId || c.companyId === companyId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(summarizeCase)
  }

  listQuestions(filter: { status?: string; companyId?: string } = {}): CaseQuestion[] {
    return [...this.cases.values()]
      .flatMap((c) => c.questions)
      .filter(
        (q) =>
          (!filter.status || q.status === filter.status) &&
          (!filter.companyId || q.companyId === filter.companyId),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  /** 待你處理清單：所有公司還開著的問題與確認關卡 */
  async inbox(): Promise<InboxResponse> {
    const names = new Map<string, string>()
    const nameOf = async (companyId: string) => {
      if (!names.has(companyId)) {
        const cfg = await this.cfgSafe(companyId)
        names.set(companyId, cfg?.company.name ?? companyId)
      }
      return names.get(companyId) as string
    }
    const out: InboxResponse = { questions: [], gates: [], late: [] }
    for (const c of [...this.cases.values()].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    )) {
      if (!isOpen(c)) continue
      for (const q of c.questions.filter((x) => x.status === 'open')) {
        out.questions.push({ ...q, companyName: await nameOf(c.companyId), caseTitle: c.title })
      }
      for (const g of c.gates.filter((x) => x.status === 'open')) {
        out.gates.push({ ...g, companyName: await nameOf(c.companyId), caseTitle: c.title })
      }
      for (const w of c.workItems) {
        if (w.status !== 'open' || !w.lateNotifiedAt || !w.dueAt) continue
        const late: LateWorkItem = {
          companyId: c.companyId,
          companyName: await nameOf(c.companyId),
          caseId: c.id,
          caseTitle: c.title,
          workItemId: w.id,
          title: w.title,
          role: w.role,
          dueAt: w.dueAt,
          notifiedAt: w.lateNotifiedAt,
        }
        out.late?.push(late)
      }
    }
    return out
  }

  /* ───────── 使用者的動作（API） ───────── */

  createCase(companyId: string, body: unknown): Promise<FlowCase> {
    const req = parseBody(createCaseRequestSchema, body, '開案')
    return this.serial(async () => {
      const cfg = await this.cfgOrThrow(companyId)
      if (cfg.company.status === 'archived') {
        throw new ServiceError(
          409,
          'COMPANY_ARCHIVED',
          `公司「${cfg.company.name}」已封存，不能開案`,
        )
      }
      if (req.fake) {
        const errs = checkFakeScript(req.fake, cfg.departments)
        if (errs.length > 0) {
          throw new ServiceError(400, 'INVALID_REQUEST', `假劇本有問題：${errs.join('；')}`)
        }
      }
      const entry = findFlow(cfg.flows, cfg.flows.entryFlow)
      const start = entry ? startNode(entry) : undefined
      const firstEdges = entry && start ? outEdges(entry, start.id, 'handoff') : []
      const targets = firstEdges
        .map((e) => (entry ? findNode(entry, e.to) : undefined))
        .filter((n): n is DepartmentNode => n?.type === 'department')
      if (!entry || targets.length === 0) {
        throw new ServiceError(409, 'FLOW_INVALID', '開案流程的起點沒有交給任何部門')
      }
      const kind = req.kind ?? 'standard'
      const goalText = (req.goals?.text ?? '').trim()
      const idea = (req.idea ?? '').trim() || goalText
      // #101 優化案件一定要有東西可以優化：工作區還沒有專案就不開（沒有 git 的模式平台看不到，不擋）
      let existing = false
      if (this.o.git?.hasProject) {
        try {
          existing = await this.o.git.hasProject(companyId)
        } catch {
          existing = false
        }
        if (kind === 'optimize' && !existing) {
          throw new ServiceError(
            409,
            'OPTIMIZE_NEEDS_PROJECT',
            '優化案件要有現成的專案：這家公司的工作區還沒有專案（先開一般案件把東西做出來，或開公司時從 GitHub 匯入）',
          )
        }
      }
      const time = this.iso()
      const mode = this.o.settings.mode
      const c: FlowCase = {
        schemaVersion: 1,
        id: this.newCaseId(),
        companyId,
        title: req.title ?? idea.slice(0, 40),
        idea,
        status: 'active',
        flowId: entry.id,
        needsUi: false,
        chosenOptionId: null,
        approvedPlanHandoffId: null,
        scheduleHandoffId: null,
        scheduleStartedAt: null,
        mode,
        fake:
          mode === 'fake' ? (req.fake ?? cfg.fakeScenario ?? fakeCaseScriptSchema.parse({})) : null,
        steps: [],
        workItems: [],
        handoffs: [],
        questions: [],
        gates: [],
        timeline: [],
        rejectCounts: {},
        dispatchCounts: {},
        requirementVersions: [],
        changeRequests: [],
        reassignments: [],
        mismatches: [],
        holisticPasses: [],
        acceptanceRounds: [],
        kind,
        goals:
          kind === 'optimize'
            ? { text: goalText || idea, scopes: [...new Set(req.goals?.scopes ?? [])] }
            : null,
        existingProject: existing,
        baseline: null,
        pullRequest: null,
        nextSeq: 1,
        createdAt: time,
        updatedAt: time,
        closedAt: null,
      }
      this.cases.set(c.id, c)
      const ownerName = this.deptName(cfg, targets[0]!.department)
      this.note(
        c,
        'case.created',
        kind === 'optimize'
          ? `使用者開了優化案件：「${c.title}」，交給「${ownerName}」開案`
          : `使用者提出想法：「${c.title}」，交給「${ownerName}」開案`,
      )
      for (const t of targets) {
        const h = this.addHandoff(c, {
          kind: 'handoff',
          from: USER,
          to: this.nodeParty(t),
          done:
            kind === 'optimize'
              ? `使用者開的優化案件（不是做新功能）。優化目標：${c.goals?.text ?? idea}${c.goals && c.goals.scopes.length > 0 ? `；範圍：${c.goals.scopes.map((x) => OPTIMIZE_GOAL_SCOPE_NAMES[x]).join('、')}` : ''}`
              : `使用者提出的想法或工作：${idea}`,
        })
        this.createStep(c, { kind: 'main', flowId: entry.id, node: t, inputHandoffIds: [h.id] })
      }
      // #101 接手現有專案：開發開始前先在 main 上跑一次基準
      if (existing) await this.startBaseline(c, cfg)
      return c
    })
  }

  answerQuestion(questionId: string, body: unknown): Promise<FlowCase> {
    const req = parseBody(answerQuestionRequestSchema, body, '回答')
    return this.serial(async () => {
      const { c, q } = this.findQuestion(questionId)
      if (q.status !== 'open') {
        throw new ServiceError(
          409,
          'QUESTION_CLOSED',
          `這個問題已經${q.status === 'answered' ? '回答過' : '不用回答'}了`,
        )
      }
      const cfg = await this.cfgOrThrow(c.companyId)
      let choice: QuestionChoice | undefined
      if (req.choice) {
        choice = q.choices.find(
          (x) => x.id === req.choice && (!req.agentId || !x.agentId || x.agentId === req.agentId),
        )
        if (!choice) {
          throw new ServiceError(
            400,
            'INVALID_REQUEST',
            `這個問題沒有「${req.choice}${req.agentId ? `／${req.agentId}` : ''}」這個選項（可選：${q.choices.map((x) => x.id).join('、') || '無，請直接寫回答'}）`,
          )
        }
      }
      const answerText = req.answer?.trim() || choice?.label || ''
      q.status = 'answered'
      q.answer = answerText
      q.choice = choice?.id ?? null
      q.answeredAt = this.iso()
      const to = q.via ?? q.askedBy
      const answer = this.addHandoff(c, {
        kind: 'answer',
        from: USER,
        to: this.deptParty(to.departmentId, to.agentId),
        question: q.text,
        answer: answerText,
        done: choice
          ? `使用者選「${choice.label}」${req.answer ? `：${req.answer}` : ''}`
          : `使用者回答：${answerText}`,
        workItemId: q.workItemId,
      })
      const inputs = [answer.id]
      if (q.via && q.kind === 'agent') {
        const relay = this.addHandoff(c, {
          kind: 'relay',
          from: this.deptParty(q.via.departmentId, q.via.agentId),
          to: this.deptParty(q.askedBy.departmentId, q.askedBy.agentId),
          question: q.text,
          answer: answerText,
          done: `「${this.deptName(cfg, q.via.departmentId)}」把使用者的回答轉給「${this.deptName(cfg, q.askedBy.departmentId)}」`,
          workItemId: q.workItemId,
        })
        inputs.push(relay.id)
      }
      this.o.bus.publish({ type: 'question.updated', question: { ...q } })
      this.note(
        c,
        'question.answered',
        `使用者回答了「${this.deptName(cfg, q.askedBy.departmentId)}」的問題${choice ? `：選「${choice.label}」` : ''}`,
        {
          questionId: q.id,
          handoffId: answer.id,
        },
      )
      if (q.kind === 'mismatch') {
        this.afterMismatchAnswer(c, cfg, q, choice, answer)
        this.touch(c)
        return c
      }
      // #94：整體驗收好幾輪沒過，使用者決定再修一輪、或照現在的結果寫完成報告
      if (q.kind === 'acceptance' && !q.stepId) {
        this.afterAcceptanceAnswer(c, cfg, choice, answer)
        this.touch(c)
        return c
      }
      const step = c.steps.find((s) => s.id === q.stepId)
      if (step && step.status !== 'done' && step.status !== 'cancelled') {
        if (choice?.id === 'cancel-item' && step.workItemId) {
          await this.cancelWorkItem(
            c,
            cfg,
            step.workItemId,
            `使用者選擇取消（${q.text.slice(0, 60)}）`,
          )
          this.touch(c)
          return c
        }
        step.inputHandoffIds.push(...inputs)
        step.updatedAt = this.iso()
        if (choice?.id === 'reassign' && choice.agentId) {
          this.reassign(
            c,
            cfg,
            step,
            choice.agentId,
            'user',
            `使用者選擇改派：${q.text.slice(0, 200)}`,
          )
        } else if (choice?.id === 'restart') {
          // 同一個 agent、全新對話重做
          step.agentId = this.currentAgentOf(c, cfg, step)
        }
        if (q.kind === 'escalation-stuck') {
          if (step.status === 'dispatched' && step.currentRunId) {
            // 停掉卡住的這次工作，停好後帶著回答用新對話重派
            step.redispatchAfterCancel = true
            await this.o.manager.cancelRun(step.currentRunId).catch(() => undefined)
          } else if (step.status === 'held') {
            step.status = 'pending'
          }
        } else if (step.status === 'waiting_user' || step.status === 'held') {
          // 問問題的那次工作還停在「等使用者」：收掉（#70：回答後重派了新的一次，舊的那次一直掛著 waiting_user）
          const last = step.runIds.at(-1)
          if (step.status === 'waiting_user' && last && last !== step.currentRunId) {
            if (this.o.manager.peekRun(last)?.status === 'waiting_user') {
              await this.o.manager.cancelRun(last).catch(() => undefined)
            }
          }
          step.status = 'pending'
        }
      }
      this.touch(c)
      return c
    })
  }

  /** 確認規劃書（舊版設定）或核准架構文件（#88）：架構文件沒附方案時不用選 */
  approvePlan(caseId: string, body: unknown): Promise<FlowCase> {
    const req = parseBody(approvePlanRequestSchema, body, '確認規劃')
    return this.serial(async () => {
      const c = this.getCase(caseId)
      const gate = this.openGate(c, 'plan')
      const arch = gate.kind === 'architecture'
      const what = arch ? '架構文件' : '規劃書'
      const option = req.optionId
        ? gate.options.find((o) => o.id === req.optionId)
        : gate.options.find((o) => o.recommended)
      if (!option && (!arch || req.optionId || gate.options.length > 0)) {
        throw new ServiceError(
          400,
          'INVALID_REQUEST',
          `${what}沒有方案「${req.optionId ?? '（建議）'}」`,
        )
      }
      const cfg = await this.cfgOrThrow(c.companyId)
      gate.status = 'approved'
      gate.chosenOptionId = option?.id ?? null
      gate.comment = req.comment ?? null
      gate.resolvedAt = this.iso()
      c.status = 'active'
      c.approvedPlanHandoffId = gate.handoffId
      c.chosenOptionId = option?.id ?? null
      const owner = this.ownerParty(cfg)
      const picked = option ? `，選「${option.title}」` : ''
      const h = this.addHandoff(c, {
        kind: 'gate',
        from: USER,
        to: owner,
        done: arch ? `使用者核准架構文件${picked}` : `使用者確認規劃書${picked}`,
        answer: req.comment ?? null,
        options: option ? [option] : [],
        attachments: gate.handoffId ? [{ kind: 'handoff', ref: gate.handoffId, label: what }] : [],
      })
      this.o.bus.publish({ type: 'gate.resolved', gate: { ...gate } })
      this.note(
        c,
        'gate.approved',
        arch ? `你核准了架構文件${picked}` : `你確認了規劃書${picked}`,
        {
          gateId: gate.id,
          handoffId: h.id,
        },
      )
      this.followGate(c, cfg, gate, 'approve', h)
      // #96：文件部門第一次跑（記錄需求與架構）
      this.docsAfterArchitecture(c, cfg, gate)
      return c
    })
  }

  returnPlan(caseId: string, body: unknown): Promise<FlowCase> {
    const req = parseBody(returnRequestSchema, body, '退回規劃')
    return this.serial(async () => {
      const c = this.getCase(caseId)
      const gate = this.openGate(c, 'plan')
      const what = gate.kind === 'architecture' ? '架構文件' : '規劃書'
      const cfg = await this.cfgOrThrow(c.companyId)
      gate.status = 'returned'
      gate.comment = req.comment
      gate.resolvedAt = this.iso()
      c.status = 'active'
      const flow = gate.flowId ? findFlow(cfg.flows, gate.flowId) : undefined
      const reviseTo = flow && gate.nodeId ? outEdges(flow, gate.nodeId, 'revise')[0] : undefined
      const target = flow && reviseTo ? findNode(flow, reviseTo.to) : undefined
      const h = this.addHandoff(c, {
        kind: 'gate',
        from: USER,
        to: target?.type === 'department' ? this.nodeParty(target) : this.ownerParty(cfg),
        decision: 'reject',
        done: `使用者看過${what}，要改`,
        rejectReason: req.comment,
        attachments: gate.handoffId ? [{ kind: 'handoff', ref: gate.handoffId, label: what }] : [],
      })
      this.o.bus.publish({ type: 'gate.resolved', gate: { ...gate } })
      this.note(c, 'gate.returned', `你把${what}退回：${req.comment}`, {
        gateId: gate.id,
        handoffId: h.id,
      })
      this.followGate(c, cfg, gate, 'revise', h)
      return c
    })
  }

  approveClose(caseId: string): Promise<FlowCase> {
    return this.serial(async () => {
      const c = this.getCase(caseId)
      const gate = this.openGate(c, 'close')
      const cfg = await this.cfgOrThrow(c.companyId)
      gate.status = 'approved'
      gate.resolvedAt = this.iso()
      c.status = 'closed'
      c.closedAt = this.iso()
      const h = this.addHandoff(c, {
        kind: 'gate',
        from: USER,
        to: this.ownerParty(cfg),
        done: '使用者點頭結案',
        attachments: gate.handoffId
          ? [{ kind: 'handoff', ref: gate.handoffId, label: '完成報告' }]
          : [],
      })
      for (const q of c.questions.filter((x) => x.status === 'open')) {
        q.status = 'resolved'
        q.note = '案件已結案'
        this.o.bus.publish({ type: 'question.updated', question: { ...q } })
      }
      // 還沒派出的步驟不會再派（結案後只派文件副本），直接標成取消，不留在案件裡（#70）
      const dropped = c.steps.filter((x) => x.status === 'pending' && x.kind !== 'copy')
      for (const x of dropped) {
        x.status = 'cancelled'
        x.updatedAt = this.iso()
      }
      if (dropped.length > 0) {
        this.note(c, 'steps.dropped', `結案：${dropped.length} 件還沒派出的工作不做了`)
      }
      this.o.bus.publish({ type: 'gate.resolved', gate: { ...gate } })
      this.note(c, 'case.closed', '你點頭了，案件結案', { gateId: gate.id, handoffId: h.id })
      for (const w of c.workItems) this.releaseWorktree(c, w, '案件結案')
      return c
    })
  }

  /** 結案前試用發現問題：開一個新的工作項目給開發，從驗證重走一次 */
  returnClose(caseId: string, body: unknown): Promise<FlowCase> {
    const req = parseBody(returnRequestSchema, body, '不結案')
    return this.serial(async () => {
      const c = this.getCase(caseId)
      const gate = this.openGate(c, 'close')
      const cfg = await this.cfgOrThrow(c.companyId)
      const flow = findFlow(cfg.flows, c.flowId)
      const st = flow ? splitTarget(flow) : null
      if (!flow || !st) {
        throw new ServiceError(
          409,
          'FLOW_INVALID',
          `流程「${c.flowId}」沒有拆工作項目的節點，無法開新的工作單`,
        )
      }
      gate.status = 'returned'
      gate.comment = req.comment
      gate.resolvedAt = this.iso()
      c.status = 'active'
      this.supersedeAcceptance(c, '你試用後還不能結案')
      const fb = this.addHandoff(c, {
        kind: 'gate',
        from: USER,
        to: this.nodeParty(st.split),
        decision: 'reject',
        done: '使用者試用後還不能結案',
        rejectReason: req.comment,
      })
      const item = this.addWorkItem(
        c,
        {
          id: this.uniqueWorkItemId(c, `wi-${c.workItems.length + 1}`),
          title: `使用者回報：${req.comment.slice(0, 60)}`,
          doneWhen: `修好使用者回報的問題：${req.comment}`,
        },
        true,
      )
      const wo = this.addHandoff(c, {
        kind: 'work-order',
        from: this.nodeParty(st.split),
        to: this.nodeParty(st.target),
        done: `工作單：${item.title}`,
        sections: [
          { title: '做什麼', body: req.comment },
          { title: '交給誰', body: this.deptName(cfg, st.target.department) },
          { title: '什麼時候算做完', body: item.doneWhen },
        ],
        workItemId: item.id,
      })
      this.o.bus.publish({ type: 'gate.resolved', gate: { ...gate } })
      this.note(
        c,
        'gate.close-returned',
        `你還不結案：${req.comment}；開新的工作單給「${this.deptName(cfg, st.target.department)}」`,
        {
          gateId: gate.id,
          handoffId: wo.id,
        },
      )
      this.createStep(c, {
        kind: 'main',
        flowId: flow.id,
        node: st.target,
        workItemId: item.id,
        inputHandoffIds: [fb.id, wo.id],
      })
      return c
    })
  }

  cancelCase(caseId: string): Promise<FlowCase> {
    return this.serial(async () => {
      const c = this.getCase(caseId)
      if (!isOpen(c))
        throw new ServiceError(
          409,
          'CASE_FINISHED',
          `案件已經${c.status === 'closed' ? '結案' : '取消'}了`,
        )
      for (const s of c.steps) await this.cancelStep(c, s, '案件已取消')
      for (const q of c.questions.filter((x) => x.status === 'open')) {
        q.status = 'cancelled'
        this.o.bus.publish({ type: 'question.updated', question: { ...q } })
      }
      for (const g of c.gates.filter((x) => x.status === 'open')) {
        g.status = 'cancelled'
        g.resolvedAt = this.iso()
        this.o.bus.publish({ type: 'gate.resolved', gate: { ...g } })
      }
      for (const w of c.workItems.filter((x) => x.status === 'open')) w.status = 'cancelled'
      for (const cr of c.changeRequests) {
        if (cr.status === 'drafting' || cr.status === 'assessing' || cr.status === 'waiting_user') {
          cr.status = 'cancelled'
        }
      }
      for (const v of c.requirementVersions.filter((x) => x.status === 'proposed')) {
        v.status = 'declined'
      }
      for (const m of c.mismatches) {
        if (m.status !== 'resolved') m.status = 'cancelled'
      }
      this.abandonSkills(c, '案件取消')
      for (const r of c.acceptanceRounds) {
        if (r.status === 'running') {
          r.status = 'cancelled'
          r.finishedAt = this.iso()
        }
      }
      if (c.baseline?.status === 'running') {
        c.baseline.status = 'skipped'
        c.baseline.note = '案件取消'
        c.baseline.finishedAt = this.iso()
      }
      c.status = 'cancelled'
      c.closedAt = this.iso()
      this.note(c, 'case.cancelled', '案件已取消')
      for (const w of c.workItems) this.releaseWorktree(c, w, '案件取消')
      return c
    })
  }

  /* ───────── 需求中途改了（需求文件版本、影響評估、使用者點頭） ───────── */

  /** 需求文件版本與變更單 */
  requirementVersions(caseId: string): RequirementVersionsResponse {
    const c = this.getCase(caseId)
    return {
      current: c.requirementVersions.find((v) => v.status === 'current')?.version ?? null,
      versions: c.requirementVersions,
      changeRequests: c.changeRequests,
    }
  }

  /**
   * 使用者中途改需求（任何階段都可以）：負責需求文件的部門先更新需求文件（草稿版本）→
   * 案件負責部門（專案經理）評估影響（要重做什麼、多花多少時間與費用）→ 使用者點頭才改
   */
  submitChangeRequest(caseId: string, body: unknown): Promise<FlowCase> {
    const req = parseBody(changeRequestCreateSchema, body, '需求變更')
    return this.serial(async () => {
      const c = this.getCase(caseId)
      if (!isOpen(c)) {
        throw new ServiceError(
          409,
          'CASE_FINISHED',
          `案件已經${c.status === 'closed' ? '結案' : '取消'}了`,
        )
      }
      const open = c.changeRequests.find((x) => OPEN_CHANGE.has(x.status))
      if (open) {
        throw new ServiceError(
          409,
          'CHANGE_REQUEST_OPEN',
          `這個案件已經有一張需求變更在處理（${open.id}），等它決定後再提`,
        )
      }
      const cfg = await this.cfgOrThrow(c.companyId)
      const reqDept = requirementsDepartment(cfg.departments)
      if (!reqDept) {
        throw new ServiceError(
          409,
          'FLOW_INVALID',
          '公司設定裡沒有負責需求文件的部門（permissions.maintainsRequirements），無法處理需求變更',
        )
      }
      const cr: ChangeRequest = {
        id: this.nextId(c, 'cr'),
        caseId: c.id,
        change: req.change,
        reason: req.reason ?? '',
        status: 'drafting',
        flowId: c.flowId,
        proposedVersion: null,
        impact: null,
        impactHandoffId: null,
        gateId: null,
        comment: null,
        createdAt: this.iso(),
        decidedAt: null,
      }
      c.changeRequests.push(cr)
      const current = this.currentVersion(c)
      const h = this.addHandoff(c, {
        kind: 'change-request',
        from: USER,
        to: this.deptParty(reqDept.id, null),
        done: `使用者中途改需求：${req.change}`,
        notes: req.reason ? `為什麼改：${req.reason}` : '',
        sections: [
          { title: '要改什麼', body: req.change },
          { title: '為什麼改', body: req.reason ?? '（沒寫）' },
          {
            title: '目前的需求文件版本',
            body: current ? `v${current.version}` : '（還沒有需求文件）',
          },
        ],
        attachments: current
          ? [{ kind: 'handoff', ref: current.handoffId, label: `需求文件 v${current.version}` }]
          : [],
      })
      this.note(
        c,
        'change.requested',
        `你提出需求變更：「${req.change}」，交給「${reqDept.name}」更新需求文件`,
        { handoffId: h.id },
      )
      this.createStep(c, {
        kind: 'change-draft',
        flowId: null,
        departmentId: reqDept.id,
        agentId: null,
        changeRequestId: cr.id,
        inputHandoffIds: current ? [current.handoffId, h.id] : [h.id],
      })
      return c
    })
  }

  approveChange(changeRequestId: string, body: unknown): Promise<FlowCase> {
    const req = parseBody(decideChangeRequestSchema, body, '同意需求變更')
    return this.serial(async () => {
      const { c, cr, gate } = this.openChange(changeRequestId)
      const cfg = await this.cfgOrThrow(c.companyId)
      const time = this.iso()
      gate.status = 'approved'
      gate.comment = req.comment ?? null
      gate.resolvedAt = time
      cr.status = 'approved'
      cr.comment = req.comment ?? null
      cr.decidedAt = time
      const proposed = c.requirementVersions.find(
        (v) => v.changeRequestId === cr.id && v.status === 'proposed',
      )
      const old = this.currentVersion(c)
      if (proposed) {
        if (old) old.status = 'superseded'
        proposed.status = 'current'
        proposed.decidedAt = time
      }
      const h = this.addHandoff(c, {
        kind: 'gate',
        from: USER,
        to: this.ownerParty(cfg),
        done: `使用者同意需求變更${proposed ? `，需求文件改用 v${proposed.version}` : ''}`,
        answer: req.comment ?? null,
        attachments: [
          ...(proposed
            ? [
                {
                  kind: 'handoff' as const,
                  ref: proposed.handoffId,
                  label: `需求文件 v${proposed.version}`,
                },
              ]
            : []),
          ...(cr.impactHandoffId
            ? [{ kind: 'handoff' as const, ref: cr.impactHandoffId, label: '影響評估' }]
            : []),
        ],
      })
      this.o.bus.publish({ type: 'gate.resolved', gate: { ...gate } })
      this.note(
        c,
        'change.approved',
        `你同意需求變更${proposed ? `，需求文件從 v${old?.version ?? '-'} 改成 v${proposed.version}` : ''}`,
        { gateId: gate.id, handoffId: h.id },
      )
      await this.applyChange(c, cfg, cr, h, proposed)
      return c
    })
  }

  declineChange(changeRequestId: string, body: unknown): Promise<FlowCase> {
    const req = parseBody(decideChangeRequestSchema, body, '不同意需求變更')
    return this.serial(async () => {
      const { c, cr, gate } = this.openChange(changeRequestId)
      const cfg = await this.cfgOrThrow(c.companyId)
      const time = this.iso()
      gate.status = 'returned'
      gate.comment = req.comment ?? null
      gate.resolvedAt = time
      cr.status = 'declined'
      cr.comment = req.comment ?? null
      cr.decidedAt = time
      const proposed = c.requirementVersions.find(
        (v) => v.changeRequestId === cr.id && v.status === 'proposed',
      )
      if (proposed) {
        proposed.status = 'declined'
        proposed.decidedAt = time
      }
      const cur = this.currentVersion(c)
      const h = this.addHandoff(c, {
        kind: 'gate',
        from: USER,
        to: this.ownerParty(cfg),
        decision: 'reject',
        done: `使用者不同意需求變更，需求文件維持${cur ? ` v${cur.version}` : '原樣'}`,
        rejectReason: req.comment ?? null,
      })
      this.o.bus.publish({ type: 'gate.resolved', gate: { ...gate } })
      this.note(
        c,
        'change.declined',
        `你不同意需求變更「${cr.change.slice(0, 60)}」，需求文件維持${cur ? ` v${cur.version}` : '原樣'}${proposed ? `（草稿 v${proposed.version} 標成不採用）` : ''}`,
        { gateId: gate.id, handoffId: h.id },
      )
      return c
    })
  }

  /** 定期檢查：卡住太久找使用者、等使用者的事情每天提醒一次 */
  tick(): Promise<void> {
    return this.serial(async () => {
      const now = this.now().getTime()
      const stuckMs = this.o.settings.stuckMinutes * 60_000
      const remindMs = this.o.settings.reminderHours * 3_600_000
      for (const c of this.openCases()) {
        const cfg = await this.cfgSafe(c.companyId)
        for (const s of c.steps) {
          if (s.status !== 'dispatched' || !s.currentRunId) continue
          const run = this.o.manager.peekRun(s.currentRunId)
          // 只有「執行中」才可能卡住；排隊、暫停、等使用者、等交付都不算
          if (!run || run.status !== 'running' || s.stuckEscalatedRunId === run.id) continue
          const last = this.lastProgress.get(run.id) ?? Date.parse(run.startedAt ?? s.updatedAt)
          if (now - last < stuckMs) continue
          s.stuckEscalatedRunId = run.id
          const minutes = Math.floor((now - last) / 60_000)
          const why = `「${this.deptName(cfg, s.departmentId)}」已經 ${minutes} 分鐘沒有進度（卡住了）`
          // 公司政策允許、部門裡有同職能的其他 agent、這件事還沒改派過：專案經理先改派（停掉這次，用新對話交給別人）
          const alt = cfg ? this.autoReassignTarget(c, cfg, s, this.escalationKey(s)) : null
          if (cfg && alt) {
            this.reassign(c, cfg, s, alt.id, 'stuck', why)
            s.redispatchAfterCancel = true
            await this.o.manager.cancelRun(run.id).catch(() => undefined)
            continue
          }
          const stuckChoices = cfg ? this.escalationChoices(c, cfg, s) : []
          this.openQuestion(c, cfg, {
            kind: 'escalation-stuck',
            askedBy: this.ownerRef(cfg),
            via: null,
            text: `${why}。要怎麼處理？${escalationOptionsText(stuckChoices)}（回答後會停掉這次工作，用新的對話重做）`,
            stepId: s.id,
            workItemId: s.workItemId,
            note: run.id,
            choices: stuckChoices,
          })
        }
        const remind = (
          item: {
            lastReminderAt: string | null
            createdAt: string
            reminderCount: number
            id: string
          },
          itemKind: 'question' | 'gate',
          text: string,
        ) => {
          const base = Date.parse(item.lastReminderAt ?? item.createdAt)
          if (now - base < remindMs) return
          item.lastReminderAt = this.iso()
          item.reminderCount += 1
          this.touch(c)
          this.o.bus.publish({
            type: 'reminder.due',
            companyId: c.companyId,
            caseId: c.id,
            itemKind,
            itemId: item.id,
            text,
            count: item.reminderCount,
            at: this.iso(),
          })
        }
        for (const q of c.questions.filter((x) => x.status === 'open'))
          remind(q, 'question', q.text)
        // #88 專案經理照排程追進度：過了預計完成時間還沒做完就通知使用者（同一項只通知一次）
        this.checkLate(c, cfg, now)
        for (const g of c.gates.filter((x) => x.status === 'open')) {
          remind(
            g,
            'gate',
            g.kind === 'plan'
              ? `案件「${c.title}」的規劃書等你確認`
              : g.kind === 'architecture'
                ? `案件「${c.title}」的架構文件等你核准`
                : g.kind === 'change'
                  ? `案件「${c.title}」的需求變更等你決定`
                  : g.kind === 'skill'
                    ? `外來技能「${g.skillId ?? ''}」v${g.skillVersion ?? ''} 等你點頭才放進共用技能庫`
                    : `案件「${c.title}」等你點頭結案`,
          )
        }
      }
    })
  }

  /**
   * #88 專案經理追進度：排程裡的工作項目過了預計完成時間（dueAt）還沒做完（還沒合併）→
   * 交接單 notify（專案經理 → 使用者）、時間軸 schedule.late、SSE／Telegram 的 schedule.late
   * （夜間由夜間模式排到晨報）。同一項只通知一次
   */
  private checkLate(c: FlowCase, cfg: FlowCompanyConfig | null, now: number): void {
    for (const w of c.workItems) {
      if (w.status !== 'open' || !w.dueAt || w.lateNotifiedAt) continue
      const due = Date.parse(w.dueAt)
      if (!(now > due)) continue
      const at = this.iso()
      w.lateNotifiedAt = at
      w.updatedAt = at
      const late = Math.max(1, Math.round((now - due) / 60_000))
      const lateText = late >= 60 ? `${(late / 60).toFixed(1)} 小時` : `${late} 分鐘`
      const text = `專案經理追進度：工作項目「${w.title}」${w.role ? `（${w.role}）` : ''}預計 ${w.dueAt} 前完成，已經晚了 ${lateText}；現在${this.progressOf(c, cfg, w)}`
      const h = this.addHandoff(c, {
        kind: 'notify',
        from: cfg ? this.ownerParty(cfg) : PLATFORM,
        to: USER,
        done: text,
        workItemId: w.id,
      })
      this.note(c, 'schedule.late', text, { handoffId: h.id })
      this.o.bus.publish({
        type: 'schedule.late',
        companyId: c.companyId,
        caseId: c.id,
        workItemId: w.id,
        title: w.title,
        dueAt: w.dueAt,
        text,
        at,
      })
    }
  }

  /** 工作項目現在在哪（追進度的白話說明） */
  private progressOf(c: FlowCase, cfg: FlowCompanyConfig | null, w: WorkItem): string {
    const waiting = w.dependsOn.filter(
      (id) => c.workItems.find((x) => x.id === id)?.status === 'open',
    )
    const s = c.steps
      .filter((x) => x.workItemId === w.id && x.status !== 'done' && x.status !== 'cancelled')
      .at(-1)
    if (!s) return '沒有進行中的步驟'
    const who = `「${this.deptName(cfg, s.departmentId)}${s.agentId ? `／${s.agentId}` : ''}」`
    if (s.status === 'pending' && waiting.length > 0)
      return `在等依賴的工作項目 ${waiting.join('、')} 合併進 main`
    const state: Record<FlowStep['status'], string> = {
      pending: '排隊等派出',
      dispatched: '正在做',
      waiting_user: '在等你回答問題',
      waiting_handoff: '在等別的部門交回',
      held: '停下來等你決定',
      done: '做完了',
      cancelled: '取消了',
    }
    return `${who}${state[s.status]}`
  }

  /* ───────── 事件 ───────── */

  private onBus(ev: PlatformEvent): void {
    if (this.closed) return
    if (ev.type === 'run.event') {
      this.lastProgress.set(ev.runId, this.now().getTime())
      if (ev.event.type === 'deliverable') {
        this.deliverables.set(ev.runId, ev.event.deliverable)
        // 不是流程引擎派的工作（除錯頁）也會進來；留個上限
        if (this.deliverables.size > 1000) {
          const first = this.deliverables.keys().next().value
          if (first) this.deliverables.delete(first)
        }
      }
    } else if (ev.type === 'run.updated') {
      if (ev.run.status === 'running') this.lastProgress.set(ev.run.id, this.now().getTime())
      if (TERMINAL_RUN.has(ev.run.status)) {
        const id = ev.run.id
        // #95：這次工作不在主線工作樹工作了（別的工作的檢查要知道它什麼時候結束）
        for (const w of this.mainWriters.get(ev.run.companyId) ?? []) {
          if (w.runId === id && w.end === null) w.end = ++this.guardSeq
        }
        void this.serial(async () => {
          await this.processRun(id)
          await this.flushDeferredCommits()
        }).catch(() => undefined)
      }
    }
  }

  /** 一次工作結束（或在等使用者）：看交付決定下一步 */
  private async processRun(runId: string): Promise<void> {
    const ref = this.runIndex.get(runId)
    if (!ref) return
    const c = this.cases.get(ref.caseId)
    const step = c?.steps.find((s) => s.id === ref.stepId)
    if (!c || !step || step.currentRunId !== runId) {
      this.runIndex.delete(runId)
      return
    }
    const run = this.o.manager.peekRun(runId)
    if (!run || !TERMINAL_RUN.has(run.status)) return
    this.runIndex.delete(runId)
    this.lastProgress.delete(runId)
    step.currentRunId = null
    step.updatedAt = this.iso()
    this.touch(c)
    const d = this.deliverables.get(runId) ?? (await this.readDeliverable(runId))
    this.deliverables.delete(runId)
    const cfg = await this.cfgSafe(c.companyId)
    // #95：這次工作有沒有動到主線工作樹或別人的 worktree（有就先還原）
    const guard = await this.guardFinish(c, cfg, step, run)
    // 審查在主線工作樹的合併卡在衝突：平台放棄那次合併、把 main 還原（審查自己不能 abort）
    await this.abortStuckReviewMerge(c, cfg, step, run)
    if (step.status === 'cancelled') return
    if (!cfg) return
    this.resolveStuckQuestions(c, step)
    if (step.redispatchAfterCancel) {
      step.redispatchAfterCancel = false
      step.status = 'pending'
      this.note(
        c,
        'step.restarted',
        `「${this.deptName(cfg, step.departmentId)}${step.agentId ? `／${step.agentId}` : ''}」用新的對話重做`,
        {
          stepId: step.id,
          runId,
        },
      )
      return
    }
    if (step.status !== 'dispatched') return
    if (run.status === 'waiting_user') return this.onQuestion(c, cfg, step, run, d)
    if (run.status === 'succeeded') {
      if (!d) {
        if (this.retryFormat(c, cfg, step, run)) return
        return this.onFailure(
          c,
          cfg,
          step,
          run,
          `沒有交出規定格式的交付內容${run.summary?.startsWith('沒有有效的交付') ? `（${run.summary}）` : ''}`,
        )
      }
      if (guard && d.decision !== 'question') return this.rejectForGuard(c, cfg, step, run, guard)
      return await this.onDeliverable(c, cfg, step, run, d)
    }
    return this.onFailure(
      c,
      cfg,
      step,
      run,
      run.error ?? (run.status === 'cancelled' ? '工作被取消' : '工作失敗'),
    )
  }

  private async readDeliverable(runId: string): Promise<Deliverable | undefined> {
    try {
      const events = await this.o.manager.runEvents(runId)
      const last = events.filter((e) => e.type === 'deliverable').at(-1)
      return last?.type === 'deliverable' ? last.deliverable : undefined
    } catch {
      return undefined
    }
  }

  private onQuestion(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable | undefined,
  ): void {
    const dept = findDepartment(cfg.departments, step.departmentId)
    const text = (d?.question ?? run.question ?? '').trim() || '（agent 沒有寫問題內容）'
    const ownerId = ownerDepartmentId(cfg.flows)
    // 只有可以直接找使用者的部門自己問；其他部門由案件負責部門（專案經理）轉
    const via =
      dept?.permissions.canContactUser || !ownerId
        ? null
        : { departmentId: ownerId, agentId: this.firstAgentId(cfg, ownerId) }
    const q = this.addHandoff(c, {
      kind: 'question',
      from: this.stepParty(step),
      to: via ? this.deptParty(via.departmentId, via.agentId) : USER,
      decision: 'question',
      ...(d ? this.fromDeliverable(d) : {}),
      question: text,
      workItemId: step.workItemId,
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    if (via) {
      this.addHandoff(c, {
        kind: 'relay',
        from: this.deptParty(via.departmentId, via.agentId),
        to: USER,
        decision: 'question',
        question: text,
        done: `「${this.deptName(cfg, via.departmentId)}」轉達「${this.deptName(cfg, step.departmentId)}」的問題`,
        workItemId: step.workItemId,
        attachments: [{ kind: 'handoff', ref: q.id, label: '原本的問題' }],
      })
    }
    step.status = 'waiting_user'
    this.openQuestion(c, cfg, {
      kind: 'agent',
      askedBy: { departmentId: step.departmentId, agentId: step.agentId },
      via,
      text,
      stepId: step.id,
      workItemId: step.workItemId,
      note: null,
    })
  }

  private onFailure(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun | null,
    reason: string,
  ): void {
    // #101 基準跑不出結果：不找使用者，案件照常繼續（沒有基準可以比）
    if (step.kind === 'baseline' && isOpen(c)) {
      step.status = 'cancelled'
      step.updatedAt = this.iso()
      this.finishBaselineWithout(c, 'failed', `基準沒有跑出結果：${reason}`, {
        stepId: step.id,
        runId: run?.id ?? null,
      })
      return
    }
    step.status = 'held'
    step.updatedAt = this.iso()
    // 已結案／取消的案件不再開問題（#70：結案後還在跑的文件副本被取消，曾經在已結案的案件開出「要不要重做」）
    if (!isOpen(c)) {
      step.status = 'cancelled'
      this.note(
        c,
        'step.dropped',
        `案件已經結束，「${this.deptName(cfg, step.departmentId)}」沒完成的工作不再重做：${reason}`,
        {
          stepId: step.id,
          runId: run?.id ?? null,
        },
      )
      return
    }
    this.openQuestion(c, cfg, {
      kind: 'failure',
      askedBy: this.ownerRef(cfg),
      via: null,
      text: `「${this.deptName(cfg, step.departmentId)}」的工作沒有完成：${reason}。回答後會用新的對話重做（可以附上補充說明）`,
      stepId: step.id,
      workItemId: step.workItemId,
      note: run?.id ?? null,
    })
  }

  /**
   * 交付格式不對（runner 回報「沒有有效的交付」）：第一次由平台帶著錯誤原因自動重做（全新對話），
   * 不用使用者回答「請照規定重做」；同一步第二次還不對才問使用者（#70 第二次試跑）
   */
  private retryFormat(c: FlowCase, cfg: FlowCompanyConfig, step: FlowStep, run: AgentRun): boolean {
    const summary = run.summary ?? ''
    if (!isOpen(c) || !summary.startsWith('沒有有效的交付') || step.formatRetries >= 1) return false
    step.formatRetries += 1
    const h = this.addHandoff(c, {
      kind: 'reject',
      from: PLATFORM,
      to: this.stepParty(step),
      decision: 'reject',
      done: '平台檢查你上一次的交付格式，不合格；請照錯誤原因修正，重新交出（只要改交付內容，已經做好的工作不用重做）',
      rejectReason: summary.slice(0, 4000),
      workItemId: step.workItemId,
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    step.inputHandoffIds.push(h.id)
    step.status = 'pending'
    step.updatedAt = this.iso()
    this.note(
      c,
      'step.format-retry',
      `「${this.deptName(cfg, step.departmentId)}」的交付格式不對，平台自動請它重做一次：${summary.slice(0, 300)}`,
      { stepId: step.id, runId: run.id, handoffId: h.id },
    )
    return true
  }

  private async onDeliverable(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    delivered: Deliverable,
  ): Promise<void> {
    // 測試注入（沒開就是原本的交付）：指定工作項目的「通過」改成退件
    const d = this.applyRejectFault(c, cfg, step, run, delivered)
    // 引用其他公司的研究報告：要對得上共用研究索引（#69），對不上就當成沒有交出合格的交付
    if (d.decision !== 'question' && d.formatId === 'research-report' && this.o.research) {
      const r = parseDetails('research-report', d.details)
      const problems = r ? this.o.research.validateReuse(r.reusedReports) : []
      if (problems.length > 0) {
        return this.onFailure(
          c,
          cfg,
          step,
          run,
          `引用其他公司的研究報告對不上共用研究索引：${problems.join('；')}`,
        )
      }
    }
    // #101 平台照這個案件真的基準（或沒有基準）再檢查一次測試結果；優化案件的需求文件要有可以量的目標
    if (this.rejectForCaseRules(c, cfg, step, run, d)) return
    // 排程：檢查前先看公司工作區現在有沒有專案（要不要專案骨架）
    if (d.formatId === 'schedule') await this.refreshScaffoldNeeded(c)
    // 解合併衝突的工程師交出來了：合併要真的結束（沒有沒解的檔案、沒有衝突標記、commit 了）
    if (await this.rejectUnresolvedMerge(c, cfg, step, run, d)) return
    // #92 優化工作項目：數據沒有改善，審查交 pass 也不算數，退回優化工程師（算一次退件）
    if (this.rejectNotImproved(c, cfg, step, run, d)) return
    // 審查通過：平台確認工作分支真的合併進 main，沒有就退回審查重做（算一次退件）
    if (await this.rejectUnmerged(c, cfg, step, run, d)) return
    this.handleDeliverable(c, cfg, step, run, d)
    this.afterDeliverable(c, cfg, step, run, d)
    // 文件與驗證結果進版控：這次工作目錄裡的 docs/、verification/ 由平台 commit
    // （放在 afterDeliverable 後面：平台替文件部門寫的交接文件也要一起進去；下一關在這之後才派出）
    await this.commitOutputs(c, cfg, step, run, d)
  }

  /* ───────── 公司工作區的 git（#70 第二次試跑） ───────── */

  /** 這一步要不要在工作項目自己的 worktree 做：圖 2 主線上有工作項目、不是負責合併的部門 */
  private usesWorktree(dept: DepartmentConfig, s: FlowStep): boolean {
    return !!this.o.git && s.kind === 'main' && !!s.workItemId && !dept.permissions.canMerge
  }

  /** 這一步是不是「審查通過要合併」：負責合併的部門在圖 2 主線上交出 pass，工作項目有 worktree */
  private mergeTarget(
    c: FlowCase,
    dept: DepartmentConfig | undefined,
    s: FlowStep,
  ): WorkItem | undefined {
    if (!this.o.git || !dept?.permissions.canMerge || s.kind !== 'main' || !s.workItemId) return
    const item = c.workItems.find((w) => w.id === s.workItemId)
    return item?.worktree ? item : undefined
  }

  private async rejectUnmerged(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): Promise<boolean> {
    if (d.decision !== 'pass') return false
    const dept = findDepartment(cfg.departments, step.departmentId)
    const item = this.mergeTarget(c, dept, step)
    if (!item?.worktree || !this.o.git) return false
    const flow = step.flowId ? findFlow(cfg.flows, step.flowId) : undefined
    const node = flow && step.nodeId ? findNode(flow, step.nodeId) : undefined
    const check = await this.o.git.checkMerged(c.companyId, item.worktree)
    if (check.merged) {
      item.mergedCommit = check.commit
      item.updatedAt = this.iso()
      this.note(
        c,
        'work-item.merged',
        `平台確認工作項目「${item.title}」的分支已合併進 main：${check.reason}`,
        { stepId: step.id, runId: run.id },
      )
      return false
    }
    // 只做檢查的工作項目（role 是 test／ui-verify：做的人是驗證部門，交的是驗證報告）：他可以只跑檢查、
    // 什麼檔案都不用加（例如「整體涵蓋率與不改動檢查」）。工作分支沒有新提交不是漏了 commit，是沒有東西要合併——
    // 照通過處理，不要退回去要他 commit（他沒有東西可以 commit，會一直退到找使用者）
    if (check.kind === 'no-commits' && (item.role === 'test' || item.role === 'ui-verify')) {
      item.updatedAt = this.iso()
      this.note(
        c,
        'work-item.nothing-to-merge',
        `工作項目「${item.title}」只做檢查、工作分支 ${item.worktree.branch} 沒有新的提交：沒有東西要合併進 main，照審查通過處理`,
        { stepId: step.id, runId: run.id },
      )
      return false
    }
    if (!flow || node?.type !== 'department') return false
    // 審查沒合併成功：先把 main 併進工作分支看看——有衝突交給工程師解、main 有新的程式就重新驗證
    if (
      check.kind === 'not-merged' &&
      (await this.syncWithMain(c, cfg, flow, node, step, item, 'after-review'))
    ) {
      return true
    }
    const branch = item.worktree.branch
    // 工作分支根本沒有新提交：審查合併不了，退回開發（審查的退件邊）把改動 commit 上去
    const rejectEdge = outEdges(flow, node.id, 'reject')[0]
    const devNode = rejectEdge ? findNode(flow, rejectEdge.to) : undefined
    const toDev = check.kind === 'no-commits' && devNode?.type === 'department'
    const target = toDev && devNode?.type === 'department' ? devNode : node
    const reason = toDev
      ? `審查交了「通過」，但${check.reason}。開發要在 ${this.o.git.pathOf(item.worktree.path)} 把改動 commit 到 ${branch}，再交給驗證、審查`
      : `審查交了「通過」，但${check.reason}。請在主線工作樹（${this.o.git.pathOf(null)}，一直在 main 上）執行 git merge --no-ff ${branch}，再交一次；合併出現衝突就不要自己解，照常交出（details.merge.merged 寫 false），平台會交給做這個工作項目的工程師處理`
    const h = this.addHandoff(c, {
      kind: 'reject',
      from: PLATFORM,
      to: this.nodeParty(target),
      decision: 'reject',
      done: '平台檢查審查通過的工作分支有沒有合併進 main：沒有',
      rejectReason: reason,
      workItemId: step.workItemId,
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    step.status = 'done'
    this.note(c, 'merge.missing', `「${this.deptName(cfg, step.departmentId)}」${reason}`, {
      stepId: step.id,
      runId: run.id,
      handoffId: h.id,
    })
    if (toDev) {
      this.copyToDocs(c, cfg, h)
      this.sendBack(c, cfg, flow, target, step.workItemId, h, reason)
      return true
    }
    const again = this.sendBack(c, cfg, flow, node, step.workItemId, h, reason)
    // 重做的審查也要看到原本收到的交接單（驗證報告等）
    again.inputHandoffIds = [
      ...step.inputHandoffIds.filter((id) => id !== h.id),
      ...again.inputHandoffIds,
    ]
    return true
  }

  private async commitOutputs(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): Promise<void> {
    const git = this.o.git
    if (!git || d.decision === 'question') return
    const dept = findDepartment(cfg.departments, step.departmentId)
    const agent = dept?.agents.find((a) => a.id === step.agentId)
    const profile = dept
      ? cfg.departments.toolProfiles.find((p) => p.id === agentToolProfileId(dept, agent))
      : undefined
    if (!profile || profile.writePaths.length === 0) return
    // 平台替文件部門寫的交接文件（documents）也在 docs/ 裡：先等它寫完
    await this.o.documents?.flush()
    const item = step.workItemId ? c.workItems.find((w) => w.id === step.workItemId) : undefined
    const where = run.workdir ? (item?.worktree?.branch ?? run.workdir) : 'main'
    const decision = d.decision === 'reject' ? '退件' : '通過'
    const message = `文件：「${this.deptName(cfg, step.departmentId)}」交出的文件與驗證結果（${decision}）進版控（案件 ${c.id}「${c.title.slice(0, 60)}」，步驟 ${step.id}${item ? `，工作項目 ${item.id}` : ''}）`
    // 主線工作樹：審查正在合併就先不 commit，等審查那一步結束（flushDeferredCommits）
    if (!run.workdir && this.mergingInMain(c.companyId, cfg)) {
      const list = this.deferredMainCommits.get(c.companyId) ?? []
      list.push({
        caseId: c.id,
        stepId: step.id,
        runId: run.id,
        dept: this.deptName(cfg, step.departmentId),
        message,
      })
      this.deferredMainCommits.set(c.companyId, list)
      this.note(
        c,
        'outputs.commit-deferred',
        `「${this.deptName(cfg, step.departmentId)}」寫的 docs／verification 先不 commit：審查正在主線工作樹合併工作分支，等審查那一步結束平台再 commit 進 main`,
        { stepId: step.id, runId: run.id },
      )
      return
    }
    let r
    try {
      r = await git.commitOutputs(c.companyId, run.workdir, message)
    } catch (err) {
      r = { committed: false, commit: null, error: String(err) }
    }
    if (r.committed) {
      if (!run.workdir && r.commit) this.recordPlatformCommit(c.companyId, r.commit)
      this.note(
        c,
        'outputs.committed',
        `平台把「${this.deptName(cfg, step.departmentId)}」寫的 docs／verification commit 進 ${where}（${(r.commit ?? '').slice(0, 7)}）`,
        { stepId: step.id, runId: run.id },
      )
    } else if (r.error) {
      this.note(
        c,
        'outputs.commit-failed',
        `docs／verification 沒有 commit 進 ${where}：${r.error}`,
        {
          stepId: step.id,
          runId: run.id,
        },
      )
    }
  }

  /** 這家公司有沒有「審查（負責合併的部門）正在主線工作樹做要合併的那一步」 */
  private mergingInMain(companyId: string, cfg: FlowCompanyConfig): boolean {
    for (const c of this.cases.values()) {
      if (c.companyId !== companyId) continue
      for (const s of c.steps) {
        if (s.status !== 'dispatched') continue
        const dept = findDepartment(cfg.departments, s.departmentId)
        if (this.mergeTarget(c, dept, s)) return true
      }
    }
    return false
  }

  /** 審查合併期間延後的主線 commit：那家公司已經沒有審查在合併就補 commit（一個 commit） */
  private async flushDeferredCommits(): Promise<void> {
    const git = this.o.git
    if (!git) return
    for (const [companyId, list] of [...this.deferredMainCommits]) {
      if (list.length === 0) {
        this.deferredMainCommits.delete(companyId)
        continue
      }
      const cfg = await this.cfgSafe(companyId)
      if (!cfg || this.mergingInMain(companyId, cfg)) continue
      this.deferredMainCommits.delete(companyId)
      const first = list[0]!
      const message =
        list.length === 1
          ? first.message
          : `${first.message}；同一個 commit 也含審查合併期間延後的另外 ${list.length - 1} 次交付（${list
              .slice(1)
              .map((x) => `「${x.dept}」步驟 ${x.stepId}`)
              .join('、')}）`
      let r: CommitResult
      try {
        r = await git.commitOutputs(companyId, null, message)
      } catch (err) {
        r = { committed: false, commit: null, error: String(err) }
      }
      if (r.committed && r.commit) this.recordPlatformCommit(companyId, r.commit)
      for (const id of new Set(list.map((x) => x.caseId))) {
        const c = this.cases.get(id)
        if (!c) continue
        const mine = list.filter((x) => x.caseId === id)
        const refs = { stepId: mine[0]!.stepId, runId: mine[0]!.runId }
        const who = [...new Set(mine.map((x) => `「${x.dept}」`))].join('')
        if (r.committed) {
          this.note(
            c,
            'outputs.committed',
            `審查那一步結束，平台把延後的${who}寫的 docs／verification commit 進 main（${(r.commit ?? '').slice(0, 7)}）`,
            refs,
          )
        } else if (r.error) {
          this.note(
            c,
            'outputs.commit-failed',
            `延後的 docs／verification 沒有 commit 進 main：${r.error}`,
            refs,
          )
        }
        this.touch(c)
      }
    }
  }

  /** 工作項目做完（合併了）或取消、案件結束：移除它的 worktree（分支保留） */
  private releaseWorktree(c: FlowCase, item: WorkItem, why: string): void {
    const git = this.o.git
    const wt = item.worktree
    if (!git || !wt || wt.status !== 'active') return
    void git
      .removeWorktree(c.companyId, wt)
      .catch((err: unknown) => String(err))
      .then((err: string | null) =>
        this.serial(async () => {
          if (item.worktree !== wt) return
          wt.status = err ? 'failed' : 'removed'
          wt.error = err ?? null
          item.updatedAt = this.iso()
          this.note(
            c,
            err ? 'worktree.remove-failed' : 'worktree.removed',
            err
              ? `工作項目「${item.title}」的 worktree（${wt.path}）沒有移除：${err}`
              : `工作項目「${item.title}」${why}，平台移除它的 worktree（${wt.path}；分支 ${wt.branch} 保留）`,
          )
        }),
      )
      .catch(() => undefined)
  }

  /* ───────── 合併衝突：平台把 main 併進工作分支，有衝突交給做這一項的工程師解 ───────── */

  /** 審查那一步結束時，主線工作樹還有沒結束的合併（衝突）：平台放棄那次合併，main 回到合併前 */
  private async abortStuckReviewMerge(
    c: FlowCase,
    cfg: FlowCompanyConfig | null,
    step: FlowStep,
    run: AgentRun,
  ): Promise<void> {
    const git = this.o.git
    if (!cfg || !git?.mergeInProgress || !git.abortMerge) return
    const dept = findDepartment(cfg.departments, step.departmentId)
    if (!this.mergeTarget(c, dept, step)) return
    // 還有別的審查正在主線工作樹合併：那個合併不是這一步的，不動
    for (const other of this.cases.values()) {
      if (other.companyId !== c.companyId) continue
      for (const x of other.steps) {
        if (x === step || x.status !== 'dispatched' || !x.currentRunId) continue
        if (this.mergeTarget(other, findDepartment(cfg.departments, x.departmentId), x)) return
      }
    }
    const left = await git.mergeInProgress(c.companyId, null).catch(() => null)
    if (left === null) return
    const err = await git.abortMerge(c.companyId, null).catch((e: unknown) => String(e))
    this.note(
      c,
      'merge.aborted',
      err
        ? `審查在主線工作樹的合併沒有結束（${left.length} 個檔案有衝突），平台放棄合併失敗：${err}，請手動檢查 main`
        : `審查在主線工作樹的合併有衝突（${left.slice(0, 10).join('、') || '沒有列出檔案'}）：平台放棄那次合併，main 回到合併前`,
      { stepId: step.id, runId: run.id },
    )
    this.touch(c)
  }

  /**
   * 審查前（派出審查之前）與審查交出通過但沒合併時：平台在工作項目的 worktree 把 main 併進工作分支。
   * - 已經是最新的：照常（回 false）
   * - 併進去了、沒有衝突：main 新的部分有動到程式 → 回到驗證在更新後的分支再驗一次（回 true）；只動文件就照常
   * - 有衝突：合併留在 worktree 裡，開「解決合併衝突」的工作單給做這一項的工程師（回 true）；不算退件
   */
  private async syncWithMain(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    node: DepartmentNode,
    s: FlowStep,
    item: WorkItem,
    when: 'before-review' | 'after-review',
  ): Promise<boolean> {
    const git = this.o.git
    const wt = item.worktree
    if (!git?.updateFromMain || !wt || wt.status !== 'active') return false
    // 測試注入（沒開就什麼都不做）：先在 main 上改同一段，下面的合併才會真的衝突
    await this.injectConflictFault(c, s, item)
    let r: SyncResult
    try {
      r = await git.updateFromMain(c.companyId, wt)
    } catch (err) {
      r = { kind: 'error', error: String(err) }
    }
    // 平台動了這個 worktree：別的工作結束時的檢查不要把它當成被那次工作動到
    this.worktreeUse.set(`${c.companyId}|${wt.path}`, ++this.guardSeq)
    if (r.kind === 'up-to-date') return false
    if (r.kind === 'error') {
      this.note(
        c,
        'merge.sync-failed',
        `平台沒辦法把 main 併進工作項目「${item.title}」的分支 ${wt.branch}：${r.error}（照常交給審查）`,
        { stepId: s.id },
      )
      return false
    }
    if (r.kind === 'merged') {
      item.syncedMain = r.commit
      item.updatedAt = this.iso()
      this.note(
        c,
        'merge.synced',
        `平台把 main 的最新進度併進工作項目「${item.title}」的分支 ${wt.branch}（${r.commit.slice(0, 7)}，沒有衝突；main 那邊改了 ${r.files.length} 個檔案${r.codeChanged ? '' : r.testsOnly ? '，兩邊都只加測試檔、沒有改到同一個檔案，不用重新驗證（整體驗收會跑完整測試）' : '，都是文件與驗證結果，不用重新驗證'}）`,
        { stepId: s.id },
      )
      if (!r.codeChanged) return false
      return this.reverifyAfterSync(c, cfg, flow, node, s, item, r.files, when)
    }
    return await this.startConflictResolution(c, cfg, flow, node, s, item, r, when)
  }

  /** main 併進來之後程式變了：這個工作項目回到驗證，在更新後的分支再驗一次，過了再審查 */
  private reverifyAfterSync(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    node: DepartmentNode,
    s: FlowStep,
    item: WorkItem,
    files: string[],
    when: 'before-review' | 'after-review',
  ): boolean {
    const edge = flow.edges.find(
      (e) =>
        e.kind === 'handoff' && e.to === node.id && findNode(flow, e.from)?.type === 'department',
    )
    const vNode = edge ? findNode(flow, edge.from) : undefined
    if (vNode?.type !== 'department' || vNode.workItems === 'split') return false
    const branch = item.worktree?.branch ?? ''
    const h = this.addHandoff(c, {
      kind: 'handoff',
      from: PLATFORM,
      to: this.nodeParty(vNode),
      decision: 'pass',
      done: `平台把 main 的最新進度併進 ${branch}（沒有衝突）。上次驗證之後這個分支的程式變了，請在更新後的分支重新驗證一次：跑全部測試、照完成條件再測。過了才交給審查合併`,
      notes: '這不是退件：別的工作項目先合併進 main 了，所以要在合起來之後的程式上再確認一次',
      sections: [
        {
          title: 'main 那邊改了的檔案',
          body: files.slice(0, 50).join('\n') || '（沒有列出）',
        },
      ],
      workItemId: item.id,
    })
    const last = c.steps
      .filter((x) => x.workItemId === item.id && x.nodeId === vNode.id && x.agentId)
      .at(-1)
    s.status = when === 'before-review' ? 'cancelled' : 'done'
    s.updatedAt = this.iso()
    this.createStep(c, {
      kind: 'main',
      flowId: flow.id,
      node: vNode,
      workItemId: item.id,
      agentId: last?.agentId ?? null,
      inputHandoffIds: [h.id],
    })
    this.note(
      c,
      'merge.reverify',
      `工作項目「${item.title}」的分支併進了 main 新的程式，回到「${this.deptName(cfg, vNode.department)}」再驗一次，過了再審查`,
      { handoffId: h.id, stepId: s.id },
    )
    this.touch(c)
    return true
  }

  /** 併 main 有衝突：開「解決合併衝突」的工作單給做這個工作項目的工程師（不算退件） */
  private async startConflictResolution(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    node: DepartmentNode,
    s: FlowStep,
    item: WorkItem,
    r: Extract<SyncResult, { kind: 'conflict' }>,
    when: 'before-review' | 'after-review',
  ): Promise<boolean> {
    const git = this.o.git
    const wt = item.worktree
    const edge = outEdges(flow, node.id, 'reject')[0]
    const devNode = edge ? findNode(flow, edge.to) : undefined
    if (!git || !wt || devNode?.type !== 'department') return false
    // main 那一邊：已經合併、也改到這些檔案的工作項目
    const others: WorkItem[] = []
    if (git.changedFiles && r.files.length > 0) {
      const mine = new Set(r.files)
      for (const other of this.cases.values()) {
        if (other.companyId !== c.companyId) continue
        for (const w of other.workItems) {
          if (w.id === item.id && other.id === c.id) continue
          if (w.status === 'cancelled' || !w.worktree?.base) continue
          // 看 git（分支已經在 main 上），不看工作項目的狀態：審查剛合併、平台還沒處理到它的交付時也算
          const merged = git.isAncestor
            ? await git.isAncestor(c.companyId, w.worktree.branch, 'main').catch(() => false)
            : w.status === 'done'
          if (!merged) continue
          const files = await git
            .changedFiles(c.companyId, w.worktree.base, w.worktree.branch)
            .catch(() => [] as string[])
          if (files.some((f) => mine.has(f))) others.push(w)
        }
      }
    }
    item.mergeConflict = {
      files: r.files.slice(0, 500),
      withWorkItemIds: others.map((w) => w.id).slice(0, 50),
      at: this.iso(),
    }
    item.updatedAt = this.iso()
    const path = git.pathOf(wt.path)
    const fileList =
      r.files.length > 0
        ? r.files.map((f) => `- ${f}`).join('\n')
        : '（都解了但合併還沒 commit：git status 看一下，再 git commit）'
    const h = this.addHandoff(c, {
      kind: 'work-order',
      from: PLATFORM,
      to: this.nodeParty(devNode),
      done: `工作單：解決合併衝突（${item.title}）`,
      notes: '這不是退件：別的工作項目先合併進 main，跟你這一項改到同樣的地方。解完照常驗證、審查',
      sections: [
        {
          title: '做什麼',
          body: `平台把 main 的最新進度併進你的工作分支 ${wt.branch}（${path}）時有衝突。合併還在進行中，衝突標記（<<<<<<<、=======、>>>>>>>）留在檔案裡，請在這個 worktree 把衝突解掉`,
        },
        { title: '衝突的檔案', body: fileList },
        {
          title: '兩邊的工作項目',
          body: [
            `你這一邊：${item.id}「${item.title}」（做完：${item.doneWhen || '照工作單'}）`,
            others.length > 0
              ? `main 那一邊（已經合併、也改到這些檔案）：${others.map((w) => `${w.id}「${w.title}」（做完：${w.doneWhen || '照工作單'}）`).join('；')}`
              : 'main 那一邊：平台找不到是哪個工作項目，用 git log main -- <檔案> 看是誰改的',
          ].join('\n'),
        },
        {
          title: '怎麼解',
          body: [
            '1. 打開每個衝突的檔案，把兩邊的內容整理成**兩邊的功能都保留**的版本（對照兩邊的完成條件；不要整段丟掉別人的改動），拿掉衝突標記。',
            '2. 每個檔案解完就 git add <檔案>。',
            '3. 全部解完後 git commit（這個 commit 會結束合併）。',
            '4. 跑全部測試，都過才交出（交付照常是程式改動說明）。',
            '不能用 git merge、git rebase、git merge --abort、git reset --hard（平台會擋）；真的解不了就 decision=question 說明卡在哪',
          ].join('\n'),
        },
        {
          title: '什麼時候算做完',
          body: '檔案裡沒有衝突標記、合併已經 commit、全部測試通過',
        },
      ],
      workItemId: item.id,
    })
    const lastDev = c.steps
      .filter((x) => x.workItemId === item.id && x.nodeId === devNode.id && x.agentId)
      .at(-1)
    s.status = when === 'before-review' ? 'cancelled' : 'done'
    s.updatedAt = this.iso()
    this.createStep(c, {
      kind: 'main',
      flowId: flow.id,
      node: devNode,
      workItemId: item.id,
      agentId: lastDev?.agentId ?? null,
      inputHandoffIds: [h.id],
    })
    this.note(
      c,
      'merge.conflict',
      `平台把 main 併進工作項目「${item.title}」的分支 ${wt.branch} 時有衝突（${r.files.slice(0, 10).join('、') || '合併還沒 commit'}）${others.length > 0 ? `，跟已經合併的 ${others.map((w) => `「${w.title}」`).join('、')}改到同樣的地方` : ''}：交給做這一項的工程師解，解完照常驗證、審查（不算退件）`,
      { handoffId: h.id, stepId: s.id },
    )
    this.touch(c)
    return true
  }

  /** 解合併衝突的工程師交出通過：合併要真的結束了才往下走；沒有就退回同一個人（算一次退件） */
  private async rejectUnresolvedMerge(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): Promise<boolean> {
    if (d.decision !== 'pass' || step.kind !== 'main' || !step.workItemId) return false
    const item = c.workItems.find((w) => w.id === step.workItemId)
    const git = this.o.git
    if (!item?.mergeConflict || !item.worktree || !git?.mergeInProgress) return false
    const dept = findDepartment(cfg.departments, step.departmentId)
    if (!dept || !this.usesWorktree(dept, step)) return false
    const path = item.worktree.path
    const left = await git.mergeInProgress(c.companyId, path).catch(() => null)
    const marks =
      left === null && git.conflictMarkers
        ? await git
            .conflictMarkers(c.companyId, path, item.mergeConflict.files)
            .catch(() => [] as string[])
        : []
    if (left === null && marks.length === 0) {
      item.mergeConflict = null
      item.updatedAt = this.iso()
      this.note(
        c,
        'merge.conflict-resolved',
        `工作項目「${item.title}」的合併衝突解完了（合併已經 commit），照常驗證、審查`,
        { stepId: step.id, runId: run.id },
      )
      return false
    }
    const flow = step.flowId ? findFlow(cfg.flows, step.flowId) : undefined
    const node = flow && step.nodeId ? findNode(flow, step.nodeId) : undefined
    if (!flow || node?.type !== 'department') return false
    const reason =
      left !== null
        ? left.length > 0
          ? `平台檢查：合併還沒結束，這些檔案的衝突還沒解（解完要 git add）：${left.slice(0, 20).join('、')}`
          : '平台檢查：衝突都 git add 了，但合併還沒 commit（在 worktree 裡 git commit 結束合併）'
        : `平台檢查：這些檔案 commit 進去了，但裡面還留著衝突標記（<<<<<<<／>>>>>>>）：${marks.slice(0, 20).join('、')}`
    const h = this.addHandoff(c, {
      kind: 'reject',
      from: PLATFORM,
      to: this.stepParty(step),
      decision: 'reject',
      done: '平台檢查合併衝突有沒有解完：沒有',
      rejectReason: reason,
      workItemId: item.id,
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    step.status = 'done'
    const again = this.sendBack(c, cfg, flow, node, item.id, h, reason)
    again.inputHandoffIds = [
      ...step.inputHandoffIds.filter((id) => id !== h.id),
      ...again.inputHandoffIds,
    ]
    return true
  }

  /* ───────── 測試注入（PAO_TEST_FAULTS；沒開的時候這三個函式都直接返回） ───────── */

  /** (A) 審查前平台併 main 之前：在 main 上對這個工作分支改過的同一段加一行（標明是注入的 commit） */
  private async injectConflictFault(c: FlowCase, s: FlowStep, item: WorkItem): Promise<void> {
    const faults = this.o.faults
    const git = this.o.git
    const wt = item.worktree
    if (!faults || !git?.injectMainConflict || !wt) return
    const f = faults.conflictFor(item)
    if (!f) return
    let r: Awaited<ReturnType<NonNullable<WorkspaceGitApi['injectMainConflict']>>>
    try {
      r = await git.injectMainConflict(c.companyId, wt, f)
    } catch (err) {
      r = { ok: false, reason: String(err) }
    }
    if (!r.ok) {
      this.log('warn', `${TEST_FAULT_MARK}合併衝突沒有注入（${item.id}）：${r.reason}`)
      return
    }
    // 平台自己的 commit：別的工作結束時的主線檢查不要把它算在那次工作頭上
    this.recordPlatformCommit(c.companyId, r.commit)
    faults.markConflict(item, r.commit, r.file)
    this.note(
      c,
      'test-fault.conflict',
      `${TEST_FAULT_MARK}平台故意在 main 上改了 ${r.file}（commit ${r.commit.slice(0, 7)}，${r.mode === 'add-add' ? '兩邊都新增同一個檔案' : '跟工作分支改到同一段'}），讓工作項目「${item.title}」併 main 時真的衝突。這不是真的工作造成的`,
      { stepId: s.id },
    )
  }

  /** (B) 指定工作項目的驗證交「通過」：改成退件（agent 是真的跑完了；之後的退件、升級都是原本的流程） */
  private applyRejectFault(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): Deliverable {
    const faults = this.o.faults
    if (!faults || d.decision !== 'pass' || step.kind !== 'main' || !step.workItemId) return d
    if (d.requests.length > 0) return d
    const item = c.workItems.find((w) => w.id === step.workItemId)
    const dept = findDepartment(cfg.departments, step.departmentId)
    // 負責合併的部門交通過時已經合併進 main 了，改成退件會跟 git 對不上：不注入
    if (!item || !dept || dept.permissions.canMerge) return d
    const f = faults.takeReject(item, step.departmentId)
    if (!f) return d
    const reason = `${TEST_FAULT_MARK}（平台故意退件第 ${f.n}/${f.of} 次，不是「${dept.name}」的判斷）${f.reason}`
    this.note(
      c,
      'test-fault.reject',
      `${TEST_FAULT_MARK}「${dept.name}」對工作項目「${item.title}」交的是通過，平台故意改成退件（第 ${f.n}/${f.of} 次）：${f.reason}`,
      { stepId: step.id, runId: run.id },
    )
    // 驗證報告：退件要指出哪一項不過（平台的案件規則會檢查），把第一項完成條件標成不過
    const v =
      d.formatId === 'verification-report' ? parseDetails('verification-report', d.details) : null
    const first = v?.criteria[0]
    if (v && first && !v.criteria.some((k) => k.result === 'fail')) {
      first.result = 'fail'
      first.evidence = reason.slice(0, 2000)
      if (first.reproSteps.length === 0) first.reproSteps = [`${TEST_FAULT_MARK}${f.reason}`]
    }
    return {
      ...d,
      decision: 'reject',
      rejectReason: reason.slice(0, 4000),
      ...(v ? { details: v } : {}),
    }
  }

  /** (C) 整體驗收第 1 輪的第一份報告：把一項改成不過（之後開修正工作項目、再驗一輪都是原本的流程） */
  private applyAcceptanceFault(
    c: FlowCase,
    step: FlowStep,
    run: AgentRun,
    round: AcceptanceRound,
    details: NonNullable<ReturnType<typeof parseDetails<'acceptance-report'>>>,
    fallbackRole: string | null,
  ): string | null {
    const faults = this.o.faults
    if (!faults) return null
    const f = faults.takeAcceptance(
      round.round,
      details.criteria.map((x) => x.id),
    )
    if (!f) return null
    const x = details.criteria.find((k) => k.id === f.criterionId)
    if (!x) return null
    const was = x.result
    x.result = 'fail'
    x.evidence = `${TEST_FAULT_MARK}（平台故意判不過，驗收的人原本寫的是 ${was}）${f.reason}`.slice(
      0,
      2000,
    )
    x.fixRole = f.fixRole ?? x.fixRole ?? fallbackRole
    x.fixHint = f.fixHint ?? x.fixHint ?? f.reason
    details.verdict = 'fail'
    this.note(
      c,
      'test-fault.acceptance',
      `${TEST_FAULT_MARK}整體驗收第 ${round.round} 輪：平台故意把 ${x.id} 從 ${was} 改成不過：${f.reason}`,
      { stepId: step.id, runId: run.id },
    )
    return x.evidence
  }

  /* ───────── 專案骨架、驗收條件、專案的指令 ───────── */

  /** 公司工作區現在是不是還沒有專案（排程要不要專案骨架）；沒有 git 就不要求 */
  private async refreshScaffoldNeeded(c: FlowCase): Promise<boolean> {
    const git = this.o.git
    let needed = false
    if (git?.hasProject) {
      try {
        needed = !(await git.hasProject(c.companyId))
      } catch {
        needed = false
      }
    }
    this.scaffoldNeeded.set(c.id, needed)
    return needed
  }

  /** 這個角色的工作項目要不要用到專案（寫程式、測試、優化要；只交設計稿的不用） */
  private roleNeedsProject(cfg: FlowCompanyConfig, role: string | null | undefined): boolean {
    if (!role) return true
    const who = roleCandidates(cfg.departments, role, true)
    if (who.length === 0) return true
    return who.some((x) => {
      const dept = findDepartment(cfg.departments, x.departmentId)
      return !dept || agentFormatId(dept, x.agent) !== 'design-spec'
    })
  }

  /** 平台檢查排程：專案骨架、驗收條件有沒有都排到 */
  private scheduleGapProblems(c: FlowCase, cfg: FlowCompanyConfig, d: Deliverable): string[] {
    const crit = this.acceptanceCriteria(c)
    return [
      ...checkScheduleScaffold(d.workItems, {
        required: this.scaffoldNeeded.get(c.id) ?? false,
        needsProject: (w) => this.roleNeedsProject(cfg, w.role),
      }),
      ...(crit.version === null
        ? []
        : checkScheduleCoverage(
            d.workItems,
            crit.criteria,
            (w) => !!w.role && !c.needsUi && roleNeedsUi(cfg.departments, w.role),
          )),
    ]
  }

  /** 架構師與排程規劃師的工作內容：驗收條件的編號；排程另外寫要不要專案骨架、估計時間的單位 */
  private planningSection(c: FlowCase, formatId: string): string[] {
    if (formatId !== 'architecture-doc' && formatId !== 'schedule') return []
    const crit = this.acceptanceCriteria(c)
    const out: string[] = []
    if (crit.version !== null) {
      out.push(
        [
          `## 驗收條件（平台照需求文件 v${crit.version} 編號）`,
          ...crit.criteria.map((x) => `- \`${x.id}\`：${x.text}`),
          formatId === 'schedule'
            ? '每一項都要寫在至少一個工作項目的 `covers`（只能用上面的編號；會被略過的設計、畫面驗證工作項目不算）。少一項平台會退回請你重排。'
            : '每一項由哪些模組完成，寫在 `details.criteriaModules`（criterion 用上面的編號）。',
        ].join('\n'),
      )
    }
    if (formatId === 'schedule') {
      const needed = this.scaffoldNeeded.get(c.id) ?? false
      out.push(
        [
          '## 專案骨架與估計時間',
          needed
            ? '- 公司工作區**還沒有專案**：排程要有**剛好一個** `scaffold: true` 的工作項目（套件設定與安裝／測試／建置／啟動指令、測試工具、資料夾配置照架構文件、.gitignore、README），交給寫程式的角色；其他開發、測試、優化的工作項目都要直接或間接依賴它（`dependsOn`）。沒有平台會退回。'
            : '- 公司工作區已經有專案：不用排專案骨架（不要寫 `scaffold: true`）。',
          '- 估計時間用**分鐘**（`estimateMinutes`、`dueAfterMinutes`、`details.totalEstimateMinutes`）：做事的是 agent，一個工作項目大約是一次幾分鐘的工作，加上驗證與審查。',
        ].join('\n'),
      )
    }
    return out
  }

  /** 案件目前的專案指令：架構文件定的，被已經合併（或這個工作項目自己）的程式改動說明更新 */
  private currentCommands(
    c: FlowCase,
    forItemId: string | null,
  ): {
    commands: ProjectCommands | null
    howToRun: { start: string; env: string; seed: string } | null
  } {
    const arch = c.handoffs.find((h) => h.id === c.approvedPlanHandoffId)
    const a = arch ? parseDetails('architecture-doc', arch.details) : null
    let commands: ProjectCommands | null = a?.commands ?? null
    let howToRun: { start: string; env: string; seed: string } | null = null
    for (const h of c.handoffs) {
      if (h.kind !== 'handoff' || h.formatId !== 'change-note' || !h.workItemId) continue
      const w = c.workItems.find((x) => x.id === h.workItemId)
      if (!w || (w.status !== 'done' && w.id !== forItemId)) continue
      const d = parseDetails('change-note', h.details)
      if (!d) continue
      commands = applyCommandsPatch(commands, d.commandsChanged)
      if (d.howToRun) howToRun = d.howToRun
    }
    return { commands, howToRun }
  }

  /** 工作內容裡的「專案的指令」：做工作項目的人、驗證、審查、整體驗收、最終文件都會看到 */
  private commandsSection(c: FlowCase, s: FlowStep, formatId: string | null = null): string[] {
    const onItem = s.kind === 'main' && !!s.workItemId
    if (!onItem && s.kind !== 'acceptance' && !this.isFinalDocs(s)) return []
    const item = s.workItemId ? c.workItems.find((w) => w.id === s.workItemId) : undefined
    const { commands, howToRun } = this.currentCommands(c, s.workItemId)
    if (!commands && !howToRun && !item?.scaffold) return []
    const lines = ['## 專案的指令（平台整理的目前版本）']
    if (commands) {
      lines.push(
        `- 安裝：${commands.install ? `\`${commands.install}\`` : NO_INSTALL_STEP}`,
        `- 測試：\`${commands.test}\``,
        `- 建置：${commands.build ? `\`${commands.build}\`` : NO_BUILD_STEP}`,
        `- 啟動：${commands.start ? `\`${commands.start}\`` : NO_START_STEP}`,
        `- 連接埠怎麼決定：${commands.port || '（沒寫）'}`,
      )
    } else {
      lines.push('- 架構文件沒有寫指令。')
    }
    if (howToRun) {
      lines.push(
        `- 最近一次改動說明寫的啟動方式：\`${howToRun.start}\`${howToRun.env ? `；環境：${howToRun.env}` : ''}${howToRun.seed ? `；測試資料：${howToRun.seed}` : ''}`,
      )
    }
    // 「實際的指令寫在 details.commandsChanged」只對交程式改動說明的人說：
    // 驗證、審查的交付格式沒有這個欄位，照著寫整份交付會被擋下來
    const writesChangeNote = formatId === null || formatId === 'change-note'
    lines.push(
      item?.scaffold && !writesChangeNote
        ? '- 這個工作項目是**專案骨架**：請確認上面的指令真的跑得起來。指令跑不起來、或跟實際不一樣，寫在交付的 notes 或退件原因（你的交付格式沒有 `commandsChanged` 這個欄位，不要加）。'
        : item?.scaffold
          ? '- 你做的是**專案骨架**：把上面的指令真的建起來，實際的指令寫在 `details.commandsChanged`（`install`、`test` 兩欄一定要有：`test` 一定要是指令，專案真的不用安裝 `install` 就寫 `null`；有的話 build、start、port）。沒寫平台會退回。'
          : '- 照這些指令做。指令跑不起來、或跟實際不一樣：工程師改好後寫在 `details.commandsChanged`／`details.howToRun`，其他人寫在交付的 notes 或退件原因。',
    )
    return [lines.join('\n')]
  }

  /** 專案骨架的程式改動說明一定要附指令（install、test 兩欄都要有；install 可以是 null）：沒有就退回同一個人（算一次退件） */
  private checkScaffoldReport(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
    flow: FlowConfig | undefined,
    node: FlowNode | undefined,
  ): boolean {
    if (d.formatId !== 'change-note' || d.decision !== 'pass') return false
    const item = c.workItems.find((w) => w.id === step.workItemId)
    if (!item?.scaffold || !flow || node?.type !== 'department') return false
    const details = parseDetails('change-note', d.details)
    if (details && applyCommandsPatch(null, details.commandsChanged)) return false
    const reason =
      '平台檢查專案骨架的交付不合格：details.commandsChanged 要寫專案實際的指令（install、test 兩欄一定要有：test 一定要是指令，專案真的不用安裝 install 就寫 null；有的話 build、start，以及 port 怎麼決定），後面的工程師、驗證與文件都照這份指令做'
    const h = this.addHandoff(c, {
      kind: 'reject',
      from: PLATFORM,
      to: this.nodeParty(node),
      decision: 'reject',
      done: '平台檢查專案骨架有沒有附專案的指令：沒有',
      rejectReason: reason,
      workItemId: item.id,
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    step.status = 'done'
    this.note(c, 'scaffold.commands-missing', `工作項目「${item.title}」${reason}`, {
      stepId: step.id,
      runId: run.id,
      handoffId: h.id,
    })
    const again = this.sendBack(c, cfg, flow, node, item.id, h, reason)
    again.inputHandoffIds = [
      ...step.inputHandoffIds.filter((id) => id !== h.id),
      ...again.inputHandoffIds,
    ]
    return true
  }

  /* ───────── #95 工程師只能改自己的 worktree：平台在工作前後比對主線工作樹 ───────── */

  private recordPlatformCommit(companyId: string, commit: string): void {
    const set = this.platformCommits.get(companyId) ?? new Set<string>()
    set.add(commit)
    this.platformCommits.set(companyId, set)
  }

  private toolProfileOf(cfg: FlowCompanyConfig, dept: DepartmentConfig, agent: AgentConfig) {
    return cfg.departments.toolProfiles.find((p) => p.id === agentToolProfileId(dept, agent))
  }

  /** 這一步在主線工作樹可以寫的範圍（在自己的 worktree 做的是空的） */
  private mainWriteGlobs(
    cfg: FlowCompanyConfig,
    dept: DepartmentConfig,
    agent: AgentConfig,
    s: FlowStep,
    workdir: string | null,
  ): string[] {
    if (workdir) return []
    // #94：整體驗收在主線工作樹做，驗證的人只能寫 verification/（#101 基準也一樣）
    if (s.kind === 'acceptance' || s.kind === 'baseline') return [...ACCEPTANCE_WRITE_GLOBS]
    return [...(this.toolProfileOf(cfg, dept, agent)?.writePaths ?? [])]
  }

  /** 派工作前：這次工作可以跑任意指令（Bash 政策 any）就記下主線工作樹與沒人在用的其他 worktree */
  private async guardBegin(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    dept: DepartmentConfig,
    agent: AgentConfig,
    s: FlowStep,
    workdir: string | null,
  ): Promise<GuardSnapshot | null> {
    const git = this.o.git
    if (!git?.captureState) return null
    if (this.toolProfileOf(cfg, dept, agent)?.bash.policy !== 'any') return null
    let main: TreeState | null
    try {
      main = await git.captureState(c.companyId, null)
    } catch {
      main = null
    }
    if (!main) return null
    const idleWorktrees: Record<string, TreeState> = {}
    const busy = new Set<string>()
    const all = new Set<string>()
    for (const other of this.cases.values()) {
      if (other.companyId !== c.companyId) continue
      for (const w of other.workItems) {
        if (w.worktree?.status !== 'active') continue
        all.add(w.worktree.path)
        const running = other.steps.some(
          (x) => x.workItemId === w.id && x.status === 'dispatched' && x.kind === 'main',
        )
        if (running) busy.add(w.worktree.path)
      }
    }
    for (const path of all) {
      if (path === workdir || busy.has(path)) continue
      const st = await git.captureState(c.companyId, path).catch(() => null)
      if (st) idleWorktrees[path] = st
    }
    return {
      seq: ++this.guardSeq,
      main,
      ownWorkdir: workdir,
      ownMainGlobs: this.mainWriteGlobs(cfg, dept, agent, s, workdir),
      idleWorktrees,
    }
  }

  /** 工作派出去了：記下快照、誰在主線工作樹工作（別人的檢查要知道）、哪個 worktree 有人在用 */
  private guardStarted(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    dept: DepartmentConfig,
    agent: AgentConfig,
    s: FlowStep,
    runId: string,
    workdir: string | null,
    snap: GuardSnapshot | null,
  ): void {
    if (!this.o.git?.captureState) return
    if (snap) this.guardSnapshots.set(runId, snap)
    const seq = snap?.seq ?? ++this.guardSeq
    if (workdir) {
      this.worktreeUse.set(`${c.companyId}|${workdir}`, seq)
      return
    }
    const item = this.mergeTarget(c, dept, s)
    const globs = this.mainWriteGlobs(cfg, dept, agent, s, null)
    if (globs.length === 0 && !item?.worktree) return
    const list = this.mainWriters.get(c.companyId) ?? []
    list.push({
      runId,
      globs,
      start: seq,
      end: null,
      merge: item?.worktree ? { branch: item.worktree.branch, base: item.worktree.base } : null,
    })
    this.mainWriters.set(c.companyId, list)
  }

  /**
   * 一次工作結束：跟開始前比，主線工作樹（或沒人在用的別的 worktree）有沒有被它動到。
   * 有的話還原（只還原變動的路徑，不碰 .worktrees/），回傳退件原因；沒有回 null
   */
  private async guardFinish(
    c: FlowCase,
    cfg: FlowCompanyConfig | null,
    step: FlowStep,
    run: AgentRun,
  ): Promise<string | null> {
    const git = this.o.git
    const companyId = c.companyId
    const endSeq = ++this.guardSeq
    const writers = this.mainWriters.get(companyId) ?? []
    for (const w of writers) if (w.runId === run.id && w.end === null) w.end = endSeq
    const snap = this.guardSnapshots.get(run.id)
    this.guardSnapshots.delete(run.id)
    // 還有別的工作的快照比它早的紀錄才留著
    const oldest = Math.min(endSeq, ...[...this.guardSnapshots.values()].map((x) => x.seq))
    this.mainWriters.set(
      companyId,
      writers.filter((w) => w.end === null || w.end >= oldest),
    )
    if (!snap || !git?.captureState) return null
    let after: TreeState | null
    try {
      after = await git.captureState(companyId, null)
    } catch {
      after = null
    }
    if (!after) return null
    // 這段時間在主線工作樹工作的其他部門：它們能寫的範圍不算；審查合併的工作分支改到的檔案也不算
    // （用清掉舊紀錄之前的清單：這次工作自己的快照已經拿掉，剛才那次清理會把「在它期間結束的審查」也清掉，
    //   審查的合併就會被當成這次工作多出來的 commit、把 main 退回去）
    const others = writers.filter((w) => w.runId !== run.id && (w.end === null || w.end > snap.seq))
    const merges = others.flatMap((w) => (w.merge ? [w.merge] : []))
    const allowedPaths = new Set<string>()
    for (const m of merges) {
      if (!m.base || !git.changedFiles) continue
      for (const f of await git.changedFiles(companyId, m.base, m.branch).catch(() => [])) {
        allowedPaths.add(f)
      }
    }
    const moved = snap.main.head && after.head && snap.main.head !== after.head
    const commits =
      moved && git.mainCommitsSince
        ? await git.mainCommitsSince(companyId, snap.main.head!).catch(() => null)
        : []
    const platform = this.platformCommits.get(companyId) ?? new Set<string>()
    const legit = new Set<string>()
    for (const k of commits ?? []) {
      if (platform.has(k.commit)) {
        legit.add(k.commit)
        continue
      }
      // 審查的合併：合併進來的那一邊（或快轉進來的 commit 本身）在審查中的工作分支上
      const sides = k.parents.length >= 2 ? k.parents.slice(1) : [k.commit]
      for (const m of merges) {
        let ok = false
        for (const side of sides) {
          if (
            git.isAncestor &&
            (await git.isAncestor(companyId, side, m.branch).catch(() => false))
          ) {
            ok = true
          }
        }
        if (ok) legit.add(k.commit)
      }
    }
    const found = findViolations({
      before: snap.main,
      after,
      allowedGlobs: [
        ...snap.ownMainGlobs,
        ...others.flatMap((w) => w.globs),
        // 平台自己寫的交接文件
        `${WORKSPACE_DOC_DIR}/**`,
      ],
      allowedPaths,
      commits,
      legit: (k) => legit.has(k.commit),
    })
    const who = `「${this.deptName(cfg, step.departmentId)}${step.agentId ? `／${step.agentId}` : ''}」`
    const problems: string[] = []
    const fixes: string[] = []
    if (hasViolation(found)) {
      problems.push(describeFindings(found))
      if (found.gitFiles.length > 0 && snap.main.gitFiles && git.restoreGitFiles) {
        const back = await git.restoreGitFiles(companyId, snap.main.gitFiles).catch(() => [])
        fixes.push(`還原主線的 .git（${back.join('、') || '沒有成功'}）`)
      }
      if (found.resetTo && git.resetKeep) {
        const err = await git.resetKeep(companyId, null, found.resetTo).catch((e) => String(e))
        fixes.push(
          err
            ? `main 沒有退回（${err}），請手動檢查`
            : `main 退回 ${found.resetTo.slice(0, 7)}（拿掉多出來的 commit）`,
        )
      } else if (found.resetBlocked) {
        fixes.push('多出來的 commit 後面還有平台或審查的 commit，沒辦法自動退回，請手動檢查 main')
      }
      if (found.paths.length > 0 && git.restorePaths) {
        const r = await git
          .restorePaths(companyId, null, found.paths)
          .catch(() => ({ restored: [] as string[], failed: [...found.paths] }))
        fixes.push(
          `還原主線工作樹 ${r.restored.length} 個檔案${r.failed.length > 0 ? `（${r.failed.length} 個沒有成功：${r.failed.slice(0, 5).join('、')}）` : ''}`,
        )
      }
    }
    // 開始時沒人在用、這段時間也沒有別的工作進去的其他 worktree：有變就是被這次工作動到
    for (const [path, before] of Object.entries(snap.idleWorktrees)) {
      if ((this.worktreeUse.get(`${companyId}|${path}`) ?? 0) > snap.seq) continue
      const now = await git.captureState(companyId, path).catch(() => null)
      if (!now) continue
      const paths = changedDirtyPaths(before, now)
      const headMoved = before.head !== now.head
      if (paths.length === 0 && !headMoved) continue
      problems.push(
        `動了別的工作項目的 worktree ${path}（${headMoved ? '分支多了 commit' : ''}${headMoved && paths.length > 0 ? '、' : ''}${paths.length > 0 ? `改了 ${paths.slice(0, 5).join('、')}` : ''}）`,
      )
      if (headMoved && before.head && git.resetKeep) {
        await git.resetKeep(companyId, path, before.head).catch(() => undefined)
      }
      if (paths.length > 0 && git.restorePaths) {
        await git.restorePaths(companyId, path, paths).catch(() => undefined)
      }
      fixes.push(`還原 ${path}`)
    }
    if (problems.length === 0) return null
    const reason = `平台檢查：${who}這次工作${problems.join('；')}。只能改自己工作項目的 worktree（${snap.ownWorkdir ? git.pathOf(snap.ownWorkdir) : `主線工作樹的 ${snap.ownMainGlobs.join('、') || '（不能寫）'}`}）。平台已經${fixes.join('、')}`
    this.note(c, 'guard.violation', reason, { stepId: step.id, runId: run.id })
    this.touch(c)
    return reason
  }

  /** 動到主線工作樹的那次交付不算數：退回同一個人重做（算一次退件）；不在流程圖主線上的步驟改問使用者 */
  private rejectForGuard(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    reason: string,
  ): void {
    const flow = step.flowId ? findFlow(cfg.flows, step.flowId) : undefined
    const node = flow && step.nodeId ? findNode(flow, step.nodeId) : undefined
    // #94：整體驗收的人動到 verification/ 以外：這份報告不算，請同一個人重交
    if (flow && node?.type === 'department' && step.kind === 'acceptance') {
      return this.retryAcceptanceReport(c, cfg, step, run, flow, node, reason)
    }
    if (!flow || node?.type !== 'department' || step.kind !== 'main') {
      return this.onFailure(c, cfg, step, run, reason)
    }
    const h = this.addHandoff(c, {
      kind: 'reject',
      from: PLATFORM,
      to: this.stepParty(step),
      decision: 'reject',
      done: '平台檢查這次工作有沒有動到自己工作目錄以外的地方：有，這次交付不算',
      rejectReason: reason,
      workItemId: step.workItemId,
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    step.status = 'done'
    const again = this.sendBack(c, cfg, flow, node, step.workItemId, h, reason)
    // 重做的人也要看到原本收到的交接單（工作單、上一關的交付）
    again.inputHandoffIds = [
      ...step.inputHandoffIds.filter((id) => id !== h.id),
      ...again.inputHandoffIds,
    ]
  }

  /** 派工作前：這一步要用工作項目的 worktree 就先建好；回傳工作目錄（null = 主線工作樹），失敗回 false */
  private async prepareWorkdir(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    dept: DepartmentConfig,
    s: FlowStep,
  ): Promise<string | null | false> {
    const git = this.o.git
    if (!git || !this.usesWorktree(dept, s)) return null
    const item = c.workItems.find((w) => w.id === s.workItemId)
    if (!item) return null
    if (item.worktree?.status === 'active') return item.worktree.path
    const r = await git.ensureWorktree(c.companyId, item.id)
    if (!r.ok) {
      this.onFailure(
        c,
        cfg,
        s,
        null,
        `建立工作項目「${item.title}」的 git worktree 失敗：${r.error}`,
      )
      this.touch(c)
      return false
    }
    item.worktree = r.worktree
    item.updatedAt = this.iso()
    this.note(
      c,
      'worktree.created',
      `平台替工作項目「${item.title}」建立 git worktree：${git.pathOf(r.worktree.path)}（分支 ${r.worktree.branch}，從 main 開）`,
      { stepId: s.id },
    )
    this.touch(c)
    return r.worktree.path
  }

  /** 提示裡的「工作目錄」段落：用 worktree 的部門、負責合併的部門各自的說明 */
  private worktreeSection(
    c: FlowCase,
    dept: DepartmentConfig,
    s: FlowStep,
    workdir: string | null,
  ): string[] {
    const git = this.o.git
    if (!git) return []
    const item = s.workItemId ? c.workItems.find((w) => w.id === s.workItemId) : undefined
    if (workdir && item?.worktree) {
      return [
        [
          '## 工作目錄（這個工作項目自己的 git worktree）',
          `- 你的工作目錄是 \`${git.pathOf(workdir)}\`，分支 \`${item.worktree.branch}\`（平台從 main 開好的）。所有改動都在這裡做、commit 到這個分支。`,
          '- **不要切換分支**（不要 `git switch`／`git checkout`、不要 `git init`、不要開別的分支），也**不要動主線工作樹（/workspace）或其他工作項目的 worktree**：別的 agent 可能同時在用。',
          '- **指令（Bash）只能在這個目錄裡跑**：不能 `cd`／`pushd` 到這個目錄以外、不能 `git -C <別的路徑>`、不能用 `--git-dir`／`--work-tree`／`GIT_DIR`、不能碰 `.git`，導向與寫檔指令（`>`、rm、mv、cp、tee、sed -i…）的目標也只能在這個目錄裡（暫存可以用 /tmp）。要讀主線的文件用 Read 或寫完整路徑。',
          '- **平台會檢查**：這次工作結束後平台會比對主線工作樹與其他工作項目的 worktree，被動到的會還原，而且這次交付不算、退回重做（算一次退件）。',
          '- 寫在 `docs/`、`verification/` 的檔案，平台會在你交出後自動 commit 到這個分支（審查合併時一起進 main）。',
        ].join('\n'),
      ]
    }
    if (!workdir && item?.worktree && dept.permissions.canMerge && s.kind === 'main') {
      const b = item.worktree.branch
      return [
        [
          '## 要合併的工作分支',
          `- 工作項目 ${item.id} 的分支是 \`${b}\`；開發與驗證在 \`${git.pathOf(item.worktree.path)}\` 做（那裡的檔案可以讀）。看改動：\`git diff main...${b}\`、\`git log main..${b}\`。`,
          `- 你的工作目錄 \`${git.pathOf(null)}\` 是主線工作樹，**一直停在 main**，不用也不要切分支。沒有「一定要改」：直接 \`git merge --no-ff ${b} -m "合併：${item.title.replace(/"/g, '')}"\`，再 \`git rev-parse HEAD\`，寫在 details.merge（merged=true、commit）。`,
          `- **平台會檢查**：decision=pass 時 ${b} 一定要已經在 main 上（git merge-base --is-ancestor），沒合併會被退回重做。平台派給你之前已經把 main 併進這個分支，照理不會有衝突；真的出現衝突就**不要自己解、也不要再試**，照常交出審查意見、details.merge.merged 寫 false、notes 寫合併有衝突，平台會把 main 還原、交給做這個工作項目的工程師處理。`,
        ].join('\n'),
      ]
    }
    return []
  }

  private handleDeliverable(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): void {
    const flow = step.flowId ? findFlow(cfg.flows, step.flowId) : undefined
    const node = flow && step.nodeId ? findNode(flow, step.nodeId) : undefined
    const from = this.stepParty(step)
    const name = this.deptName(cfg, step.departmentId)
    if (d.needsUi === true && !c.needsUi) {
      c.needsUi = true
      this.note(c, 'case.needs-ui', `「${name}」判斷這個案件要有畫面，設計部門會參與`)
    }
    // #88：架構文件的 needsUi 是最後的判斷（排程照這個排設計工作項目、挑畫面驗證員）
    if (d.formatId === 'architecture-doc' && d.decision === 'pass') {
      const a = parseDetails('architecture-doc', d.details)
      if (a && a.needsUi !== c.needsUi) {
        c.needsUi = a.needsUi
        this.note(
          c,
          'case.needs-ui',
          a.needsUi
            ? `「${name}」的架構文件判斷這個案件要有畫面：設計師與畫面驗證員會參與`
            : `「${name}」的架構文件判斷這個案件不需要畫面：設計與畫面驗證的工作項目會略過`,
        )
      }
    }
    if (d.decision === 'question') return this.onQuestion(c, cfg, step, run, d)

    // 查詢單、討論、技能需求單：先發出去，等對方交回再用新對話重派這一步；通知不等
    if (d.requests.length > 0 && d.decision === 'pass') {
      const waits: FlowStep[] = []
      for (const req of d.requests) {
        const r = resolveRequest(cfg.departments, flow, step.nodeId, req)
        if ('error' in r) {
          this.note(c, 'request.invalid', `「${name}」的請求不合流程圖，略過：${r.error}`, {
            stepId: step.id,
          })
          continue
        }
        const h = this.addHandoff(c, {
          kind: req.kind === 'notify' ? 'notify' : 'request',
          from,
          to: this.deptParty(r.departmentId, r.agentId, r.nodeId),
          ...this.fromDeliverable(d),
          decision: 'pass',
          requests: [req],
          workItemId: step.workItemId,
          runId: run.id,
          attachments: [this.runAttachment(run)],
        })
        if (req.kind === 'notify') {
          this.note(
            c,
            'handoff.notify',
            `「${name}」通知「${this.deptName(cfg, r.departmentId)}」：${req.ask}`,
            {
              handoffId: h.id,
            },
          )
          continue
        }
        waits.push(
          this.createStep(c, {
            kind: 'request',
            flowId: r.nodeId ? (step.flowId ?? null) : null,
            nodeId: r.nodeId,
            departmentId: r.departmentId,
            agentId: r.agentId,
            workItemId: step.workItemId,
            parentStepId: step.id,
            requestKind: req.kind,
            inputHandoffIds: [h.id],
          }),
        )
      }
      if (waits.length > 0) {
        step.status = 'waiting_handoff'
        step.waitingForStepIds = waits.map((s) => s.id)
        this.note(
          c,
          'step.waiting-handoff',
          `「${name}」發出 ${waits.length} 張單子，等 ${waits.map((s) => `「${this.deptName(cfg, s.departmentId)}」`).join('、')}交回`,
          { stepId: step.id },
        )
        return
      }
    }

    // 共用技能庫（#69）：技能部門交出技能 → 審查 → 驗證 →（外來）使用者點頭 → 放進技能庫
    if (this.o.skills) {
      if (step.kind === 'skill-review' || step.kind === 'skill-verify')
        return this.onSkillCheck(c, cfg, step, run, d)
      const isSkillRequest = step.kind === 'request' && step.requestKind === 'skill'
      if (
        d.formatId === 'skill' &&
        d.decision === 'pass' &&
        (step.kind === 'skill-revise' || isSkillRequest)
      )
        return this.onSkillDraft(c, cfg, step, run, d)
      if (step.kind === 'skill-revise') {
        step.status = 'done'
        const req = c.steps.find((s) => s.id === step.parentStepId)
        if (req)
          this.finishSkillRequest(c, cfg, req, {
            published: false,
            reason: `技能部門沒有交出修改後的技能：${d.rejectReason ?? d.done}`,
          })
        return
      }
    }
    if (step.kind === 'acceptance') return this.onAcceptanceReport(c, cfg, step, run, d)
    if (step.kind === 'baseline') return this.onBaselineReport(c, cfg, step, run, d)
    if (step.kind === 'request') return this.onReply(c, cfg, step, run, d)
    if (step.kind === 'change-draft') return this.onChangeDraft(c, cfg, step, run, d)
    if (step.kind === 'change-impact') return this.onChangeImpact(c, cfg, step, run, d)
    if (step.kind === 'mismatch-triage') return this.onMismatchTriage(c, cfg, step, run, d)
    if (step.kind === 'copy' || step.kind === 'doc-fix') {
      const h = this.addHandoff(c, {
        kind: 'docs',
        from,
        to: PLATFORM,
        ...this.fromDeliverable(d),
        runId: run.id,
        attachments: [this.runAttachment(run)],
      })
      step.status = 'done'
      this.note(c, 'docs.updated', `「${name}」更新了文件`, { handoffId: h.id, stepId: step.id })
      if (step.kind === 'doc-fix') {
        const m = c.mismatches.find((x) => x.id === step.mismatchId)
        if (m) this.resolveMismatch(c, m, `「${name}」已修正文件`, h.id)
        return
      }
      // 文件部門檢查文件跟實際有沒有對不上；對不上就回報案件負責部門（專案經理）
      for (const m of d.mismatches) this.reportMismatch(c, cfg, step, run, m, h)
      // #96：最終交接文件 → 沒有對不上（或處理完）才交給完成報告
      if (this.isFinalDocs(step)) this.afterFinalDocs(c, cfg, step, h.id)
      return
    }
    if (step.kind === 'main' && step.workItemId) {
      // #92：優化工程師的報告沒附優化前後數據 → 平台退回（算一次退件）；有的話記在工作項目上
      if (this.checkOptimizerReport(c, cfg, step, run, d, flow, node)) return
      // 專案骨架的交付沒附專案的指令 → 平台退回（算一次退件）
      if (this.checkScaffoldReport(c, cfg, step, run, d, flow, node)) return
      // #92：驗證、審查提出的優化需求 → 開工作項目給優化工程師（同樣的目標只開一次）
      this.onOptimizationRequests(c, cfg, step, run, d)
    }
    if (d.decision === 'reject') return this.onReject(c, cfg, step, run, d, flow, node)
    this.onPass(c, cfg, step, run, d, flow, node)
    // 負責需求文件的部門交出需求文件：留一個版本
    const dept = findDepartment(cfg.departments, step.departmentId)
    if (step.kind === 'main' && dept?.permissions.maintainsRequirements) {
      const out = c.handoffs.find(
        (h) => h.runId === run.id && h.kind === 'handoff' && h.from.departmentId === dept.id,
      )
      if (out) {
        this.recordVersion(c, cfg, {
          status: 'current',
          step,
          handoff: out,
          reason: this.versionReason(c, step),
          changeRequestId: null,
        })
      }
    }
  }

  /* ───────── 共用技能庫（#69）：草稿 → 審查 → 驗證 →（外來）使用者點頭 → 放進技能庫 ───────── */

  /** 技能部門交出技能（技能需求單的回覆，或修改後重送）：存成草稿、送審查部門 */
  private onSkillDraft(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): void {
    const lib = this.o.skills!
    const req = step.kind === 'request' ? step : c.steps.find((s) => s.id === step.parentStepId)
    if (!req) return this.onFailure(c, cfg, step, run, '找不到這個技能修改對應的技能需求單')
    const details = parseDetails('skill', d.details)
    if (!details)
      return this.onFailure(c, cfg, step, run, '技能部門交出的技能內容（details）格式不對')
    const name = this.deptName(cfg, step.departmentId)
    // 技能庫已經有（已放進技能庫的同一個技能）：直接交給提出的部門用，不用再審
    const existing = lib.get(details.skillId)
    if (
      step.kind === 'request' &&
      existing?.publishedVersion &&
      (details.inLibrary || existing.publishedVersion === details.version)
    ) {
      req.skillId = existing.id
      req.skillVersion = existing.publishedVersion
      this.note(
        c,
        'skill.reused',
        `「${name}」在共用技能庫找到技能「${existing.name}」v${existing.publishedVersion}，直接交給提出的部門`,
        {
          stepId: step.id,
          runId: run.id,
        },
      )
      return this.finishSkillRequest(c, cfg, req, { published: true, reason: null, reused: true })
    }
    let created
    try {
      created = lib.createDraft({
        details: d.details,
        createdBy: {
          companyId: c.companyId,
          caseId: c.id,
          departmentId: step.departmentId,
          agentId: step.agentId,
          runId: run.id,
          handoffId: null,
          requestedBy: c.steps.find((s) => s.id === req.parentStepId)?.departmentId ?? null,
        },
      })
    } catch (err) {
      if (err instanceof SkillLibraryError)
        return this.onFailure(c, cfg, step, run, `技能存不進技能庫：${err.message}`)
      throw err
    }
    const { skill, version } = created
    const reviewer = cfg.departments.departments.find((x) => x.permissions.reviewsSkills)
    const h = this.addHandoff(c, {
      kind: 'handoff',
      from: this.stepParty(step),
      to: reviewer ? this.deptParty(reviewer.id, null) : PLATFORM,
      ...this.fromDeliverable(d),
      details: version.details,
      workItemId: req.workItemId,
      runId: run.id,
      attachments: [
        this.runAttachment(run),
        {
          kind: 'file',
          ref: `skills/library/${skill.id}/versions/${version.version}/SKILL.md`,
          label: '技能草稿（共用技能庫）',
        },
      ],
    })
    version.createdBy.handoffId = h.id
    this.copyToDocs(c, cfg, h)
    if (step.kind === 'skill-revise') step.status = 'done'
    req.status = 'waiting_handoff'
    req.skillId = skill.id
    req.skillVersion = version.version
    this.note(
      c,
      'skill.drafted',
      `「${name}」交出${skill.origin === 'external' ? '外來' : '自己寫的'}技能「${skill.name}」v${version.version}（草稿），送${reviewer ? `「${reviewer.name}」審查` : '審查'}`,
      { handoffId: h.id, stepId: step.id, runId: run.id },
    )
    if (!reviewer) {
      lib.advance(skill.id, version.version, 'rejected', {
        rejectedReason: '公司設定裡沒有審查技能的部門（permissions.reviewsSkills）',
      })
      return this.finishSkillRequest(c, cfg, req, {
        published: false,
        reason: '公司設定裡沒有審查技能的部門（permissions.reviewsSkills），技能不能放進技能庫',
      })
    }
    lib.advance(skill.id, version.version, 'reviewing')
    const rs = this.createStep(c, {
      kind: 'skill-review',
      flowId: null,
      departmentId: reviewer.id,
      agentId: null,
      workItemId: req.workItemId,
      parentStepId: req.id,
      skillId: skill.id,
      skillVersion: version.version,
      inputHandoffIds: [h.id],
    })
    req.waitingForStepIds = [rs.id]
  }

  /** 審查部門／驗證部門看完技能 */
  private onSkillCheck(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): void {
    const lib = this.o.skills!
    step.status = 'done'
    const req = c.steps.find((s) => s.id === step.parentStepId)
    const skillId = step.skillId
    const version = step.skillVersion
    if (!req || !skillId || !version) return
    const skill = lib.get(skillId)
    if (!skill) return
    const review = step.kind === 'skill-review'
    const stageName = review ? '審查' : '驗證'
    const name = this.deptName(cfg, step.departmentId)
    const reject = d.decision === 'reject'
    const approval = {
      stage: review ? ('review' as const) : ('verification' as const),
      decision: reject ? ('reject' as const) : ('pass' as const),
      by: {
        kind: 'department' as const,
        companyId: c.companyId,
        departmentId: step.departmentId,
        agentId: step.agentId,
      },
      at: this.iso(),
      comment: (reject ? (d.rejectReason ?? d.done) : d.done).slice(0, 4000),
      caseId: c.id,
      handoffId: null as string | null,
      runId: run.id,
    }
    const skillsDept = req.departmentId
    if (reject) {
      const h = this.addHandoff(c, {
        kind: 'reject',
        from: this.stepParty(step),
        to: this.deptParty(skillsDept, req.agentId),
        ...this.fromDeliverable(d),
        decision: 'reject',
        workItemId: req.workItemId,
        runId: run.id,
        attachments: [this.runAttachment(run)],
      })
      approval.handoffId = h.id
      this.copyToDocs(c, cfg, h)
      const reason = d.rejectReason ?? `${stageName}沒過`
      lib.advance(skillId, version, 'rejected', {
        approval,
        rejectedReason: `${stageName}不過：${reason}`,
      })
      const key = `skill:${skillId}`
      const n = (c.rejectCounts[key] ?? 0) + 1
      c.rejectCounts[key] = n
      this.note(
        c,
        'skill.rejected',
        `「${name}」${stageName}技能「${skill.name}」v${version} 不過：${reason}（第 ${n} 次）`,
        {
          handoffId: h.id,
          stepId: step.id,
          runId: run.id,
        },
      )
      if (n >= this.o.settings.maxRejects) {
        c.rejectCounts[key] = 0
        return this.finishSkillRequest(c, cfg, req, {
          published: false,
          reason: `技能「${skill.name}」${n} 次沒通過審查或驗證，先不放進技能庫（最後一次：${reason}）`,
        })
      }
      // 退回技能部門修改（用新的對話），改好再從審查開始
      const revise = this.createStep(c, {
        kind: 'skill-revise',
        flowId: null,
        departmentId: skillsDept,
        agentId: req.agentId,
        workItemId: req.workItemId,
        parentStepId: req.id,
        skillId,
        skillVersion: version,
        inputHandoffIds: [...req.inputHandoffIds, ...step.inputHandoffIds, h.id],
      })
      req.waitingForStepIds = [revise.id]
      return
    }
    if (review) {
      const verifier = cfg.departments.departments.find((x) => x.permissions.verifiesSkills)
      const h = this.addHandoff(c, {
        kind: 'handoff',
        from: this.stepParty(step),
        to: verifier ? this.deptParty(verifier.id, null) : PLATFORM,
        ...this.fromDeliverable(d),
        decision: 'pass',
        workItemId: req.workItemId,
        runId: run.id,
        attachments: [this.runAttachment(run)],
      })
      approval.handoffId = h.id
      this.copyToDocs(c, cfg, h)
      if (!verifier) {
        lib.advance(skillId, version, 'rejected', {
          approval,
          rejectedReason: '公司設定裡沒有驗證技能的部門（permissions.verifiesSkills）',
        })
        return this.finishSkillRequest(c, cfg, req, {
          published: false,
          reason: '公司設定裡沒有驗證技能的部門（permissions.verifiesSkills），技能不能放進技能庫',
        })
      }
      lib.advance(skillId, version, 'verifying', { approval })
      this.note(
        c,
        'skill.reviewed',
        `「${name}」審查技能「${skill.name}」v${version} 通過，送「${verifier.name}」實際用一次`,
        {
          handoffId: h.id,
          stepId: step.id,
          runId: run.id,
        },
      )
      const draft = step.inputHandoffIds[0]
      const vs = this.createStep(c, {
        kind: 'skill-verify',
        flowId: null,
        departmentId: verifier.id,
        agentId: null,
        workItemId: req.workItemId,
        parentStepId: req.id,
        skillId,
        skillVersion: version,
        inputHandoffIds: [...(draft ? [draft] : []), h.id],
      })
      req.waitingForStepIds = [vs.id]
      return
    }
    // 驗證通過：自己寫的直接放進技能庫；外來的要使用者點頭
    const h = this.addHandoff(c, {
      kind: 'handoff',
      from: this.stepParty(step),
      to: skill.origin === 'external' ? USER : this.deptParty(skillsDept, req.agentId),
      ...this.fromDeliverable(d),
      decision: 'pass',
      workItemId: req.workItemId,
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    approval.handoffId = h.id
    this.copyToDocs(c, cfg, h)
    if (skill.origin === 'internal') {
      lib.advance(skillId, version, 'published', { approval })
      this.note(
        c,
        'skill.published',
        `技能「${skill.name}」v${version} 通過審查與驗證，放進共用技能庫`,
        {
          handoffId: h.id,
          stepId: step.id,
          runId: run.id,
        },
      )
      return this.finishSkillRequest(c, cfg, req, { published: true, reason: null })
    }
    const v = lib.advance(skillId, version, 'awaiting_approval', { approval })
    const sd = parseDetails('skill', v.details)
    const reviews = v.approvals
      .map(
        (a) =>
          `- ${a.stage === 'review' ? '審查' : a.stage === 'verification' ? '驗證' : '使用者'}：${a.decision === 'pass' ? '通過' : '不過'}${a.comment ? `（${a.comment.slice(0, 200)}）` : ''}`,
      )
      .join('\n')
    const detail = [
      `外來技能「${skill.name}」（${skill.id}）v${version}，已通過審查與驗證，等你點頭才放進共用技能庫`,
      `來源：${skill.sourceUrl ?? '（沒寫）'}`,
      `授權：${skill.license ?? '授權不明（請先確認可以用）'}`,
      `什麼時候用：${skill.whenToUse}`,
      sd ? `步驟：\n${sd.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}` : null,
      sd && sd.cautions.length > 0 ? `注意事項：${sd.cautions.join('；')}` : null,
      `審查與驗證：\n${reviews}`,
      `同意後所有公司的 agent 都能讀（容器裡唯讀的 ${lib.mountTarget}/${skill.id}/SKILL.md）；不同意就不放進技能庫`,
    ]
      .filter((x): x is string => x !== null)
      .join('\n')
      .slice(0, 8000)
    const gate: CaseGate = {
      id: this.nextId(c, 'g'),
      caseId: c.id,
      companyId: c.companyId,
      kind: 'skill',
      flowId: null,
      nodeId: null,
      handoffId: h.id,
      options: [],
      status: 'open',
      chosenOptionId: null,
      comment: null,
      auto: false,
      changeRequestId: null,
      skillId,
      skillVersion: version,
      detail,
      createdAt: this.iso(),
      resolvedAt: null,
      lastReminderAt: null,
      reminderCount: 0,
    }
    c.gates.push(gate)
    lib.setGate(skillId, version, gate.id)
    req.waitingForStepIds = []
    this.o.bus.publish({ type: 'gate.opened', gate: { ...gate } })
    this.note(
      c,
      'skill.awaiting-approval',
      `外來技能「${skill.name}」v${version} 通過審查與驗證，等你點頭才放進共用技能庫`,
      { gateId: gate.id, handoffId: h.id, stepId: step.id, runId: run.id },
    )
  }

  /** 技能需求單做完（放進技能庫、技能庫已有、或沒做成）：交回提出的部門，它用新的對話繼續 */
  private finishSkillRequest(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    req: FlowStep,
    outcome: { published: boolean; reason: string | null; reused?: boolean },
  ): void {
    const lib = this.o.skills!
    const parent = c.steps.find((s) => s.id === req.parentStepId)
    const skill = req.skillId ? lib.get(req.skillId) : undefined
    const ver =
      skill && req.skillVersion
        ? skill.versions.find((v) => v.version === req.skillVersion)
        : undefined
    const path = skill ? `${lib.mountTarget}/${skill.id}/SKILL.md` : null
    const details = ver
      ? {
          ...ver.details,
          review: ver.approvals.some((a) => a.stage === 'review' && a.decision === 'pass')
            ? 'passed'
            : outcome.published
              ? 'passed'
              : 'failed',
          verification: ver.approvals.some(
            (a) => a.stage === 'verification' && a.decision === 'pass',
          )
            ? 'passed'
            : outcome.published
              ? 'passed'
              : 'failed',
          userApproval:
            skill?.origin === 'external'
              ? ver.approvals.some((a) => a.stage === 'user' && a.decision === 'pass') ||
                outcome.reused
                ? 'approved'
                : 'rejected'
              : 'not-needed',
          inLibrary: outcome.published,
        }
      : null
    const h = this.addHandoff(c, {
      kind: 'reply',
      from: this.stepParty(req),
      to: parent ? this.stepParty(parent) : PLATFORM,
      decision: 'pass',
      formatId: 'skill',
      done: outcome.published
        ? `技能「${skill?.name ?? req.skillId}」v${req.skillVersion} ${outcome.reused ? '已經在' : '已放進'}共用技能庫，可以用了：容器裡唯讀的 ${path}`
        : `技能沒有放進技能庫：${outcome.reason ?? '沒通過'}`,
      missing: outcome.published ? '沒有' : '沒有可用的技能（需要的話可以再發一張技能需求單）',
      notes: outcome.published
        ? '技能是做事方法，照 SKILL.md 的步驟做；發現技能有錯或不夠，發技能需求單（kind=skill）回報技能部門'
        : '',
      details,
      workItemId: req.workItemId,
      attachments:
        path && outcome.published ? [{ kind: 'file', ref: path, label: '技能（唯讀）' }] : [],
    })
    req.status = 'done'
    req.waitingForStepIds = []
    req.updatedAt = this.iso()
    this.copyToDocs(c, cfg, h)
    this.note(
      c,
      outcome.published ? 'skill.delivered' : 'skill.failed',
      `「${this.deptName(cfg, req.departmentId)}」把技能需求單的結果交回「${parent ? this.deptName(cfg, parent.departmentId) : '?'}」：${h.done}`,
      { handoffId: h.id, stepId: req.id },
    )
    if (!parent) return
    parent.inputHandoffIds.push(h.id)
    parent.waitingForStepIds = parent.waitingForStepIds.filter((x) => x !== req.id)
    parent.updatedAt = this.iso()
    if (parent.waitingForStepIds.length === 0 && parent.status === 'waiting_handoff') {
      parent.status = 'pending'
      this.note(
        c,
        'step.resumed',
        `「${this.deptName(cfg, parent.departmentId)}」收到交回，用新的對話繼續`,
        {
          stepId: parent.id,
        },
      )
    }
  }

  /** 使用者對外來技能點頭（POST /api/skills/:skillId/approve） */
  approveSkill(skillId: string, body: unknown): Promise<FlowCase> {
    return this.decideSkill(skillId, body, true)
  }

  /** 使用者不同意外來技能（POST /api/skills/:skillId/reject） */
  rejectSkill(skillId: string, body: unknown): Promise<FlowCase> {
    return this.decideSkill(skillId, body, false)
  }

  private decideSkill(skillId: string, body: unknown, approve: boolean): Promise<FlowCase> {
    const req = parseBody(
      skillDecisionRequestSchema,
      body,
      approve ? '同意外來技能' : '不同意外來技能',
    )
    return this.serial(async () => {
      const lib = this.o.skills
      if (!lib) throw new ServiceError(404, 'NOT_FOUND', '平台沒有開共用技能庫')
      const skill = lib.get(skillId)
      if (!skill) throw new ServiceError(404, 'SKILL_NOT_FOUND', `找不到技能「${skillId}」`)
      let found: { c: FlowCase; g: CaseGate } | undefined
      for (const c of this.cases.values()) {
        const g = c.gates.find(
          (x) =>
            x.kind === 'skill' &&
            x.status === 'open' &&
            x.skillId === skillId &&
            (!req.version || x.skillVersion === req.version),
        )
        if (g) found = { c, g }
      }
      if (!found)
        throw new ServiceError(409, 'NO_OPEN_GATE', `技能「${skill.name}」現在沒有等你點頭的版本`)
      const { c, g } = found
      const cfg = await this.cfgOrThrow(c.companyId)
      const version = g.skillVersion!
      const time = this.iso()
      g.status = approve ? 'approved' : 'returned'
      g.comment = req.comment ?? null
      g.resolvedAt = time
      const reqStep = c.steps.find(
        (s) =>
          s.kind === 'request' &&
          s.skillId === skillId &&
          s.skillVersion === version &&
          s.status === 'waiting_handoff',
      )
      const h = this.addHandoff(c, {
        kind: 'gate',
        from: USER,
        to: reqStep ? this.stepParty(reqStep) : PLATFORM,
        decision: approve ? 'pass' : 'reject',
        done: approve
          ? `使用者同意外來技能「${skill.name}」v${version} 放進共用技能庫`
          : `使用者不同意外來技能「${skill.name}」v${version}，不放進技能庫`,
        answer: approve ? (req.comment ?? null) : null,
        rejectReason: approve ? null : (req.comment ?? '使用者不同意'),
        workItemId: reqStep?.workItemId ?? null,
      })
      const approval = {
        stage: 'user' as const,
        decision: approve ? ('pass' as const) : ('reject' as const),
        by: { kind: 'user' as const, companyId: null, departmentId: null, agentId: null },
        at: time,
        comment: req.comment ?? '',
        caseId: c.id,
        handoffId: h.id,
        runId: null,
      }
      try {
        lib.advance(skillId, version, approve ? 'published' : 'rejected', {
          approval,
          ...(approve
            ? {}
            : { rejectedReason: `使用者不同意${req.comment ? `：${req.comment}` : ''}` }),
        })
      } catch (err) {
        if (err instanceof SkillLibraryError) throw new ServiceError(409, err.code, err.message)
        throw err
      }
      this.o.bus.publish({ type: 'gate.resolved', gate: { ...g } })
      this.note(
        c,
        approve ? 'skill.approved' : 'skill.declined',
        approve
          ? `你同意外來技能「${skill.name}」v${version}，已放進共用技能庫（所有公司唯讀可用）`
          : `你不同意外來技能「${skill.name}」v${version}${req.comment ? `：${req.comment}` : ''}`,
        { gateId: g.id, handoffId: h.id },
      )
      if (reqStep) {
        this.finishSkillRequest(c, cfg, reqStep, {
          published: approve,
          reason: approve ? null : `使用者不同意${req.comment ? `：${req.comment}` : ''}`,
        })
      }
      return c
    })
  }

  /** 案件取消：還在審查／驗證／等點頭的技能版本標成沒通過 */
  private abandonSkills(c: FlowCase, reason: string): void {
    const lib = this.o.skills
    if (!lib) return
    const done = new Set<string>()
    for (const s of c.steps) {
      if (!s.skillId || !s.skillVersion) continue
      const k = `${s.skillId}@${s.skillVersion}`
      if (done.has(k)) continue
      done.add(k)
      const v = lib.get(s.skillId)?.versions.find((x) => x.version === s.skillVersion)
      if (!v || v.createdBy.caseId !== c.id) continue
      if (['draft', 'reviewing', 'verifying', 'awaiting_approval'].includes(v.status)) {
        lib.advance(s.skillId, s.skillVersion, 'rejected', { rejectedReason: reason })
      }
    }
  }

  /** 交付處理完之後：研究報告收進共用索引、文件部門的文件存檔（#69） */
  private afterDeliverable(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): void {
    if (d.decision !== 'pass') return
    if (d.formatId === 'research-report' && this.o.research) {
      const r = parseDetails('research-report', d.details)
      const h = c.handoffs.find(
        (x) => x.runId === run.id && x.kind !== 'copy' && x.formatId === 'research-report',
      )
      if (r && h) {
        const ask = c.handoffs.find((x) => x.id === step.inputHandoffIds[0])?.requests[0]?.ask
        this.o.research.add({
          companyId: c.companyId,
          companyName: cfg.company.name,
          caseId: c.id,
          caseTitle: c.title,
          handoffId: h.id,
          runId: run.id,
          departmentId: step.departmentId,
          agentId: step.agentId,
          title: (ask ?? r.questions.map((q) => q.question).join('；')).slice(0, 4000),
          details: r,
        })
        if (r.reusedReports.length > 0) {
          this.o.research.recordReuse(r.reusedReports, {
            companyId: c.companyId,
            caseId: c.id,
            handoffId: h.id,
          })
          this.note(
            c,
            'research.reused',
            `「${this.deptName(cfg, step.departmentId)}」引用了其他公司的研究報告：${r.reusedReports.map((x) => `${x.ref}${x.rechecked ? '（已重新查證）' : ''}`).join('、')}`,
            { handoffId: h.id, stepId: step.id, runId: run.id },
          )
        }
      }
    }
    if (
      d.formatId === 'handover-doc' &&
      this.o.documents &&
      (step.kind === 'copy' || step.kind === 'doc-fix')
    ) {
      const doc = parseDetails('handover-doc', d.details)
      const h = c.handoffs.find((x) => x.runId === run.id && x.kind === 'docs')
      if (doc && h) {
        try {
          const rec = this.o.documents.record({
            companyId: c.companyId,
            caseId: c.id,
            caseTitle: c.title,
            handoffId: h.id,
            runId: run.id,
            departmentId: step.departmentId,
            departmentName: this.deptName(cfg, step.departmentId),
            agentId: step.agentId,
            details: doc,
            sourceHandoffIds: step.inputHandoffIds,
          })
          this.o.bus.publish({
            type: 'documents.updated',
            companyId: c.companyId,
            caseId: c.id,
            version: rec.version,
            at: rec.createdAt,
          })
        } catch (err) {
          this.log('warn', `存文件失敗：${String(err)}`)
        }
      }
    }
  }

  /* ───────── 需求變更：需求部門的草稿、專案經理的影響評估、套用 ───────── */

  private onChangeDraft(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): void {
    step.status = 'done'
    const cr = c.changeRequests.find((x) => x.id === step.changeRequestId)
    if (!cr || cr.status !== 'drafting') return
    const owner = this.ownerRef(cfg)
    const h = this.addHandoff(c, {
      kind: 'handoff',
      from: this.stepParty(step),
      to: this.deptParty(owner.departmentId, owner.agentId),
      ...this.fromDeliverable(d),
      decision: 'pass',
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    this.copyToDocs(c, cfg, h)
    const v = this.recordVersion(c, cfg, {
      status: 'proposed',
      step,
      handoff: h,
      reason: `需求變更：${cr.reason ? `${cr.reason}（${cr.change}）` : cr.change}`,
      changeRequestId: cr.id,
    })
    cr.proposedVersion = v.version
    cr.status = 'assessing'
    this.note(
      c,
      'change.drafted',
      `「${this.deptName(cfg, step.departmentId)}」更新需求文件草稿 v${v.version}，交給「${this.deptName(cfg, owner.departmentId)}」評估影響`,
      { handoffId: h.id, stepId: step.id },
    )
    const ask = c.handoffs.find(
      (x) => x.kind === 'change-request' && step.inputHandoffIds.includes(x.id),
    )
    this.createStep(c, {
      kind: 'change-impact',
      flowId: null,
      departmentId: owner.departmentId,
      agentId: owner.agentId,
      changeRequestId: cr.id,
      inputHandoffIds: [...(ask ? [ask.id] : []), h.id],
    })
  }

  private onChangeImpact(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): void {
    step.status = 'done'
    const cr = c.changeRequests.find((x) => x.id === step.changeRequestId)
    if (!cr || cr.status !== 'assessing') return
    const live = c.workItems.filter((w) => w.status !== 'cancelled')
    const impact: ImpactAssessment = d.impact
      ? {
          ...d.impact,
          // 只留案件裡真的有的工作項目
          affectedWorkItemIds: d.impact.affectedWorkItemIds.filter((id) =>
            live.some((w) => w.id === id),
          ),
        }
      : {
          summary: '專案經理沒有交出影響評估，先當成所有工作項目都受影響',
          affectedWorkItemIds: live.map((w) => w.id),
          redo: live.map((w) => w.title),
          extraHours: 0,
          extraCost: 0,
          currency: 'TWD',
        }
    cr.impact = impact
    const h = this.addHandoff(c, {
      kind: 'impact',
      from: this.stepParty(step),
      to: USER,
      ...this.fromDeliverable(d),
      decision: 'pass',
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    cr.impactHandoffId = h.id
    cr.status = 'waiting_user'
    this.copyToDocs(c, cfg, h)
    const items = impact.affectedWorkItemIds
      .map((id) => c.workItems.find((w) => w.id === id)?.title ?? id)
      .join('、')
    const detail = [
      `要改：${cr.change}`,
      cr.reason ? `為什麼：${cr.reason}` : null,
      cr.proposedVersion ? `需求文件草稿：v${cr.proposedVersion}` : null,
      `影響：${impact.summary}`,
      impact.redo.length > 0 ? `要重做：${impact.redo.join('；')}` : null,
      items ? `要重做的工作項目：${items}` : null,
      `估計多花：${impact.extraHours} 小時、${impact.extraCost} ${impact.currency}`,
    ]
      .filter((x): x is string => x !== null)
      .join('\n')
    const gate: CaseGate = {
      id: this.nextId(c, 'g'),
      caseId: c.id,
      companyId: c.companyId,
      kind: 'change',
      flowId: c.flowId,
      nodeId: null,
      handoffId: h.id,
      options: [],
      status: 'open',
      chosenOptionId: null,
      comment: null,
      auto: false,
      changeRequestId: cr.id,
      skillId: null,
      skillVersion: null,
      detail,
      createdAt: this.iso(),
      resolvedAt: null,
      lastReminderAt: null,
      reminderCount: 0,
    }
    c.gates.push(gate)
    cr.gateId = gate.id
    this.o.bus.publish({ type: 'gate.opened', gate: { ...gate } })
    this.note(
      c,
      'change.assessed',
      `「${this.deptName(cfg, step.departmentId)}」評估需求變更：${impact.summary}；估計多花 ${impact.extraHours} 小時、${impact.extraCost} ${impact.currency}。等你決定要不要改`,
      { gateId: gate.id, handoffId: h.id },
    )
  }

  /**
   * 使用者同意需求變更：
   * - 案件還在需求部門那張流程圖（圖 1）：停掉圖 1 進行中的工作，回到需求部門的下一關（規劃）重做，規劃書要再確認
   * - 已經到後面的流程圖（圖 2）：受影響的工作項目停掉、重新從開發做（之後照常驗證→審查），沒受影響的照常走
   */
  private async applyChange(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    cr: ChangeRequest,
    gateHandoff: Handoff,
    version: RequirementVersion | undefined,
  ): Promise<void> {
    const reqDept = requirementsDepartment(cfg.departments)
    const where = reqDept ? requirementsNode(cfg.flows, reqDept.id) : null
    const inputs = [...(version ? [version.handoffId] : []), gateHandoff.id]
    const reason = `需求變更（${version ? `v${version.version}` : cr.id}）`
    if (where && where.flow.id === c.flowId) {
      for (const s of c.steps) {
        if (s.flowId === where.flow.id && (s.kind === 'main' || s.kind === 'request')) {
          await this.cancelStep(c, s, reason)
        }
      }
      for (const g of c.gates.filter(
        (x) => x.status === 'open' && (x.kind === 'plan' || x.kind === 'architecture'),
      )) {
        g.status = 'cancelled'
        g.resolvedAt = this.iso()
        g.comment = `${reason}，${g.kind === 'architecture' ? '架構文件' : '規劃書'}要重做`
        this.o.bus.publish({ type: 'gate.resolved', gate: { ...g } })
      }
      c.status = 'active'
      const target = where.next ?? where.node
      this.createStep(c, {
        kind: 'main',
        flowId: where.flow.id,
        node: target,
        workItemId: null,
        inputHandoffIds: inputs,
      })
      this.note(
        c,
        'change.applied',
        `需求變更生效：回到「${this.deptName(cfg, target.department)}」依新版需求重做${where.next ? '（規劃書要再確認）' : ''}`,
      )
      return
    }
    const flow = findFlow(cfg.flows, c.flowId)
    const st = flow ? splitTarget(flow) : null
    const affected = (cr.impact?.affectedWorkItemIds ?? [])
      .map((id) => c.workItems.find((w) => w.id === id && w.status !== 'cancelled'))
      .filter((w): w is WorkItem => w !== undefined)
    if (!flow || !st || affected.length === 0) {
      this.note(
        c,
        'change.applied',
        affected.length === 0
          ? '需求變更生效：專案經理判斷沒有已做的工作要重做'
          : `需求變更生效，但流程「${c.flowId}」沒有拆工作項目的節點，無法重派`,
      )
      return
    }
    await this.reopenForNewWork(c, flow, reason)
    for (const item of affected) {
      for (const s of c.steps) {
        if (s.workItemId === item.id) await this.cancelStep(c, s, reason)
      }
      item.status = 'open'
      item.redoCount += 1
      item.updatedAt = this.iso()
      c.rejectCounts[item.id] = 0
      const wo = this.addHandoff(c, {
        kind: 'work-order',
        from: this.nodeParty(st.split),
        to: this.nodeParty(st.target),
        done: `工作單（需求變更重做）：${item.title}`,
        sections: [
          {
            title: '做什麼',
            body: `依需求文件 ${version ? `v${version.version}` : ''} 重做：${cr.change}`,
          },
          { title: '交給誰', body: this.deptName(cfg, st.target.department) },
          { title: '什麼時候算做完', body: item.doneWhen },
        ],
        workItemId: item.id,
        attachments: version
          ? [{ kind: 'handoff', ref: version.handoffId, label: `需求文件 v${version.version}` }]
          : [],
      })
      this.copyToDocs(c, cfg, wo)
      this.createStep(c, {
        kind: 'main',
        flowId: flow.id,
        node: st.target,
        workItemId: item.id,
        inputHandoffIds: [...inputs, wo.id],
      })
    }
    this.note(
      c,
      'change.applied',
      `需求變更生效：${affected.map((w) => `「${w.title}」`).join('、')}重新從「${this.deptName(cfg, st.target.department)}」做起（之後照常驗證、審查），其他工作項目照常`,
    )
  }

  /** 案件已經在等結案／正在彙整回報時又有新工作：結案確認取消、彙整步驟停掉（之後全部做完會再彙整一次） */
  private async reopenForNewWork(c: FlowCase, flow: FlowConfig, reason: string): Promise<void> {
    for (const g of c.gates.filter((x) => x.status === 'open' && x.kind === 'close')) {
      g.status = 'cancelled'
      g.resolvedAt = this.iso()
      g.comment = `${reason}，還有工作要做`
      this.o.bus.publish({ type: 'gate.resolved', gate: { ...g } })
    }
    this.supersedeAcceptance(c, reason)
    const join = joinNode(flow)
    if (join) {
      // 匯合節點（彙整回報／整體驗收）、最終交接文件與它後面的關卡（例如整體驗收之後的完成報告）都停掉
      const after = new Set<string>([join.id])
      for (let grew = true; grew;) {
        grew = false
        for (const e of flow.edges) {
          if (e.kind !== 'handoff' || !after.has(e.from) || after.has(e.to)) continue
          if (findNode(flow, e.to)?.type !== 'department') continue
          after.add(e.to)
          grew = true
        }
      }
      for (const s of c.steps) {
        if (s.flowId === flow.id && s.workItemId === null && s.nodeId && after.has(s.nodeId)) {
          await this.cancelStep(c, s, reason)
        }
      }
    }
    if (c.status === 'waiting_close_approval') c.status = 'active'
  }

  /** #94：又有新工作了，已經驗過（或正在驗）的整體驗收不算，全部做完再驗一次 */
  private supersedeAcceptance(c: FlowCase, reason: string): void {
    for (const r of c.acceptanceRounds) {
      if (r.status === 'running') r.status = 'cancelled'
      else if (r.status === 'passed' || r.status === 'accepted') r.status = 'superseded'
      else continue
      r.finishedAt ??= this.iso()
      this.note(
        c,
        'acceptance.cancelled',
        `整體驗收第 ${r.round} 輪不算：${reason}，全部做完再驗一次`,
      )
    }
    for (const q of c.questions.filter((x) => x.status === 'open' && x.kind === 'acceptance')) {
      q.status = 'cancelled'
      q.note = reason.slice(0, 2000)
      this.o.bus.publish({ type: 'question.updated', question: { ...q } })
    }
  }

  /** 版本的「為什麼改」：看這一步收到的交接單（退件、使用者回答、變更） */
  private versionReason(c: FlowCase, step: FlowStep): string {
    if (!this.currentVersion(c)) return '初版需求文件'
    const inputs = c.handoffs.filter((h) => step.inputHandoffIds.includes(h.id))
    const rej = inputs.filter((h) => h.kind === 'reject').at(-1)
    if (rej) return `退件後修改：${rej.rejectReason ?? '有缺'}`
    const ans = inputs.filter((h) => h.kind === 'answer').at(-1)
    if (ans) return `使用者回答後補充：${ans.answer ?? ''}`
    const reply = inputs.filter((h) => h.kind === 'reply').at(-1)
    if (reply) return '收到資料蒐集的比較結果後更新'
    return '需求部門更新需求文件'
  }

  private recordVersion(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    init: {
      status: 'current' | 'proposed'
      step: FlowStep
      handoff: Handoff
      reason: string
      changeRequestId: string | null
    },
  ): RequirementVersion {
    const base = this.currentVersion(c)
    const baseHandoff = base ? c.handoffs.find((h) => h.id === base.handoffId) : undefined
    const v: RequirementVersion = {
      version: c.requirementVersions.reduce((m, x) => Math.max(m, x.version), 0) + 1,
      status: init.status,
      createdAt: this.iso(),
      reason: init.reason.slice(0, 4000),
      departmentId: init.step.departmentId,
      agentId: init.step.agentId,
      diffSummary: diffSummary(baseHandoff, init.handoff, base?.version ?? null).slice(0, 4000),
      handoffId: init.handoff.id,
      changeRequestId: init.changeRequestId,
      decidedAt: null,
    }
    if (init.status === 'current' && base) base.status = 'superseded'
    c.requirementVersions.push(v)
    this.note(
      c,
      'requirements.version',
      `需求文件 v${v.version}${init.status === 'proposed' ? '（草稿，等你決定）' : ''}：${v.reason}（${this.deptName(cfg, v.departmentId)}；${v.diffSummary}）`,
      { handoffId: init.handoff.id, stepId: init.step.id },
    )
    return v
  }

  private currentVersion(c: FlowCase): RequirementVersion | undefined {
    return c.requirementVersions.find((v) => v.status === 'current')
  }

  private openChange(changeRequestId: string): { c: FlowCase; cr: ChangeRequest; gate: CaseGate } {
    for (const c of this.cases.values()) {
      const cr = c.changeRequests.find((x) => x.id === changeRequestId)
      if (!cr) continue
      const gate = c.gates.find((g) => g.id === cr.gateId && g.status === 'open')
      if (cr.status !== 'waiting_user' || !gate) {
        throw new ServiceError(
          409,
          'NO_OPEN_GATE',
          cr.status === 'drafting' || cr.status === 'assessing'
            ? '這張需求變更還在評估，還不能決定'
            : '這張需求變更已經決定過了',
        )
      }
      return { c, cr, gate }
    }
    throw new ServiceError(404, 'CHANGE_REQUEST_NOT_FOUND', `找不到需求變更「${changeRequestId}」`)
  }

  /* ───────── 文件與實際對不上 ───────── */

  private reportMismatch(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    r: MismatchReport,
    docsHandoff: Handoff,
  ): void {
    const owner = this.ownerRef(cfg)
    // 已結案／取消：只記下來，不再開判斷步驟（#70：結案後的文件副本回報對不上，留下永遠不會派出的步驟）
    if (!isOpen(c)) {
      this.note(c, 'mismatch.ignored', `案件已經結束，不處理文件對不上：${r.document}`, {
        handoffId: docsHandoff.id,
        stepId: step.id,
      })
      return
    }
    // 同一份文件已經有還沒處理完的對不上：不重複開（#70：文件部門每次更新都回報同一件事，專案經理判斷了 3 次）
    const same = c.mismatches.find(
      (x) =>
        x.document.trim() === r.document.trim() &&
        x.status !== 'resolved' &&
        x.status !== 'cancelled',
    )
    if (same) {
      this.note(
        c,
        'mismatch.duplicate',
        `「${this.deptName(cfg, step.departmentId)}」又回報「${r.document}」對不上；同一份文件的回報（${same.id}）還在處理，不重複開`,
        { handoffId: docsHandoff.id, stepId: step.id },
      )
      return
    }
    const m: CaseMismatch = {
      ...r,
      id: this.nextId(c, 'm'),
      caseId: c.id,
      status: 'triage',
      classification: null,
      reportedBy: { departmentId: step.departmentId, agentId: step.agentId },
      handoffId: '',
      workItemId: null,
      questionId: null,
      resolution: null,
      createdAt: this.iso(),
      resolvedAt: null,
    }
    const h = this.addHandoff(c, {
      kind: 'mismatch',
      from: this.stepParty(step),
      to: this.deptParty(owner.departmentId, owner.agentId),
      done: `文件與實際對不上：${r.document}`,
      notes: '請判斷是文件寫錯，還是做出來的不對',
      sections: [
        { title: '哪份文件', body: r.document },
        { title: '文件上寫的', body: r.says },
        { title: '實際的情況', body: r.reality },
        { title: '證據', body: r.evidence || '（沒附）' },
      ],
      runId: run.id,
      attachments: [
        this.runAttachment(run),
        { kind: 'handoff', ref: docsHandoff.id, label: '文件部門這次的更新' },
      ],
    })
    m.handoffId = h.id
    c.mismatches.push(m)
    this.note(
      c,
      'mismatch.reported',
      `「${this.deptName(cfg, step.departmentId)}」回報文件與實際對不上（${r.document}：文件寫「${r.says.slice(0, 60)}」，實際是「${r.reality.slice(0, 60)}」），交給「${this.deptName(cfg, owner.departmentId)}」判斷`,
      { handoffId: h.id, stepId: step.id },
    )
    this.createStep(c, {
      kind: 'mismatch-triage',
      flowId: null,
      departmentId: owner.departmentId,
      agentId: owner.agentId,
      mismatchId: m.id,
      inputHandoffIds: [h.id],
    })
  }

  private onMismatchTriage(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): void {
    step.status = 'done'
    const m = c.mismatches.find((x) => x.id === step.mismatchId)
    if (!m || m.status !== 'triage') return
    const cls = d.classification ?? 'unclear'
    m.classification = cls
    const h = this.addHandoff(c, {
      kind: 'mismatch',
      from: this.stepParty(step),
      to:
        cls === 'doc-wrong'
          ? this.deptParty(m.reportedBy.departmentId, m.reportedBy.agentId)
          : cls === 'impl-wrong'
            ? this.splitParty(c, cfg)
            : USER,
      ...this.fromDeliverable(d),
      decision: 'pass',
      runId: run.id,
      attachments: [
        this.runAttachment(run),
        { kind: 'handoff', ref: m.handoffId, label: '文件部門的回報' },
      ],
    })
    const owner = this.deptName(cfg, step.departmentId)
    const label = { 'doc-wrong': '文件寫錯了', 'impl-wrong': '做出來的不對', unclear: '判斷不了' }[
      cls
    ]
    this.note(c, 'mismatch.classified', `「${owner}」判斷「${m.document}」：${label}`, {
      handoffId: h.id,
      stepId: step.id,
    })
    if (cls === 'doc-wrong') return this.startDocFix(c, cfg, m, [m.handoffId, h.id])
    if (cls === 'impl-wrong' && this.startDevFix(c, cfg, m, [m.handoffId, h.id])) return
    this.askMismatch(c, cfg, m, cls === 'impl-wrong')
  }

  private afterMismatchAnswer(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    q: CaseQuestion,
    choice: QuestionChoice | undefined,
    answer: Handoff,
  ): void {
    const m = c.mismatches.find((x) => x.id === q.note)
    if (!m || m.status !== 'asked-user') return
    if (choice?.id === 'doc-fix') return this.startDocFix(c, cfg, m, [m.handoffId, answer.id])
    if (choice?.id === 'dev-fix' && this.startDevFix(c, cfg, m, [m.handoffId, answer.id])) return
    // 文字指示：帶著使用者的回答請專案經理再判斷一次
    m.status = 'triage'
    const owner = this.ownerRef(cfg)
    this.createStep(c, {
      kind: 'mismatch-triage',
      flowId: null,
      departmentId: owner.departmentId,
      agentId: owner.agentId,
      mismatchId: m.id,
      inputHandoffIds: [m.handoffId, answer.id],
    })
  }

  private startDocFix(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    m: CaseMismatch,
    inputs: string[],
  ): void {
    const docs = findDepartment(cfg.departments, m.reportedBy.departmentId)
    if (!docs) return
    m.status = 'doc-fix'
    this.createStep(c, {
      kind: 'doc-fix',
      flowId: null,
      departmentId: docs.id,
      agentId: m.reportedBy.agentId,
      mismatchId: m.id,
      inputHandoffIds: inputs,
    })
    this.note(c, 'mismatch.doc-fix', `請「${docs.name}」修正文件：${m.document}`)
  }

  /** 實作錯了：開新的工作項目給開發（之後照常驗證、審查）；流程上沒有拆工作項目的節點就回 false */
  private startDevFix(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    m: CaseMismatch,
    inputs: string[],
  ): boolean {
    const flow = findFlow(cfg.flows, c.flowId)
    const st = flow ? splitTarget(flow) : null
    if (!flow || !st) return false
    void this.reopenForNewWork(c, flow, `文件對不上（${m.document}）要修正實作`)
    const item = this.addWorkItem(
      c,
      {
        id: this.uniqueWorkItemId(c, `wi-${c.workItems.length + 1}`),
        title: `文件對不上：${m.document}`.slice(0, 200),
        doneWhen: `做出來的要跟文件一致：${m.says}`.slice(0, 4000),
      },
      false,
      'mismatch',
    )
    m.status = 'dev-fix'
    m.workItemId = item.id
    const wo = this.addHandoff(c, {
      kind: 'work-order',
      from: this.nodeParty(st.split),
      to: this.nodeParty(st.target),
      done: `工作單：${item.title}`,
      sections: [
        { title: '做什麼', body: `文件寫「${m.says}」，實際是「${m.reality}」，照文件修正實作` },
        { title: '交給誰', body: this.deptName(cfg, st.target.department) },
        { title: '什麼時候算做完', body: item.doneWhen },
      ],
      workItemId: item.id,
      attachments: [{ kind: 'handoff', ref: m.handoffId, label: '文件部門的回報' }],
    })
    this.copyToDocs(c, cfg, wo)
    this.createStep(c, {
      kind: 'main',
      flowId: flow.id,
      node: st.target,
      workItemId: item.id,
      inputHandoffIds: [...inputs, wo.id],
    })
    this.note(
      c,
      'mismatch.dev-fix',
      `開新的工作項目「${item.title}」給「${this.deptName(cfg, st.target.department)}」修正實作（之後照常驗證、審查）`,
      { handoffId: wo.id },
    )
    return true
  }

  private askMismatch(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    m: CaseMismatch,
    devFixImpossible: boolean,
  ): void {
    m.status = 'asked-user'
    const flow = findFlow(cfg.flows, c.flowId)
    const canDev = flow ? splitTarget(flow) !== null : false
    const choices: QuestionChoice[] = [
      { id: 'doc-fix', label: '文件寫錯了，請文件部門改', agentId: null },
      ...(canDev
        ? [{ id: 'dev-fix' as const, label: '做出來的不對，開工作項目給開發修', agentId: null }]
        : []),
      { id: 'instruct', label: '文字指示（寫在回答裡，專案經理再判斷）', agentId: null },
    ]
    const q = this.openQuestion(c, cfg, {
      kind: 'mismatch',
      askedBy: this.ownerRef(cfg),
      via: null,
      text: `文件部門發現「${m.document}」跟實際對不上：文件寫「${m.says}」，實際是「${m.reality}」${m.evidence ? `（證據：${m.evidence}）` : ''}。${devFixImpossible ? '專案經理判斷是實作錯，但現在的流程還沒有可以開工作項目的地方。' : '專案經理判斷不了。'}要怎麼處理？`,
      stepId: null,
      workItemId: null,
      note: m.id,
      choices,
    })
    m.questionId = q.id
  }

  private resolveMismatch(
    c: FlowCase,
    m: CaseMismatch,
    resolution: string,
    handoffId: string | null,
  ): void {
    m.status = 'resolved'
    m.resolution = resolution
    m.resolvedAt = this.iso()
    this.note(c, 'mismatch.resolved', `文件對不上「${m.document}」處理完：${resolution}`, {
      handoffId,
    })
  }

  private splitParty(c: FlowCase, cfg: FlowCompanyConfig): HandoffParty {
    const flow = findFlow(cfg.flows, c.flowId)
    const st = flow ? splitTarget(flow) : null
    return st ? this.nodeParty(st.target) : this.ownerParty(cfg)
  }

  private onReply(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): void {
    const parent = c.steps.find((s) => s.id === step.parentStepId)
    const h = this.addHandoff(c, {
      kind: 'reply',
      from: this.stepParty(step),
      to: parent ? this.stepParty(parent) : PLATFORM,
      ...this.fromDeliverable(d),
      workItemId: step.workItemId,
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    step.status = 'done'
    this.copyToDocs(c, cfg, h)
    this.note(
      c,
      'handoff.reply',
      `「${this.deptName(cfg, step.departmentId)}」交回給「${parent ? this.deptName(cfg, parent.departmentId) : '?'}」`,
      { handoffId: h.id, stepId: step.id },
    )
    if (!parent) return
    parent.inputHandoffIds.push(h.id)
    parent.waitingForStepIds = parent.waitingForStepIds.filter((x) => x !== step.id)
    parent.updatedAt = this.iso()
    if (parent.waitingForStepIds.length === 0 && parent.status === 'waiting_handoff') {
      parent.status = 'pending'
      this.note(
        c,
        'step.resumed',
        `「${this.deptName(cfg, parent.departmentId)}」收到交回，用新的對話繼續`,
        {
          stepId: parent.id,
        },
      )
    }
  }

  private onReject(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
    flow: FlowConfig | undefined,
    node: FlowNode | undefined,
  ): void {
    const edge = flow && node ? outEdges(flow, node.id, 'reject')[0] : undefined
    const target = flow && edge ? findNode(flow, edge.to) : undefined
    if (!flow || target?.type !== 'department') {
      return this.onFailure(c, cfg, step, run, '退件了，但流程圖上這一關沒有退件的邊')
    }
    const h = this.addHandoff(c, {
      kind: 'reject',
      from: this.stepParty(step),
      to: this.nodeParty(target),
      ...this.fromDeliverable(d),
      decision: 'reject',
      workItemId: step.workItemId,
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    step.status = 'done'
    this.copyToDocs(c, cfg, h)
    this.sendBack(c, cfg, flow, target, step.workItemId, h, d.rejectReason ?? '有缺')
  }

  /** 退回某個部門節點；同一項退件到上限就先停下來，由案件負責部門找使用者 */
  private sendBack(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    target: DepartmentNode,
    workItemId: string | null,
    h: Handoff,
    reason: string,
  ): FlowStep {
    const key = workItemId ?? `flow:${flow.id}`
    const n = (c.rejectCounts[key] ?? 0) + 1
    c.rejectCounts[key] = n
    const item = workItemId ? c.workItems.find((w) => w.id === workItemId) : undefined
    if (item) {
      item.rejects += 1
      item.updatedAt = this.iso()
    }
    const subject = item ? `工作項目「${item.title}」` : `「${flow.name}」階段`
    const targetName = this.deptName(cfg, target.department)
    const s = this.createStep(c, {
      kind: 'main',
      flowId: flow.id,
      node: target,
      workItemId,
      inputHandoffIds: [h.id],
    })
    this.note(c, 'step.rejected', `${subject}退回「${targetName}」（第 ${n} 次退件）：${reason}`, {
      handoffId: h.id,
      stepId: s.id,
    })
    if (n >= this.o.settings.maxRejects) {
      c.rejectCounts[key] = 0
      // 專案經理決定：公司政策允許、部門裡有同職能的其他 agent、這件事還沒改派過 → 先改派；否則找使用者
      const alt = this.autoReassignTarget(c, cfg, s, key)
      if (alt) {
        this.reassign(
          c,
          cfg,
          s,
          alt.id,
          'reject',
          `${subject}被退件 ${n} 次（最後一次：${reason}）`,
        )
        return s
      }
      s.status = 'held'
      const choices = this.escalationChoices(c, cfg, s)
      this.openQuestion(c, cfg, {
        kind: 'escalation-reject',
        askedBy: this.ownerRef(cfg),
        via: null,
        text: `${subject}已經被退件 ${n} 次（最後一次：${reason}）。要怎麼處理？${escalationOptionsText(choices)}交給「${targetName}」繼續`,
        stepId: s.id,
        workItemId,
        note: key,
        choices,
      })
    }
    return s
  }

  /* ───────── 改派（退件太多次、卡太久） ───────── */

  /** 退件／卡住的計數 key：工作項目 id，或 `flow:<流程 id>` */
  private escalationKey(s: FlowStep): string {
    return s.workItemId ?? `flow:${s.flowId ?? ''}`
  }

  /** 這一步原本是（或會是）哪個 agent 做 */
  private currentAgentOf(c: FlowCase, cfg: FlowCompanyConfig, s: FlowStep): string | null {
    if (s.agentId) return s.agentId
    const prev = c.steps
      .filter(
        (x) =>
          x.id !== s.id &&
          x.departmentId === s.departmentId &&
          x.workItemId === s.workItemId &&
          x.agentId &&
          x.runIds.length > 0,
      )
      .at(-1)
    return prev?.agentId ?? this.firstAgentId(cfg, s.departmentId)
  }

  /** 同部門、同職能（skill 標籤相同）的其他 agent；沒有標籤的 agent 不互相改派（例如資料蒐集部兩個不同角色） */
  private alternativeAgents(
    cfg: FlowCompanyConfig,
    departmentId: string,
    agentId: string | null,
  ): AgentConfig[] {
    const dept = findDepartment(cfg.departments, departmentId)
    const cur = dept?.agents.find((a) => a.id === agentId)
    if (!dept || !cur?.skill) return []
    return dept.agents.filter((a) => a.id !== cur.id && a.skill === cur.skill)
  }

  /** 照公司政策，退件太多／卡太久時能不能自動改派；能的話回傳改派對象（優先挑沒在忙的） */
  private autoReassignTarget(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    s: FlowStep,
    key: string,
  ): AgentConfig | null {
    if (cfg.company.settings.escalationPolicy === 'ask-user') return null
    if (c.reassignments.some((r) => r.key === key && r.departmentId === s.departmentId)) return null
    const alts = this.alternativeAgents(cfg, s.departmentId, this.currentAgentOf(c, cfg, s))
    if (alts.length === 0) return null
    return (
      alts.find(
        (a) =>
          !this.o.manager.hasActiveRun({
            companyId: c.companyId,
            departmentId: s.departmentId,
            agentId: a.id,
          }),
      ) ?? alts[0]!
    )
  }

  /** 把這一步改派給同部門另一個 agent：全新對話，提示裡帶這個工作項目完整的交接歷史 */
  private reassign(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    s: FlowStep,
    toAgentId: string,
    trigger: Reassignment['trigger'],
    reason: string,
  ): void {
    const from = this.currentAgentOf(c, cfg, s)
    const dept = findDepartment(cfg.departments, s.departmentId)
    const toName = dept?.agents.find((a) => a.id === toAgentId)?.name ?? toAgentId
    const fromName = dept?.agents.find((a) => a.id === from)?.name ?? from ?? '?'
    const owner = this.ownerParty(cfg)
    const h = this.addHandoff(c, {
      kind: 'reassign',
      from: owner,
      to: this.deptParty(s.departmentId, toAgentId, s.nodeId),
      done: `專案經理改派：「${fromName}」→「${toName}」。原因：${reason}`,
      notes:
        '你是新接手的人，沒有之前的對話記憶；下面附上這件事完整的交接歷史（含每次退件原因），請讀完再做',
      workItemId: s.workItemId,
    })
    const key = this.escalationKey(s)
    const r: Reassignment = {
      id: this.nextId(c, 'ra'),
      at: this.iso(),
      departmentId: s.departmentId,
      fromAgentId: from,
      toAgentId,
      workItemId: s.workItemId,
      key,
      trigger,
      reason: reason.slice(0, 4000),
      stepId: s.id,
      handoffId: h.id,
    }
    c.reassignments.push(r)
    c.rejectCounts[key] = 0
    s.agentId = toAgentId
    s.fullHistory = true
    s.inputHandoffIds.push(h.id)
    s.updatedAt = this.iso()
    this.note(
      c,
      'step.reassigned',
      `「${this.deptName(cfg, owner.departmentId ?? '')}」把「${this.deptName(cfg, s.departmentId)}」${this.itemLabel(c, s.workItemId)}從「${fromName}」改派給「${toName}」（${trigger === 'user' ? '你選的' : trigger === 'stuck' ? '卡太久' : '退件太多次'}）：用新的對話、帶完整交接歷史`,
      { handoffId: h.id, stepId: s.id },
    )
  }

  /** 找使用者時給的選項：改派（有同職能的人才有）／用新對話重做／取消這個工作項目／文字指示 */
  private escalationChoices(c: FlowCase, cfg: FlowCompanyConfig, s: FlowStep): QuestionChoice[] {
    const cur = this.currentAgentOf(c, cfg, s)
    return [
      ...this.alternativeAgents(cfg, s.departmentId, cur).map((a) => ({
        id: 'reassign' as const,
        label: `改派給「${a.name}」（${a.id}）`,
        agentId: a.id,
      })),
      { id: 'restart', label: '用新的對話重做', agentId: null },
      ...(s.workItemId
        ? [{ id: 'cancel-item' as const, label: '取消這個工作項目', agentId: null }]
        : []),
      { id: 'instruct', label: '文字指示（寫在回答裡）', agentId: null },
    ]
  }

  /** 取消一個工作項目：停掉它所有進行中的工作；其他工作項目都做完就照常彙整回報 */
  private async cancelWorkItem(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    workItemId: string,
    reason: string,
  ): Promise<void> {
    const item = c.workItems.find((w) => w.id === workItemId)
    if (!item) return
    for (const s of c.steps) {
      if (s.workItemId === workItemId) await this.cancelStep(c, s, reason)
    }
    item.status = 'cancelled'
    item.updatedAt = this.iso()
    this.note(c, 'work-item.cancelled', `工作項目「${item.title}」取消：${reason}`)
    this.releaseWorktree(c, item, '取消')
    this.maybeHolisticPass(c, cfg)
    const flow = findFlow(cfg.flows, c.flowId)
    const join = flow ? joinNode(flow) : undefined
    if (flow && join) this.maybeJoin(c, cfg, flow, join)
  }

  /**
   * 停掉一個步驟（案件取消、需求變更、取消工作項目）：正在跑的請 runner 結束、等使用者的工作取消，
   * 它發出去還沒交回的查詢單一起停，它的問題標成取消。狀態馬上改，runner 之後自己結束。
   */
  private async cancelStep(c: FlowCase, s: FlowStep, reason: string): Promise<void> {
    if (s.status === 'done' || s.status === 'cancelled') return
    const cancels: string[] = []
    if (s.currentRunId) {
      const run = this.o.manager.peekRun(s.currentRunId)
      if (
        run &&
        run.status !== 'succeeded' &&
        run.status !== 'failed' &&
        run.status !== 'cancelled'
      ) {
        cancels.push(s.currentRunId)
      }
    }
    // waiting_user 的工作也要取消（清掉 agent 的「等你回答」）
    const last = s.runIds.at(-1)
    if (s.status === 'waiting_user' && last && !cancels.includes(last)) cancels.push(last)
    s.status = 'cancelled'
    s.updatedAt = this.iso()
    for (const q of c.questions.filter((x) => x.status === 'open' && x.stepId === s.id)) {
      q.status = 'cancelled'
      q.note = reason.slice(0, 2000)
      this.o.bus.publish({ type: 'question.updated', question: { ...q } })
    }
    const children = c.steps.filter((x) => x.parentStepId === s.id)
    await Promise.all(cancels.map((id) => this.o.manager.cancelRun(id).catch(() => undefined)))
    for (const ch of children) await this.cancelStep(c, ch, reason)
    this.touch(c)
  }

  private onPass(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
    flow: FlowConfig | undefined,
    node: FlowNode | undefined,
  ): void {
    step.status = 'done'
    if (!flow || !node) return
    const from = this.stepParty(step)
    const outs = outEdges(flow, node.id, 'handoff')
    if (outs.length === 0) {
      this.note(c, 'flow.dead-end', `流程圖上「${node.label}」沒有下一關`)
      return
    }
    // #88 排程：格式（依賴循環、時間軸…）runner 已經檢查過；平台再檢查角色有沒有人負責。
    // 不合格退回排程規劃師重做（算一次退件）；合格就是開工的依據，不用使用者同意、直接往下派工
    if (d.formatId === 'schedule' && node.type === 'department') {
      // runner 已經照格式檢查過；平台再檢查一次（假 agent、舊的 runner 不會擋），加上角色有沒有人負責
      const problems = [
        ...checkDeliverableDetails(d).map((i) => i.message),
        ...checkScheduleRoles(d.workItems, knownWorkRoles(cfg.departments)),
        ...this.scheduleGapProblems(c, cfg, d),
        ...this.optimizeScheduleProblems(c, cfg, d),
      ]
      if (problems.length > 0) {
        const reason = `平台檢查排程不合格：${problems.join('；')}`
        const back = this.addHandoff(c, {
          kind: 'reject',
          from: PLATFORM,
          to: this.nodeParty(node),
          decision: 'reject',
          done: '平台檢查排程（角色、專案骨架、驗收條件），不合格',
          rejectReason: reason,
          runId: run.id,
          attachments: [this.runAttachment(run)],
        })
        this.sendBack(c, cfg, flow, node, step.workItemId, back, reason)
        return
      }
    }
    const before = c.handoffs.length
    for (const e of outs) {
      const t = findNode(flow, e.to)
      if (!t) continue
      if (t.type === 'department') {
        if (node.type === 'department' && node.workItems === 'split') {
          this.splitWorkItems(c, cfg, flow, node, t, step, run, d)
          continue
        }
        const h = this.addHandoff(c, {
          kind: 'handoff',
          from,
          to: this.nodeParty(t),
          ...this.fromDeliverable(d),
          workItemId: step.workItemId,
          runId: run.id,
          attachments: [this.runAttachment(run)],
        })
        this.copyToDocs(c, cfg, h)
        this.note(
          c,
          'handoff',
          `「${this.deptName(cfg, step.departmentId)}」交給「${this.deptName(cfg, t.department)}」${this.itemLabel(c, step.workItemId)}`,
          { handoffId: h.id },
        )
        if (t.workItems === 'join' && step.workItemId) {
          this.arriveAtJoin(c, cfg, flow, t, step.workItemId)
          continue
        }
        this.createStep(c, {
          kind: 'main',
          flowId: flow.id,
          node: t,
          workItemId: step.workItemId,
          inputHandoffIds: [h.id],
        })
      } else if (t.type === 'userGate') {
        const h = this.addHandoff(c, {
          kind: 'handoff',
          from,
          to: { ...USER, nodeId: t.id },
          ...this.fromDeliverable(d),
          runId: run.id,
          attachments: [this.runAttachment(run)],
        })
        this.copyToDocs(c, cfg, h)
        // #88：架構文件（架構師）交給使用者核准；舊版設定是規劃書（2～3 個方案＋工作項目）
        const arch = d.formatId === 'architecture-doc'
        const what = arch ? '架構文件' : '規劃書'
        const err = arch ? checkArchitectureForGate(d) : checkPlanForGate(d)
        if (err && node.type === 'department') {
          const back = this.addHandoff(c, {
            kind: 'reject',
            from: PLATFORM,
            to: this.nodeParty(node),
            decision: 'reject',
            done: `平台檢查${what}格式，不合格`,
            rejectReason: err,
            attachments: [{ kind: 'handoff', ref: h.id, label: `不合格的${what}` }],
          })
          this.sendBack(c, cfg, flow, node, null, back, err)
          continue
        }
        this.openPlanGate(c, cfg, flow, t, h, d, arch ? 'architecture' : 'plan')
      } else if (t.type === 'end') {
        // #94：完成報告附上整體驗收的結果（無法驗證的項目列給使用者）
        const acc = t.next ? null : this.acceptanceSummary(c)
        // #101：完成報告附基準的結果、優化案件附優化前後對照表
        const extra = t.next ? [] : this.reportExtraSections(c)
        const h = this.addHandoff(c, {
          kind: 'handoff',
          from,
          to: { ...USER, nodeId: t.id },
          ...this.fromDeliverable(d),
          ...(acc || extra.length > 0
            ? {
                sections: [
                  ...d.sections,
                  ...(acc ? [{ title: '整體驗收', body: acc }] : []),
                  ...extra,
                ],
              }
            : {}),
          runId: run.id,
          attachments: [this.runAttachment(run)],
        })
        this.copyToDocs(c, cfg, h)
        this.reachEnd(c, cfg, flow, t, h)
      } else {
        this.note(
          c,
          'flow.unsupported',
          `流程圖上「${node.label}」交給「${t.label}」（${t.type}），流程引擎不處理這種交接`,
        )
      }
    }
    if (d.formatId === 'schedule') {
      const sh = c.handoffs
        .slice(before)
        .find((h) => h.kind === 'handoff' && h.formatId === 'schedule' && h.runId === run.id)
      if (sh) {
        c.scheduleHandoffId = sh.id
        c.scheduleStartedAt = this.iso()
        this.note(
          c,
          'schedule.accepted',
          `排程通過平台檢查（${d.workItems.length} 個工作項目），不用使用者同意，直接派工；預計完成時間從現在起算`,
          { handoffId: sh.id, stepId: step.id },
        )
      }
    }
  }

  /**
   * #96 平台代辦派工：有通過檢查的排程（或確認過的規劃書有工作項目）就由平台以這個部門的名義開工作單，
   * 不派 agent。沒有工作項目可以照著開（舊的規劃書流程要專案經理自己拆）回 false，照舊派 agent
   */
  private platformSplit(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    node: DepartmentNode,
    s: FlowStep,
  ): boolean {
    const target = splitTarget(flow)?.target
    const schedule = c.handoffs.find((h) => h.id === c.scheduleHandoffId)
    const plan = c.handoffs.find((h) => h.id === c.approvedPlanHandoffId)
    const source = schedule && schedule.workItems.length > 0 ? schedule : plan
    if (!target || !source || source.workItems.length === 0) return false
    s.status = 'done'
    s.updatedAt = this.iso()
    this.note(
      c,
      'step.platform',
      `「${this.deptName(cfg, node.department)}」的派工由平台照${source === schedule ? '排程' : '規劃書'}處理（${source.workItems.length} 個工作項目），不另外派 agent`,
      { stepId: s.id, handoffId: source.id },
    )
    this.splitWorkItems(c, cfg, flow, node, target, s, null, {
      workItems: [],
      formatId: source.formatId ?? 'schedule',
      notes: `平台照${source === schedule ? '通過檢查的排程' : '確認過的規劃書'}開的工作單`,
      details: source.details,
    })
    this.touch(c)
    return true
  }

  private splitWorkItems(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    node: DepartmentNode,
    target: DepartmentNode,
    step: FlowStep,
    /** null = 平台代辦（#96），沒有 agent 的工作 */
    run: AgentRun | null,
    d: Pick<Deliverable, 'workItems' | 'formatId' | 'notes' | 'details'>,
  ): void {
    // #88：有通過檢查的排程就照排程（角色、依賴、優先程度、預計完成時間）；舊版設定照確認過的規劃書
    const schedule = c.handoffs.find((h) => h.id === c.scheduleHandoffId)
    const plan = c.handoffs.find((h) => h.id === c.approvedPlanHandoffId)
    const source = schedule ?? plan
    const specs =
      schedule && schedule.workItems.length > 0
        ? schedule.workItems
        : d.workItems.length > 0
          ? d.workItems
          : (plan?.workItems ?? [])
    if (specs.length === 0) {
      step.status = 'held'
      this.onFailure(c, cfg, step, run, '排程（規劃書）沒有工作項目，無法開工作單')
      return
    }
    const targetName = this.deptName(cfg, target.department)
    const start = Date.parse(c.scheduleStartedAt ?? this.iso())
    // 排程的 id 可能跟已有的工作項目撞到（改成新的 id）：依賴也要跟著換
    const idMap = new Map<string, string>()
    const fresh = specs.filter(
      (spec) => !c.workItems.some((w) => w.id === spec.id && w.status !== 'cancelled'),
    )
    for (const spec of fresh) idMap.set(spec.id, this.uniqueWorkItemId(c, spec.id, idMap))
    let created = 0
    const skipped: string[] = []
    for (const spec of fresh) {
      const item = this.addWorkItem(c, { ...spec, id: idMap.get(spec.id)! }, false)
      item.role = spec.role ?? null
      item.dependsOn = (spec.dependsOn ?? []).map((x) => idMap.get(x) ?? x)
      item.priority = spec.priority ?? null
      item.estimateHours = spec.estimateHours ?? null
      item.estimateMinutes = estimateMinutesOf(spec) ?? null
      item.scaffold = spec.scaffold === true
      item.covers = [...(spec.covers ?? [])]
      const dueMin = dueAfterMinutesOf(spec)
      item.dueAt =
        dueMin !== undefined && schedule ? new Date(start + dueMin * 60_000).toISOString() : null
      // #92 排程排的優化工作項目：記下目標與範圍（去重、驗證人選、提示用）
      if (item.role === OPTIMIZATION_ROLE) {
        const target = spec.optimization?.target ?? spec.title
        const scope = spec.optimization?.scope ?? 'performance'
        const depRoles = (spec.dependsOn ?? []).map(
          (x) => specs.find((y) => y.id === x)?.role ?? '',
        )
        item.source = 'optimization'
        item.optimization = this.optimizationMeta({
          trigger: 'schedule',
          target,
          evidence: `排程規劃師排的（需求或架構文件的目標）：${spec.doneWhen}`,
          scope: [scope],
          ui: spec.optimization?.ui ?? depRoles.some((r) => UI_WORK_ROLES.has(r)),
        })
      }
      // 案件不需要畫面：只有「要畫面才派」的 agent 負責的工作項目（設計、畫面驗證）直接略過
      if (item.role && !c.needsUi && roleNeedsUi(cfg.departments, item.role)) {
        item.status = 'cancelled'
        item.skipReason = '案件不需要畫面，這個工作項目不做'
        skipped.push(item.title)
        this.note(
          c,
          'work-item.skipped',
          `工作項目「${item.title}」（角色 ${item.role}）略過：案件不需要畫面`,
        )
        continue
      }
      const assignee = this.describeAssignee(cfg, target, item)
      const h = this.addHandoff(c, {
        kind: 'work-order',
        from: this.stepParty(step),
        to: this.nodeParty(target),
        formatId: d.formatId,
        done: `工作單：${item.title}`,
        missing: '',
        notes: d.notes,
        sections: [
          { title: '做什麼', body: item.title },
          { title: '交給誰', body: assignee },
          { title: '什麼時候算做完', body: item.doneWhen },
          ...this.scheduleSections(c, item),
        ],
        workItems: [{ ...spec, id: item.id, dependsOn: item.dependsOn }],
        details: d.details,
        workItemId: item.id,
        runId: run?.id ?? null,
        attachments: source
          ? [
              {
                kind: 'handoff',
                ref: source.id,
                label: schedule ? '通過檢查的排程' : '確認過的規劃書',
              },
            ]
          : [],
      })
      this.copyToDocs(c, cfg, h)
      this.createStep(c, {
        kind: 'main',
        flowId: flow.id,
        node: target,
        workItemId: item.id,
        inputHandoffIds: [h.id],
      })
      created += 1
    }
    this.note(
      c,
      'work-items.created',
      schedule
        ? `「${this.deptName(cfg, node.department)}」把排程的 ${created} 個工作項目變成工作單，照角色派工（依賴的合併進 main 才開工）${skipped.length > 0 ? `；略過 ${skipped.length} 個（案件不需要畫面）` : ''}`
        : `「${this.deptName(cfg, node.department)}」把規劃書的 ${created} 個工作項目變成工作單，派給「${targetName}」`,
    )
  }

  /** 工作單的「交給誰」：照角色派的節點寫負責的 agent（#88），其他寫部門 */
  private describeAssignee(cfg: FlowCompanyConfig, target: DepartmentNode, item: WorkItem): string {
    if (target.assign !== 'role') return this.deptName(cfg, target.department)
    const role = item.role ?? target.defaultRole
    const who = role ? roleCandidates(cfg.departments, role, true) : []
    if (who.length === 0) return this.deptName(cfg, target.department)
    return `${who.map((x) => `${this.deptName(cfg, x.departmentId)}／${x.agent.name}`).join('、')}（角色 ${role}）`
  }

  /** 工作單裡的排程資訊（#88）：依賴、優先程度、預計完成時間 */
  private scheduleSections(c: FlowCase, item: WorkItem): Array<{ title: string; body: string }> {
    if (
      !item.role &&
      item.dependsOn.length === 0 &&
      !item.priority &&
      !item.dueAt &&
      !item.scaffold &&
      item.covers.length === 0
    )
      return []
    const crit = item.covers.length > 0 ? this.acceptanceCriteria(c).criteria : []
    const deps = item.dependsOn.map((id) => {
      const w = c.workItems.find((x) => x.id === id)
      return w ? `${id}「${w.title}」` : id
    })
    const pri = { must: '必要', important: '重要', nice: '加分' } as const
    return [
      {
        title: '依賴（合併進 main 才開工）',
        body: deps.length > 0 ? deps.join('、') : '沒有，可以馬上開工',
      },
      {
        title: '優先程度與預計完成',
        body: `${item.priority ? pri[item.priority] : '未定'}；估計 ${item.estimateMinutes ?? '?'} 分鐘；預計 ${item.dueAt ?? '（沒有）'} 前完成`,
      },
      ...(item.covers.length > 0
        ? [
            {
              title: '這一項要完成的驗收條件',
              body: item.covers
                .map((id) => `${id}：${crit.find((x) => x.id === id)?.text ?? '（見需求文件）'}`)
                .join('\n'),
            },
          ]
        : []),
      ...(item.scaffold
        ? [
            {
              title: '專案骨架',
              body: '這一項是專案骨架：套件設定與安裝／測試／建置／啟動指令、測試工具（至少一個會過的測試）、照架構文件的資料夾配置、.gitignore、README。其他工作項目都等它合併才開工。實際的指令寫在 details.commandsChanged',
            },
          ]
        : []),
    ]
  }

  private arriveAtJoin(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    join: DepartmentNode,
    workItemId: string,
  ): void {
    const item = c.workItems.find((w) => w.id === workItemId)
    if (item) {
      item.status = 'done'
      item.updatedAt = this.iso()
      this.note(c, 'work-item.done', `工作項目「${item.title}」各關都過了`)
      this.releaseWorktree(c, item, '各關都過了（已合併）')
      for (const m of c.mismatches) {
        if (m.workItemId === item.id && m.status === 'dev-fix') {
          this.resolveMismatch(c, m, `工作項目「${item.title}」修正完成（已驗證、審查）`, null)
        }
      }
      // #92：必要的工作項目都合併了 → 排一次整體優化（放在匯合前面：有新的工作項目就先不彙整）
      this.maybeHolisticPass(c, cfg)
    }
    this.maybeJoin(c, cfg, flow, join)
  }

  /** 所有（沒取消的）工作項目都做完、匯合節點還沒在做：派一次匯合（彙整回報） */
  private maybeJoin(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    join: DepartmentNode,
  ): void {
    const items = c.workItems.filter((w) => w.status !== 'cancelled')
    if (items.length === 0) return
    if (items.some((w) => w.status !== 'done')) return
    const active = c.steps.some(
      (s) =>
        s.nodeId === join.id &&
        s.flowId === flow.id &&
        s.status !== 'done' &&
        s.status !== 'cancelled',
    )
    if (active) return
    // #94：匯合節點是整體驗收 → 先驗收，通過才交下一關（完成報告）
    if (join.acceptance) return this.startAcceptance(c, cfg, flow, join)
    const inputs = items
      .map(
        (w) =>
          c.handoffs
            .filter((h) => h.kind === 'handoff' && h.to.nodeId === join.id && h.workItemId === w.id)
            .at(-1)?.id,
      )
      .filter((x): x is string => typeof x === 'string')
    // #96：文件部門先寫最終交接文件（只在兩個時間點跑的設定才有），再彙整回報
    this.finalDocsThenProceed(c, cfg, flow, join, inputs, '所有工作項目都完成')
  }

  private openPlanGate(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    gateNode: Extract<FlowNode, { type: 'userGate' }>,
    h: Handoff,
    d: Deliverable,
    kind: 'plan' | 'architecture' = 'plan',
  ): void {
    const what = kind === 'architecture' ? '架構文件' : '規劃書'
    const arch = kind === 'architecture' ? parseDetails('architecture-doc', d.details) : null
    const gate: CaseGate = {
      id: this.nextId(c, 'g'),
      caseId: c.id,
      companyId: c.companyId,
      kind,
      flowId: flow.id,
      nodeId: gateNode.id,
      handoffId: h.id,
      options: d.options,
      status: 'open',
      chosenOptionId: null,
      comment: null,
      auto: false,
      changeRequestId: null,
      skillId: null,
      skillVersion: null,
      detail: arch
        ? [
            `架構文件：${arch.docPath}`,
            `系統架構：${arch.overview}`,
            `模組：${arch.modules.map((m) => `${m.name}（${m.responsibility}）`).join('；')}`,
            `技術選擇：${arch.techChoices.map((t) => `${t.choice}（${t.reason}）`).join('；')}`,
            arch.risks.length > 0
              ? `風險：${arch.risks.map((r) => `${r.risk} → ${r.mitigation}`).join('；')}`
              : null,
            `需要畫面：${arch.needsUi ? '要' : '不用'}`,
            ...this.gateBaselineLines(c),
          ]
            .filter((x): x is string => x !== null)
            .join('\n')
            .slice(0, 8000)
        : null,
      createdAt: this.iso(),
      resolvedAt: null,
      lastReminderAt: null,
      reminderCount: 0,
    }
    c.gates.push(gate)
    if (c.baseline?.status === 'done' && c.baseline.notVerifiable.length > 0) {
      c.baseline.notifiedUser = true
    }
    if (cfg.company.settings[gateNode.settingKey] === false) {
      // 公司設定不用確認：自動採用建議方案（架構文件沒附方案就直接核准）
      const rec = d.options.find((o) => o.recommended) ?? d.options[0]
      gate.auto = true
      gate.status = 'approved'
      gate.chosenOptionId = rec?.id ?? null
      gate.resolvedAt = this.iso()
      c.approvedPlanHandoffId = h.id
      c.chosenOptionId = gate.chosenOptionId
      const gh = this.addHandoff(c, {
        kind: 'gate',
        from: PLATFORM,
        to: this.ownerParty(cfg),
        done: `公司設定 ${gateNode.settingKey}=false，不用使用者確認，${rec ? `自動採用建議方案「${rec.title}」` : `自動核准${what}`}`,
        options: rec ? [rec] : [],
        attachments: [{ kind: 'handoff', ref: h.id, label: what }],
      })
      this.o.bus.publish({ type: 'gate.resolved', gate: { ...gate } })
      this.note(
        c,
        'gate.auto',
        `公司設定不用確認${what}，${rec ? `自動採用建議方案「${rec.title}」` : '自動核准'}`,
        {
          gateId: gate.id,
          handoffId: gh.id,
        },
      )
      this.followGate(c, cfg, gate, 'approve', gh)
      return
    }
    c.status = kind === 'architecture' ? 'waiting_architecture_approval' : 'waiting_plan_approval'
    this.o.bus.publish({ type: 'gate.opened', gate: { ...gate } })
    this.note(
      c,
      'gate.opened',
      kind === 'architecture'
        ? `架構文件${d.options.length > 0 ? `（${d.options.length} 個方案）` : ''}經「${this.deptName(cfg, ownerDepartmentId(cfg.flows) ?? '')}」轉給你核准`
        : `規劃書（${d.options.length} 個方案）經「${this.deptName(cfg, ownerDepartmentId(cfg.flows) ?? '')}」轉給你確認`,
      { gateId: gate.id, handoffId: h.id },
    )
  }

  private followGate(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    gate: CaseGate,
    kind: 'approve' | 'revise',
    h: Handoff,
  ): void {
    const flow = gate.flowId ? findFlow(cfg.flows, gate.flowId) : undefined
    if (!flow || !gate.nodeId) return
    for (const e of outEdges(flow, gate.nodeId, kind)) {
      const t = findNode(flow, e.to)
      if (t?.type === 'department') {
        const inputs = [h.id]
        // 要改：帶原本的文件；核准後交給下一個部門（#88 排程規劃師）：帶核准過的文件
        if (gate.handoffId) inputs.unshift(gate.handoffId)
        this.createStep(c, {
          kind: 'main',
          flowId: flow.id,
          node: t,
          workItemId: null,
          inputHandoffIds: inputs,
        })
      } else if (t?.type === 'end') {
        this.reachEnd(c, cfg, flow, t, h)
      }
    }
  }

  private reachEnd(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    endNode: Extract<FlowNode, { type: 'end' }>,
    h: Handoff,
  ): void {
    if (endNode.next) {
      const next = findFlow(cfg.flows, endNode.next)
      const start = next ? startNode(next) : undefined
      if (!next || !start) {
        this.note(c, 'flow.invalid', `要接的流程「${endNode.next}」不存在`)
        return
      }
      c.flowId = next.id
      this.note(c, 'flow.next', `進入下一張流程圖「${next.name}」`)
      for (const e of outEdges(next, start.id, 'handoff')) {
        const t = findNode(next, e.to)
        if (t?.type !== 'department') continue
        const inputs = [h.id]
        if (c.approvedPlanHandoffId && c.approvedPlanHandoffId !== h.id)
          inputs.unshift(c.approvedPlanHandoffId)
        this.createStep(c, {
          kind: 'main',
          flowId: next.id,
          node: t,
          workItemId: null,
          inputHandoffIds: inputs,
        })
      }
      return
    }
    // 整個流程走完：完成報告等使用者點頭結案
    const gate: CaseGate = {
      id: this.nextId(c, 'g'),
      caseId: c.id,
      companyId: c.companyId,
      kind: 'close',
      flowId: flow.id,
      nodeId: endNode.id,
      handoffId: h.id,
      options: [],
      status: 'open',
      chosenOptionId: null,
      comment: null,
      auto: false,
      changeRequestId: null,
      skillId: null,
      skillVersion: null,
      // #94：結案確認附整體驗收的結果（幾項通過、無法驗證的項目逐項列出）
      detail: this.acceptanceSummary(c),
      createdAt: this.iso(),
      resolvedAt: null,
      lastReminderAt: null,
      reminderCount: 0,
    }
    c.gates.push(gate)
    c.status = 'waiting_close_approval'
    this.o.bus.publish({ type: 'gate.opened', gate: { ...gate } })
    this.note(c, 'gate.close', '完成報告已交給你，等你點頭結案', {
      gateId: gate.id,
      handoffId: h.id,
    })
  }

  /* ───────── #96 文件部門只跑兩次：架構核准後、整體驗收結束後 ───────── */

  /** 只在兩個時間點跑的文件部門（receivesAllDeliverables＋documentsAtMilestones，而且有 agent） */
  private milestoneDocs(cfg: FlowCompanyConfig): DepartmentConfig | undefined {
    return cfg.departments.departments.find(
      (d) =>
        d.permissions.receivesAllDeliverables &&
        d.permissions.documentsAtMilestones &&
        d.agents.length > 0,
    )
  }

  /** 這一步是不是文件部門的「最終交接文件」（掛在匯合節點上；做完才交給完成報告） */
  private isFinalDocs(s: FlowStep): boolean {
    return s.kind === 'copy' && s.flowId !== null && s.nodeId !== null
  }

  /** 第一次：架構文件（規劃書）核准了 → 文件部門把需求文件與架構文件記錄下來（不擋後面的排程、派工） */
  private docsAfterArchitecture(c: FlowCase, cfg: FlowCompanyConfig, gate: CaseGate): void {
    const docs = this.milestoneDocs(cfg)
    if (!docs) return
    const req = this.currentVersion(c)?.handoffId
    const inputs = [...(req ? [req] : []), ...(gate.handoffId ? [gate.handoffId] : [])]
    if (inputs.length === 0) return
    const st = this.createStep(c, {
      kind: 'copy',
      flowId: null,
      nodeId: null,
      departmentId: docs.id,
      agentId: null,
      workItemId: null,
      inputHandoffIds: inputs,
    })
    this.note(
      c,
      'docs.milestone',
      `${gate.kind === 'architecture' ? '架構文件' : '規劃書'}核准了：「${docs.name}」記錄需求與架構（整個案件第一次；之後各關的交付由平台留紀錄，不再每一關跑一次）`,
      { stepId: st.id },
    )
  }

  /**
   * 第二次：所有工作項目都合併、整體驗收結束 → 文件部門寫最終交接文件、成品說明，檢查文件跟實際有沒有對不上；
   * 做完才交給下一關（完成報告）。公司沒有這種文件部門就直接交下一關
   */
  private finalDocsThenProceed(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    join: DepartmentNode,
    inputs: string[],
    what: string,
  ): void {
    const docs = this.milestoneDocs(cfg)
    if (!docs) return this.proceedFromJoin(c, cfg, flow, join, inputs, what)
    const req = this.currentVersion(c)?.handoffId
    const extra = [req, c.approvedPlanHandoffId, c.scheduleHandoffId].filter(
      (x): x is string => typeof x === 'string' && !inputs.includes(x),
    )
    const st = this.createStep(c, {
      kind: 'copy',
      flowId: flow.id,
      nodeId: join.id,
      departmentId: docs.id,
      agentId: null,
      workItemId: null,
      inputHandoffIds: [...new Set([...extra, ...inputs])],
    })
    this.note(
      c,
      'docs.final',
      `${what}：「${docs.name}」寫最終交接文件與成品說明、檢查文件跟實際有沒有對不上（整個案件第二次、也是最後一次），做完才寫完成報告`,
      { stepId: st.id },
    )
  }

  /** 匯合之後交給下一關：整體驗收節點 → 它的下一關（完成報告）；舊流程（匯合節點就是完成報告）→ 匯合節點自己 */
  private proceedFromJoin(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    join: DepartmentNode,
    inputs: string[],
    what: string,
  ): void {
    if (!join.acceptance) {
      this.createStep(c, {
        kind: 'main',
        flowId: flow.id,
        node: join,
        workItemId: null,
        inputHandoffIds: inputs,
      })
      this.note(
        c,
        'work-items.joined',
        `${what}，交給「${this.deptName(cfg, join.department)}」彙整回報`,
      )
      return
    }
    for (const e of outEdges(flow, join.id, 'handoff')) {
      const t = findNode(flow, e.to)
      if (t?.type !== 'department') continue
      this.createStep(c, {
        kind: 'main',
        flowId: flow.id,
        node: t,
        workItemId: null,
        inputHandoffIds: inputs,
      })
      this.note(
        c,
        'work-items.joined',
        `${what}，交給「${this.deptName(cfg, t.department)}」彙整回報`,
      )
    }
  }

  /** 最終交接文件交出了：沒有還沒處理完的「文件對不上」就交給下一關；有就等處理完（resumeFinalDocs） */
  private afterFinalDocs(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    docsHandoffId: string | null,
  ): void {
    const flow = step.flowId ? findFlow(cfg.flows, step.flowId) : undefined
    const join = flow && step.nodeId ? findNode(flow, step.nodeId) : undefined
    if (!flow || join?.type !== 'department') return
    const open = c.mismatches.filter((m) => m.status !== 'resolved' && m.status !== 'cancelled')
    if (open.length > 0) {
      if (step.status !== 'waiting_handoff') {
        step.status = 'waiting_handoff'
        this.note(
          c,
          'docs.final-waiting',
          `最終交接文件交出了，但有 ${open.length} 件文件與實際對不上還沒處理完（${open.map((m) => m.document).join('、')}）：處理完才寫完成報告`,
          { stepId: step.id },
        )
      }
      return
    }
    step.status = 'done'
    const docsOut =
      docsHandoffId ??
      c.handoffs.filter((h) => h.kind === 'docs' && step.runIds.includes(h.runId ?? '')).at(-1)?.id
    this.proceedFromJoin(
      c,
      cfg,
      flow,
      join,
      [...step.inputHandoffIds, ...(docsOut ? [docsOut] : [])],
      '最終交接文件寫好了',
    )
  }

  /** 等「文件對不上」處理完的最終交接文件：都處理完了就繼續（要改實作的話這一步已經被取消，全部做完會重來） */
  private resumeFinalDocs(c: FlowCase, cfg: FlowCompanyConfig): void {
    if (!isOpen(c)) return
    for (const st of c.steps) {
      if (st.status !== 'waiting_handoff' || !this.isFinalDocs(st)) continue
      this.afterFinalDocs(c, cfg, st, null)
      if ((st.status as FlowStep['status']) === 'done') this.touch(c)
    }
  }

  /** 文件部門（receivesAllDeliverables）收到每一關的副本；同一案件還沒派出的副本合成一件 */
  private copyToDocs(c: FlowCase, cfg: FlowCompanyConfig, src: Handoff): void {
    for (const docs of cfg.departments.departments.filter(
      (d) => d.permissions.receivesAllDeliverables,
    )) {
      if (src.from.departmentId === docs.id) continue
      // #96：文件部門只在兩個時間點跑，不再每一關收一份副本（交接單本身平台都留著）
      if (docs.permissions.documentsAtMilestones) continue
      const h = this.addHandoff(
        c,
        {
          kind: 'copy',
          from: src.from,
          to: this.deptParty(docs.id, null),
          decision: src.decision,
          formatId: src.formatId,
          done: src.done,
          missing: src.missing,
          notes: src.notes,
          rejectReason: src.rejectReason,
          details: src.details,
          workItemId: src.workItemId,
          runId: src.runId,
          attachments: [{ kind: 'handoff', ref: src.id, label: '原本的交接單' }],
        },
        false,
      )
      const pending = c.steps.find(
        (s) => s.kind === 'copy' && s.departmentId === docs.id && s.status === 'pending',
      )
      if (pending) {
        pending.inputHandoffIds.push(h.id)
      } else {
        this.createStep(c, {
          kind: 'copy',
          flowId: null,
          nodeId: null,
          departmentId: docs.id,
          agentId: null,
          workItemId: null,
          inputHandoffIds: [h.id],
        })
      }
    }
  }

  private resolveStuckQuestions(c: FlowCase, step: FlowStep): void {
    for (const q of c.questions) {
      if (q.status !== 'open' || q.kind !== 'escalation-stuck' || q.stepId !== step.id) continue
      q.status = 'resolved'
      q.note = 'agent 後來有結果了，自動解除'
      this.o.bus.publish({ type: 'question.updated', question: { ...q } })
      this.note(c, 'question.resolved', '卡住的工作後來有結果了，問題自動解除', {
        questionId: q.id,
      })
    }
  }

  /* ───────── #92 優化工程師：需要時才派 ───────── */

  /** 公司裡有沒有負責 optimization 角色的 agent（舊的 16 個 agent 公司沒有：觸發一律略過） */
  private optimizerAvailable(cfg: FlowCompanyConfig): boolean {
    return roleCandidates(cfg.departments, OPTIMIZATION_ROLE, true).length > 0
  }

  private optimizationMeta(init: {
    trigger: OptimizationTrigger
    target: string
    evidence: string
    scope: OptimizationScope[]
    ui: boolean
    sourceWorkItemId?: string | null
    requestedBy?: string | null
    group?: WorkItemOptimization['group']
    key?: string
  }): WorkItemOptimization {
    return {
      trigger: init.trigger,
      key: init.key ?? optimizationKey(init.scope[0] ?? 'performance', init.target),
      target: init.target.slice(0, 500),
      evidence: init.evidence.slice(0, 4000),
      scope: init.scope,
      ui: init.ui,
      sourceWorkItemId: init.sourceWorkItemId ?? null,
      requestedBy: init.requestedBy ?? null,
      group: init.group ?? null,
      metrics: [],
      improved: null,
    }
  }

  /** 這個案件的優化工作項目（排程排的、驗證／審查提出的、整體優化；平台略過的不算） */
  private optimizationItems(c: FlowCase): WorkItem[] {
    return c.workItems.filter(
      (w) => w.role === OPTIMIZATION_ROLE && !(w.status === 'cancelled' && w.skipReason),
    )
  }

  /** 優化工作項目的預算還剩幾個 */
  private optimizationBudgetLeft(c: FlowCase): number {
    return Math.max(0, this.optimizationCap(c) - this.optimizationItems(c).length)
  }

  /** 這個案件最多幾個優化工作項目：一般案件 3 個；優化案件（整個案件都是優化）預設 8 個 */
  private optimizationCap(c: FlowCase): number {
    return c.kind === 'optimize'
      ? (this.o.settings.optimizeCaseMaxItems ?? DEFAULT_OPTIMIZE_CASE_MAX_ITEMS)
      : (this.o.settings.maxOptimizationItems ?? DEFAULT_MAX_OPTIMIZATION_ITEMS)
  }

  /**
   * 開一個優化工作項目給優化工程師（之後照常驗證、審查）：同樣的目標（範圍＋目標）已經有就不開；
   * 預算用完、公司沒有優化工程師、流程沒有派工節點也不開。回傳新的工作項目或 null
   */
  private createOptimizationItem(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    meta: WorkItemOptimization,
    opts: { stepId?: string; runId?: string; inputs?: string[] } = {},
  ): WorkItem | null {
    const refs = { stepId: opts.stepId ?? null, runId: opts.runId ?? null }
    const label = `優化需求「${meta.target}」`
    if (!this.optimizerAvailable(cfg)) {
      this.note(
        c,
        'optimization.unavailable',
        `${label}略過：公司裡沒有優化工程師（舊的編制，升級後才有）`,
        refs,
      )
      return null
    }
    const dup = this.optimizationItems(c).find((w) => w.optimization?.key === meta.key)
    if (dup) {
      this.note(
        c,
        'optimization.duplicate',
        `${label}跟已經有的優化工作項目「${dup.title}」（${dup.id}）一樣，不再開一次`,
        refs,
      )
      return null
    }
    if (this.optimizationBudgetLeft(c) <= 0) {
      const max = this.optimizationCap(c)
      this.note(
        c,
        'optimization.budget-exhausted',
        `${label}略過：這個案件的優化工作項目已經 ${max} 個（預算用完）`,
        refs,
      )
      return null
    }
    const flow = findFlow(cfg.flows, c.flowId)
    const st = flow ? splitTarget(flow) : null
    if (!flow || !st) {
      this.note(c, 'optimization.unavailable', `${label}略過：流程圖上沒有派工作項目的節點`, refs)
      return null
    }
    const trigger = {
      schedule: '排程',
      verification: '驗證提出',
      review: '審查提出',
      holistic: '整體優化',
    }[meta.trigger]
    const item = this.addWorkItem(
      c,
      {
        id: this.uniqueWorkItemId(c, `wi-${c.workItems.length + 1}`),
        title: `優化（${trigger}）：${meta.target}`.slice(0, 200),
        doneWhen: `${meta.target}；附優化前後的數據（怎麼量的），既有測試全部通過、行為不變`.slice(
          0,
          4000,
        ),
      },
      false,
      'optimization',
    )
    item.role = OPTIMIZATION_ROLE
    item.optimization = meta
    // 驗證／審查提出的：等原本的工作項目合併進 main 才開工（worktree 從那時的 main 開，看得到它的程式）
    item.dependsOn =
      meta.sourceWorkItemId && c.workItems.some((w) => w.id === meta.sourceWorkItemId)
        ? [meta.sourceWorkItemId]
        : []
    const wo = this.addHandoff(c, {
      kind: 'work-order',
      from: PLATFORM,
      to: this.nodeParty(st.target),
      done: `工作單：${item.title}`,
      sections: [
        { title: '做什麼', body: item.title },
        { title: '交給誰', body: this.describeAssignee(cfg, st.target, item) },
        { title: '什麼時候算做完', body: item.doneWhen },
        ...this.optimizationWorkOrderSections(c, item),
      ],
      workItemId: item.id,
      attachments: [],
    })
    this.copyToDocs(c, cfg, wo)
    this.createStep(c, {
      kind: 'main',
      flowId: flow.id,
      node: st.target,
      workItemId: item.id,
      inputHandoffIds: [...(opts.inputs ?? []), wo.id],
    })
    this.note(
      c,
      'optimization.created',
      `平台開優化工作項目「${item.title}」（${item.id}）給優化工程師（${trigger}；之後照常驗證、審查${item.dependsOn.length > 0 ? `；等「${item.dependsOn.join('、')}」合併進 main 才開工` : ''}）`,
      { ...refs, handoffId: wo.id },
    )
    return item
  }

  /** 優化工作單裡的「優化目標」段落 */
  private optimizationWorkOrderSections(
    c: FlowCase,
    item: WorkItem,
  ): Array<{ title: string; body: string }> {
    const o = item.optimization
    if (!o) return []
    const src = o.sourceWorkItemId ? c.workItems.find((w) => w.id === o.sourceWorkItemId) : null
    return [
      {
        title: '優化目標',
        body: [
          `目標：${o.target}`,
          `範圍：${o.scope.map((x) => OPTIMIZATION_SCOPE_NAMES[x]).join('、')}`,
          `從哪來：${{ schedule: '排程規劃師排的', verification: '驗證提出', review: '審查提出', holistic: `「${o.group === 'must' ? '必要' : (o.group ?? '')}」的工作項目都合併後，平台排的整體優化（效能、重複的程式、不需要的套件都看）` }[o.trigger]}${src ? `（工作項目 ${src.id}「${src.title}」）` : ''}`,
          ...(o.evidence ? [`證據：${o.evidence}`] : []),
          '規則：先量（優化前）→ 改 → 用同樣的方法再量（優化後），details.metrics 一定要有；既有測試全部要過、不能改變行為；數據沒有改善審查不會合併',
        ].join('\n'),
      },
    ]
  }

  /** 提示裡的「優化」段落：優化工作項目的目標、規則與（驗證、審查看的）優化前後數據 */
  private optimizationSection(
    c: FlowCase,
    dept: DepartmentConfig,
    agent: AgentConfig,
    s: FlowStep,
  ): string[] {
    if (s.kind !== 'main' || !s.workItemId) return []
    const item = c.workItems.find((w) => w.id === s.workItemId)
    const o = item?.optimization
    if (!item || item.role !== OPTIMIZATION_ROLE || !o) return []
    const format = agentFormatId(dept, agent)
    const lines = [
      '## 優化工作項目（#92）',
      ...this.optimizationWorkOrderSections(c, item).map((x) => x.body),
    ]
    if (o.metrics.length > 0) {
      const cmp = compareOptimizationMetrics(o.metrics)
      lines.push(
        '### 優化工程師交出的優化前後數據',
        ...o.metrics.map((m) => `- ${describeOptimizationMetric(m)}`),
        `平台照數據算的結果：${cmp.improved ? `**有改善**（變好：${cmp.better.join('、')}）` : `**沒有改善**（${cmp.worse.length > 0 ? `變差：${cmp.worse.join('、')}` : '沒有一項變好'}）`}`,
      )
    }
    if (format === 'verification-report') {
      lines.push(
        '- 你要**跑全部既有的測試**（details.automatedTests 寫跑全部測試的指令），任何一個不過就是行為變了：decision=reject；照上面的量法再量一次，數字對不上就寫在 criteria 並退件。',
      )
    } else if (dept.permissions.canMerge) {
      lines.push(
        '- **數據沒有改善（沒有一項變好、或有一項變差）就不要合併**：decision=reject，comments 寫一條 must-fix。平台會檢查：沒有改善卻交 pass 會被退回。',
      )
    }
    return [lines.join('\n')]
  }

  /** 驗證、審查交出的優化需求：hard 的照舊退件（不另外開）；其他的開工作項目給優化工程師 */
  private onOptimizationRequests(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): void {
    if (d.decision === 'question') return
    const trigger: OptimizationTrigger | null =
      d.formatId === 'verification-report'
        ? 'verification'
        : d.formatId === 'review-notes'
          ? 'review'
          : null
    if (!trigger) return
    const details =
      trigger === 'verification'
        ? parseDetails('verification-report', d.details)
        : parseDetails('review-notes', d.details)
    const reqs = details?.optimizationRequests ?? []
    if (reqs.length === 0) return
    const item = c.workItems.find((w) => w.id === step.workItemId)
    const refs = { stepId: step.id, runId: run.id }
    const who = this.deptName(cfg, step.departmentId)
    for (const r of reqs) {
      if (r.hard) {
        this.note(
          c,
          'optimization.hard',
          `「${who}」量到硬性目標「${r.target}」沒達到：這是完成條件，照舊退回原本做的人（不另外開優化工作項目）`,
          refs,
        )
        continue
      }
      if (item?.role === OPTIMIZATION_ROLE) {
        this.note(
          c,
          'optimization.ignored',
          `「${who}」在優化工作項目上又提出優化需求「${r.target}」：不再開（避免一直優化下去），寫在交接單給優化工程師參考`,
          refs,
        )
        continue
      }
      this.createOptimizationItem(
        c,
        cfg,
        this.optimizationMeta({
          trigger,
          target: r.target,
          evidence: r.evidence,
          scope: [r.scope],
          ui: r.ui,
          sourceWorkItemId: item?.id ?? null,
          requestedBy: step.agentId,
        }),
        refs,
      )
    }
  }

  /**
   * 優化工程師交出 pass：一定要附優化前後的數據，沒有就平台退回（算一次退件，回到優化工程師）；
   * 有的話把數據與「有沒有改善」記在工作項目上（審查、網頁看）。回傳 true = 已經退回
   */
  private checkOptimizerReport(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
    flow: FlowConfig | undefined,
    node: FlowNode | undefined,
  ): boolean {
    if (d.formatId !== 'optimization-report' || d.decision !== 'pass') return false
    const item = c.workItems.find((w) => w.id === step.workItemId)
    if (!item) return false
    const problems = checkOptimizationMetrics(d.details)
    if (problems.length > 0 && flow && node?.type === 'department') {
      const reason = `平台檢查優化報告不合格：${problems.join('；')}`
      const h = this.addHandoff(c, {
        kind: 'reject',
        from: PLATFORM,
        to: this.nodeParty(node),
        decision: 'reject',
        done: '平台檢查優化工程師交出的優化前後數據：沒有',
        rejectReason: reason,
        workItemId: item.id,
        runId: run.id,
        attachments: [this.runAttachment(run)],
      })
      step.status = 'done'
      this.note(c, 'optimization.metrics-missing', `工作項目「${item.title}」${reason}`, {
        stepId: step.id,
        runId: run.id,
        handoffId: h.id,
      })
      this.sendBack(c, cfg, flow, node, item.id, h, reason)
      return true
    }
    const details = parseDetails('optimization-report', d.details)
    if (!details) return false
    const cmp = compareOptimizationMetrics(details.metrics)
    item.optimization ??= this.optimizationMeta({
      trigger: 'schedule',
      target: details.target,
      evidence: '',
      scope: details.scope,
      ui: false,
    })
    item.optimization.metrics = details.metrics
    item.optimization.improved = cmp.improved
    item.updatedAt = this.iso()
    this.note(
      c,
      'optimization.metrics',
      `優化工程師交出「${item.title}」的優化前後數據：${details.metrics.map(describeOptimizationMetric).join('；')}。${cmp.improved ? '有改善' : '沒有改善（審查不會合併）'}`,
      { stepId: step.id, runId: run.id },
    )
    return false
  }

  /** 審查對沒有改善的優化工作項目交 pass：平台退回優化工程師（不算審查通過）。回傳 true = 已經退回 */
  private rejectNotImproved(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): boolean {
    if (d.decision !== 'pass' || step.kind !== 'main' || !step.workItemId) return false
    const dept = findDepartment(cfg.departments, step.departmentId)
    if (!dept?.permissions.canMerge) return false
    const item = c.workItems.find((w) => w.id === step.workItemId)
    if (item?.role !== OPTIMIZATION_ROLE || item.optimization?.improved !== false) return false
    const flow = step.flowId ? findFlow(cfg.flows, step.flowId) : undefined
    const node = flow && step.nodeId ? findNode(flow, step.nodeId) : undefined
    if (!flow || node?.type !== 'department') return false
    const edge = outEdges(flow, node.id, 'reject')[0]
    const dev = edge ? findNode(flow, edge.to) : undefined
    if (dev?.type !== 'department') return false
    const cmp = compareOptimizationMetrics(item.optimization.metrics)
    const reason = `優化前後的數據沒有改善（${cmp.worse.length > 0 ? `變差：${cmp.worse.join('、')}` : '沒有一項變好'}），不能合併；請優化工程師重做或在 missing 寫明做不到的原因`
    const h = this.addHandoff(c, {
      kind: 'reject',
      from: PLATFORM,
      to: this.nodeParty(dev),
      decision: 'reject',
      done: '平台檢查優化工作項目的數據：審查交了通過，但數據沒有改善',
      rejectReason: reason,
      workItemId: item.id,
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    step.status = 'done'
    this.note(c, 'optimization.not-improved', `工作項目「${item.title}」${reason}`, {
      stepId: step.id,
      runId: run.id,
      handoffId: h.id,
    })
    this.copyToDocs(c, cfg, h)
    this.sendBack(c, cfg, flow, dev, item.id, h, reason)
    return true
  }

  /**
   * 必要（must）的工作項目都合併進 main 後：排一次整體優化（每個案件、每組只一次）。
   * 開發工作項目（資料庫、後端、前端…，不含優化）少於 HOLISTIC_MIN_DEV_ITEMS 個的小案件不排
   */
  private maybeHolisticPass(c: FlowCase, cfg: FlowCompanyConfig): void {
    const group = 'must' as const
    if (c.holisticPasses.includes(group)) return
    const groupItems = c.workItems.filter(
      (w) => w.priority === group && w.role !== OPTIMIZATION_ROLE,
    )
    if (groupItems.length === 0 || groupItems.some((w) => w.status === 'open')) return
    if (!groupItems.some((w) => w.status === 'done')) return
    c.holisticPasses.push(group)
    if (!this.optimizerAvailable(cfg)) return
    // #101 優化案件：整個案件都是優化，不另外排整體優化
    if (c.kind === 'optimize') {
      this.note(
        c,
        'optimization.holistic-skipped',
        '這是優化案件（整個案件都是優化），不另外排整體優化',
      )
      return
    }
    const devRoles = new Set(
      (findDepartment(cfg.departments, this.devDepartmentId(cfg, c)) ?? { agents: [] }).agents
        .flatMap((a) => a.workRoles ?? [])
        .filter((r) => r !== OPTIMIZATION_ROLE),
    )
    const devItems = c.workItems.filter(
      (w) => w.status !== 'cancelled' && !!w.role && devRoles.has(w.role),
    )
    if (devItems.length < HOLISTIC_MIN_DEV_ITEMS) {
      this.note(
        c,
        'optimization.holistic-skipped',
        `「必要」的工作項目都合併了；開發工作項目只有 ${devItems.length} 個（少於 ${HOLISTIC_MIN_DEV_ITEMS} 個的小案件），不排整體優化`,
      )
      return
    }
    // #101：需求文件與架構文件都沒有寫可以量的目標 → 不排（沒有目標的整體優化換不到什麼）
    const targets = this.measurableTargets(c)
    if (targets.length === 0) {
      this.note(
        c,
        'optimization.holistic-skipped',
        '「必要」的工作項目都合併了；需求文件與架構文件都沒有寫可以量的目標（效能、大小、品質的數字），不排整體優化',
      )
      return
    }
    this.createOptimizationItem(
      c,
      cfg,
      this.optimizationMeta({
        trigger: 'holistic',
        key: `holistic|${group}`,
        target: '「必要」功能合併後的整體優化：效能、重複的程式與結構、不需要的套件',
        evidence: `必要的 ${groupItems.length} 個工作項目都合併進 main（${groupItems.map((w) => w.id).join('、')}）`,
        scope: ['performance', 'refactor', 'dependencies'],
        ui: c.needsUi && devItems.some((w) => UI_WORK_ROLES.has(w.role ?? '')),
        group,
      }),
    )
  }

  /** 派工作項目的節點（圖 2 的開發）在哪個部門 */
  private devDepartmentId(cfg: FlowCompanyConfig, c: FlowCase): string {
    const flow = findFlow(cfg.flows, c.flowId)
    const st = flow ? splitTarget(flow) : null
    return st?.target.department ?? 'development'
  }

  /* ───────── #94 整體驗收：所有工作項目都合併後，在 main 上逐項檢查驗收條件 ───────── */

  /** 驗收條件：最新的需求文件「怎樣算做好」逐項編號（ac-1…）；沒有需求文件就用工作項目的完成條件 */
  private acceptanceCriteria(c: FlowCase): {
    version: number | null
    criteria: Array<{ id: string; text: string }>
  } {
    const cur = this.currentVersion(c)
    const h = cur ? c.handoffs.find((x) => x.id === cur.handoffId) : undefined
    const req = h ? parseDetails('requirements-doc', h.details) : null
    if (cur && req && req.acceptance.length > 0) {
      return {
        version: cur.version,
        criteria: req.acceptance.map((text, i) => ({ id: `ac-${i + 1}`, text })),
      }
    }
    const items = c.workItems.filter(
      (w) => w.status !== 'cancelled' && (w.source === 'plan' || w.source === 'user-return'),
    )
    return {
      version: null,
      criteria: items.map((w, i) => ({
        id: `ac-${i + 1}`,
        text: `${w.title}：${w.doneWhen || '照工作單'}`.slice(0, 4000),
      })),
    }
  }

  /** 這一輪誰來驗：節點指定的人（預設測試工程師）；案件有畫面再加「要畫面才派」的驗證員（畫面驗證員） */
  private acceptanceVerifiers(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    join: DepartmentNode,
  ): Array<{ departmentId: string; agentId: string }> {
    const dept = findDepartment(cfg.departments, join.department)
    if (!dept) return []
    const plain = dept.agents.filter((a) => !a.requiresUi)
    const first =
      dept.agents.find((a) => a.id === join.agent) ??
      plain.find((a) => (a.verifiesRoles ?? []).length > 0) ??
      plain[0] ??
      dept.agents[0]
    if (!first) return []
    const out = [first]
    if (c.needsUi) {
      for (const a of dept.agents) {
        if (a.requiresUi && a.id !== first.id && (a.verifiesRoles ?? []).length > 0) out.push(a)
      }
    }
    return out.map((a) => ({ departmentId: dept.id, agentId: a.id }))
  }

  private currentAcceptance(c: FlowCase): AcceptanceRound | undefined {
    const r = c.acceptanceRounds.at(-1)
    return r?.status === 'running' ? r : undefined
  }

  /** 所有工作項目都合併了：開一輪整體驗收（第一個驗證的人先驗，交出後換下一個） */
  private startAcceptance(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    join: DepartmentNode,
  ): void {
    if (this.currentAcceptance(c)) return
    // 已經驗過、之後沒有新工作（例如只是取消了一個工作項目）：不用再驗
    const last = c.acceptanceRounds.at(-1)
    if (last && (last.status === 'passed' || last.status === 'accepted')) return
    // 在等使用者決定（好幾輪沒過）就先不開新的一輪
    if (c.questions.some((q) => q.status === 'open' && q.kind === 'acceptance')) return
    const { version, criteria } = this.acceptanceCriteria(c)
    const verifiers = this.acceptanceVerifiers(c, cfg, join)
    if (criteria.length === 0 || verifiers.length === 0) {
      this.note(
        c,
        'acceptance.skipped',
        criteria.length === 0
          ? '整體驗收略過：找不到驗收條件（沒有需求文件、也沒有工作項目的完成條件）'
          : `整體驗收略過：「${this.deptName(cfg, join.department)}」沒有可以驗收的 agent`,
      )
      this.afterAcceptance(c, cfg, flow, join, null)
      return
    }
    const prev = c.acceptanceRounds.filter((r) => r.status !== 'cancelled').at(-1)
    const round: AcceptanceRound = {
      round: c.acceptanceRounds.length + 1,
      status: 'running',
      requirementVersion: version,
      criteria,
      criteriaHandoffId: null,
      verifiers: verifiers.map((v) => ({ ...v, handoffId: null })),
      results: [],
      fullTests: [],
      fixWorkItemIds: [],
      summaryHandoffId: null,
      startedAt: this.iso(),
      finishedAt: null,
    }
    const fixed = prev?.status === 'failed' ? prev.results.filter((x) => x.result === 'fail') : []
    const h = this.addHandoff(c, {
      kind: 'acceptance',
      from: PLATFORM,
      to: this.deptParty(join.department, null, join.id),
      done: `整體驗收（第 ${round.round} 輪）：所有工作項目都合併進 main 了，請逐項檢查 ${criteria.length} 項驗收條件`,
      notes: '每一項都要有結果（通過／不過／無法驗證），不過的要寫交給哪個角色修',
      sections: [
        {
          title: `驗收條件（${version ? `需求文件 v${version}「怎樣算做好」` : '工作項目的完成條件'}）`,
          body: criteria.map((x) => `- ${x.id}：${x.text}`).join('\n'),
        },
        ...(fixed.length > 0
          ? [
              {
                title: `上一輪（第 ${prev!.round} 輪）不過、已經修過的項目（這一輪要特別確認）`,
                body: fixed.map((x) => `- ${x.id}：${x.text}（上次：${x.evidence}）`).join('\n'),
              },
            ]
          : []),
      ],
    })
    round.criteriaHandoffId = h.id
    c.acceptanceRounds.push(round)
    this.note(
      c,
      'acceptance.started',
      `所有工作項目都合併進 main，開始整體驗收（第 ${round.round} 輪）：${verifiers.map((v) => `「${this.agentName(cfg, v.departmentId, v.agentId)}」`).join('、接著')}在主線工作樹跑完整測試、逐項檢查 ${criteria.length} 項驗收條件`,
      { handoffId: h.id },
    )
    this.nextAcceptanceStep(c, cfg, flow, join, round, [])
  }

  private agentName(cfg: FlowCompanyConfig, departmentId: string, agentId: string): string {
    return (
      findDepartment(cfg.departments, departmentId)?.agents.find((a) => a.id === agentId)?.name ??
      agentId
    )
  }

  /** 派下一個還沒驗的人；都驗完了回 false */
  private nextAcceptanceStep(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    join: DepartmentNode,
    round: AcceptanceRound,
    extraInputs: string[],
  ): boolean {
    const next = round.verifiers.find((v) => v.handoffId === null)
    if (!next) return false
    const reqHandoff = this.currentVersion(c)?.handoffId
    const reports = round.verifiers.flatMap((v) => (v.handoffId ? [v.handoffId] : []))
    this.createStep(c, {
      kind: 'acceptance',
      flowId: flow.id,
      nodeId: join.id,
      departmentId: next.departmentId,
      agentId: next.agentId,
      workItemId: null,
      inputHandoffIds: [
        ...(reqHandoff ? [reqHandoff] : []),
        ...(round.criteriaHandoffId ? [round.criteriaHandoffId] : []),
        ...reports,
        ...extraInputs,
      ],
    })
    void cfg
    return true
  }

  /** 提示裡的「整體驗收」段落：驗收條件編號、規則、能寫哪裡 */
  private acceptanceSection(c: FlowCase, cfg: FlowCompanyConfig, s: FlowStep): string[] {
    if (s.kind !== 'acceptance') return []
    const r = this.currentAcceptance(c)
    if (!r) return []
    const roles = this.fixRoles(cfg, c)
    const others = r.verifiers.filter((v) => v.agentId !== s.agentId)
    return [
      [
        `## 整體驗收（第 ${r.round} 輪）`,
        `- 你的工作目錄是主線工作樹 \`${this.o.git?.pathOf(null) ?? '/workspace'}\`（main，所有工作項目都合併了）。**不要改程式、不要 commit、不要切分支**；只能寫 \`verification/\` 底下（報告、腳本、截圖），交出後平台會 commit 進 main。寫到別的地方平台會還原並退回這次交付。`,
        '- 先跑**完整**的測試（專案的測試指令，例如 `npm test`）與建置（有的話），指令與結果寫在 `details.fullTest`（與 `details.build`）。',
        '- 下面每一個驗收條件都要在 `details.criteria` **出現剛好一次**（`id` 用下面的編號、`text` 照抄），`result` 只能是 `pass`／`fail`／`not-verifiable`；`howVerified` 寫怎麼驗的、`evidence` 寫證據。少一項、多一項、重複，平台都會退回請你重交。',
        `- **不過（fail）** 一定要寫 \`fixRole\`（交給哪個角色修）與 \`evidence\`；可以用的角色：${roles.map((x) => `\`${x}\``).join('、') || '（沒有）'}。平台會開修正工作項目給那個角色，照常開發 → 驗證 → 審查合併後再驗一次。`,
        '- **無法驗證（not-verifiable）**：真的沒辦法驗（要真的金流、真人判斷、你這個角色的工具做不到）才用，`howVerified` 寫為什麼；平台會把這些列給使用者，不算不過。不要因為麻煩就寫無法驗證。',
        '- 有任何一項不過、或完整測試／建置沒過：`details.verdict` 是 `fail`、`decision` 是 `reject`（rejectReason 寫哪幾項）；都沒有才是 `pass`。',
        ...(others.length > 0
          ? [
              `- 這一輪還有${others.map((v) => `「${this.agentName(cfg, v.departmentId, v.agentId)}」`).join('、')}一起驗（依序）；你驗你的工具做得到的，做不到的寫無法驗證，平台會把兩份報告合起來（有人說不過就是不過）。`,
            ]
          : []),
        '### 驗收條件',
        ...r.criteria.map((x) => `- \`${x.id}\`：${x.text}`),
      ].join('\n'),
    ]
  }

  /** 修正工作項目可以交給哪些角色：派工節點（開發）那個部門的角色，不含優化 */
  private fixRoles(cfg: FlowCompanyConfig, c: FlowCase): string[] {
    const dev = findDepartment(cfg.departments, this.devDepartmentId(cfg, c))
    const roles = (dev?.agents ?? []).flatMap((a) => a.workRoles ?? [])
    const usable = roles.filter((r) => r !== OPTIMIZATION_ROLE)
    return [...new Set(usable.length > 0 ? usable : [...knownWorkRoles(cfg.departments)])]
  }

  /** 驗證的人交出整體驗收報告：平台檢查每一項都有、彙整；都驗完就看過不過 */
  private onAcceptanceReport(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): void {
    const flow = step.flowId ? findFlow(cfg.flows, step.flowId) : undefined
    const node = flow && step.nodeId ? findNode(flow, step.nodeId) : undefined
    const round = this.currentAcceptance(c)
    step.status = 'done'
    if (!flow || node?.type !== 'department' || !round) return
    const who = this.agentName(cfg, step.departmentId, step.agentId ?? '')
    const details =
      d.formatId === ACCEPTANCE_FORMAT ? parseDetails('acceptance-report', d.details) : null
    const roles = new Set(this.fixRoles(cfg, c))
    const problems = details
      ? [
          ...checkDeliverableDetails(d, { baseline: this.baselineCtx(c) }).map((i) => i.message),
          ...checkAcceptanceCoverage(details, round.criteria, roles),
        ]
      : [
          d.formatId === ACCEPTANCE_FORMAT
            ? '整體驗收報告的 details 格式不對（要有 criteria、fullTest、verdict）'
            : `整體驗收要交「${ACCEPTANCE_FORMAT}」格式，收到的是「${d.formatId}」`,
        ]
    if (problems.length > 0 || !details) {
      // 少一項、多一項、角色不對：平台退回請同一個人重交（不用使用者處理）；太多次才找使用者
      return this.retryAcceptanceReport(
        c,
        cfg,
        step,
        run,
        flow,
        node,
        `平台檢查整體驗收報告不合格：${problems.join('；')}`,
      )
    }
    // 測試注入（沒開就什麼都不做）：第 1 輪第一份報告的一項改成不過
    const injected = this.applyAcceptanceFault(
      c,
      step,
      run,
      round,
      details,
      this.fixRoles(cfg, c)[0] ?? null,
    )
    const h = this.addHandoff(c, {
      kind: 'acceptance',
      from: this.stepParty(step),
      to: PLATFORM,
      ...this.fromDeliverable(
        injected ? { ...d, decision: 'reject', rejectReason: injected, details } : d,
      ),
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    const me = round.verifiers.find((v) => v.agentId === step.agentId && v.handoffId === null)
    if (me) me.handoffId = h.id
    // #101：沒過的測試都是基準就失敗的（或基準時測試就跑不起來）→ 不算這個案件造成的
    const testsOk = testsAcceptable(details.fullTest, this.baselineCtx(c))
    const knownOnly = testsOk && !details.fullTest.passed
    if (knownOnly) {
      this.note(
        c,
        'baseline.known-failures',
        c.baseline?.testsRunnable === false
          ? '整體驗收：完整測試沒過，但基準時測試就跑不起來，不算這個案件造成的（列在無法驗證）'
          : `整體驗收：完整測試有 ${details.fullTest.failingTests.length} 個沒過，都是基準就已經失敗的，不算這個案件造成的：${details.fullTest.failingTests.slice(0, 20).join('、')}`,
        { stepId: step.id, runId: run.id },
      )
    }
    round.fullTests.push({
      agentId: step.agentId ?? '',
      command: details.fullTest.command,
      passed: testsOk && (details.build?.passed ?? true),
      summary: [
        details.fullTest.summary,
        knownOnly ? '沒過的都是基準就已經失敗的（不算這個案件造成的）' : '',
        details.build ? `建置：${details.build.summary}` : '',
      ]
        .filter((x) => x !== '')
        .join('；'),
    })
    // 合併：有人說不過就是不過；有人說過、沒人說不過就是過；都驗不了才是無法驗證
    const rank = { fail: 2, pass: 1, 'not-verifiable': 0 } as const
    for (const x of details.criteria) {
      const text = round.criteria.find((k) => k.id === x.id)?.text ?? x.text
      const mine: AcceptanceCriterionResult = {
        id: x.id,
        text,
        result: x.result,
        evidence: x.evidence,
        howVerified: x.howVerified,
        fixRole: x.fixRole,
        fixHint: x.fixHint,
        by: [step.agentId ?? ''],
      }
      const cur = round.results.find((k) => k.id === x.id)
      if (!cur) round.results.push(mine)
      else if (rank[x.result] > rank[cur.result]) {
        Object.assign(cur, { ...mine, by: [...cur.by, ...mine.by] })
      } else cur.by.push(...mine.by)
    }
    // 完整測試沒過、又沒有哪一項不過：記成一個「完整測試」的不過項目，交給報告寫的角色
    if (!testsOk && !details.criteria.some((x) => x.result === 'fail')) {
      round.results.push({
        id: `full-test-${round.results.length + 1}`,
        text: `完整測試要全過（${details.fullTest.command}）`,
        result: 'fail',
        evidence:
          [
            details.fullTest.summary,
            this.baselineCtx(c)
              ? `基準沒有、現在沒過的測試：${newFailures(details.fullTest.failingTests, this.baselineCtx(c)!).slice(0, 20).join('、')}`
              : '',
          ]
            .filter((x) => x !== '')
            .join('；') || '完整測試沒過',
        howVerified: `在 main 執行 ${details.fullTest.command}`,
        fixRole: details.fullTest.fixRole,
        fixHint: '修到完整測試全過',
        by: [step.agentId ?? ''],
      })
    }
    const n = acceptanceCounts({ results: round.results })
    this.note(
      c,
      'acceptance.report',
      `「${who}」交出整體驗收報告：${details.criteria.filter((x) => x.result === 'pass').length} 項通過、${details.criteria.filter((x) => x.result === 'fail').length} 項不過、${details.criteria.filter((x) => x.result === 'not-verifiable').length} 項無法驗證；完整測試${details.fullTest.passed ? '通過' : knownOnly ? '沒過（都是基準就失敗的）' : '沒過'}`,
      { stepId: step.id, runId: run.id, handoffId: h.id },
    )
    if (this.nextAcceptanceStep(c, cfg, flow, node, round, [])) return
    round.finishedAt = this.iso()
    if (n.fail === 0) {
      round.status = 'passed'
      c.rejectCounts[ACCEPTANCE_KEY] = 0
      const sum = this.addAcceptanceSummary(c, cfg, node, round)
      this.note(
        c,
        'acceptance.passed',
        `整體驗收通過（第 ${round.round} 輪）：${n.pass} 項通過${n.notVerifiable > 0 ? `、${n.notVerifiable} 項無法驗證（完成報告會列給你）` : ''}`,
        { handoffId: sum.id },
      )
      this.afterAcceptance(c, cfg, flow, node, sum)
      return
    }
    round.status = 'failed'
    const sum = this.addAcceptanceSummary(c, cfg, node, round)
    const strikes = (c.rejectCounts[ACCEPTANCE_KEY] ?? 0) + 1
    c.rejectCounts[ACCEPTANCE_KEY] = strikes
    const failed = round.results.filter((x) => x.result === 'fail')
    this.note(
      c,
      'acceptance.failed',
      `整體驗收沒過（第 ${round.round} 輪，第 ${strikes} 次）：${failed.map((x) => `${x.id}「${x.text.slice(0, 60)}」`).join('、')}`,
      { handoffId: sum.id },
    )
    if (strikes >= this.o.settings.maxRejects) {
      // 照退件太多次的規則：第 N 次先停下來，專案經理找使用者
      c.rejectCounts[ACCEPTANCE_KEY] = 0
      this.openQuestion(c, cfg, {
        kind: 'acceptance',
        askedBy: this.ownerRef(cfg),
        via: null,
        text: `整體驗收已經 ${strikes} 輪沒過（這一輪不過的：${failed.map((x) => `${x.id} ${x.text.slice(0, 80)}：${x.evidence.slice(0, 120)}`).join('；')}）。要怎麼處理？可以選再修一輪、照現在的結果寫完成報告（沒過的項目會列出來），或寫文字指示（會交給修正的人）`,
        stepId: null,
        workItemId: null,
        note: ACCEPTANCE_KEY,
        choices: [
          { id: 'restart', label: '再修一輪（開修正工作項目，修好再驗一次）', agentId: null },
          {
            id: 'accept-anyway',
            label: '不修了，照現在的結果寫完成報告（沒過的項目會列出來）',
            agentId: null,
          },
          { id: 'instruct', label: '文字指示（寫在回答裡，會交給修正的人）', agentId: null },
        ],
      })
      return
    }
    this.createAcceptanceFixes(c, cfg, flow, round, [sum.id])
  }

  /** 整體驗收報告不算數（格式不合格、或驗的人動到 verification/ 以外）：退回請同一個人重交；太多次找使用者 */
  private retryAcceptanceReport(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    flow: FlowConfig,
    node: DepartmentNode,
    reason: string,
  ): void {
    const who = this.agentName(cfg, step.departmentId, step.agentId ?? '')
    step.status = 'done'
    const h = this.addHandoff(c, {
      kind: 'reject',
      from: PLATFORM,
      to: this.stepParty(step),
      decision: 'reject',
      done: '平台檢查整體驗收報告：不合格，請重交（已經驗過的不用重驗，補上缺的、改掉不對的）',
      rejectReason: reason,
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    const n = (c.rejectCounts[ACCEPTANCE_KEY] ?? 0) + 1
    c.rejectCounts[ACCEPTANCE_KEY] = n
    const again = this.createStep(c, {
      kind: 'acceptance',
      flowId: flow.id,
      nodeId: node.id,
      departmentId: step.departmentId,
      agentId: step.agentId,
      workItemId: null,
      inputHandoffIds: [...step.inputHandoffIds.filter((id) => id !== h.id), h.id],
    })
    this.note(
      c,
      'acceptance.invalid',
      `「${who}」的整體驗收報告退回重交（第 ${n} 次）：${reason}`,
      {
        stepId: again.id,
        runId: run.id,
        handoffId: h.id,
      },
    )
    if (n < this.o.settings.maxRejects) return
    c.rejectCounts[ACCEPTANCE_KEY] = 0
    again.status = 'held'
    this.openQuestion(c, cfg, {
      kind: 'acceptance',
      askedBy: this.ownerRef(cfg),
      via: null,
      text: `整體驗收報告已經 ${n} 次不合格（最後一次：${reason}）。要怎麼處理？可以選用新對話重做，或寫文字指示交給「${who}」`,
      stepId: again.id,
      workItemId: null,
      note: ACCEPTANCE_KEY,
      choices: [
        { id: 'restart', label: '用新的對話重做', agentId: null },
        { id: 'instruct', label: '文字指示（寫在回答裡）', agentId: null },
      ],
    })
  }

  /** 平台彙整一輪整體驗收的結果（給完成報告、文件、修正的人看） */
  private addAcceptanceSummary(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    join: DepartmentNode,
    round: AcceptanceRound,
  ): Handoff {
    const n = acceptanceCounts(round)
    const h = this.addHandoff(c, {
      kind: 'acceptance',
      from: PLATFORM,
      to: this.ownerParty(cfg),
      decision: round.status === 'failed' ? 'reject' : 'pass',
      done: describeAcceptance(round).split('\n')[0] ?? '',
      missing: n.notVerifiable > 0 ? `${n.notVerifiable} 項無法驗證，請使用者自己確認` : '沒有',
      notes: `平台彙整「${this.deptName(cfg, join.department)}」的整體驗收報告（${round.verifiers.map((v) => this.agentName(cfg, v.departmentId, v.agentId)).join('、')}）`,
      sections: [
        {
          title: '每項驗收條件的結果',
          body: round.results
            .map(
              (x) =>
                `- ${x.id}【${{ pass: '通過', fail: '不過', 'not-verifiable': '無法驗證' }[x.result]}】${x.text}｜怎麼驗：${x.howVerified}${x.evidence ? `｜證據：${x.evidence}` : ''}${x.result === 'fail' ? `｜交給：${x.fixRole ?? '?'}` : ''}`,
            )
            .join('\n'),
        },
        {
          title: '完整測試',
          body:
            round.fullTests
              .map(
                (t) =>
                  `- ${t.agentId}：${t.command} → ${t.passed ? '通過' : '沒過'}${t.summary ? `（${t.summary}）` : ''}`,
              )
              .join('\n') || '（沒有）',
        },
      ],
      attachments: round.verifiers.flatMap((v) =>
        v.handoffId
          ? [{ kind: 'handoff' as const, ref: v.handoffId, label: `${v.agentId} 的整體驗收報告` }]
          : [],
      ),
    })
    round.summaryHandoffId = h.id
    return h
  }

  /** 不過的項目照角色各開一個修正工作項目（照常開發 → 驗證 → 審查；都合併後平台再驗一次） */
  private createAcceptanceFixes(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    round: AcceptanceRound,
    inputs: string[],
  ): void {
    const st = splitTarget(flow)
    const failed = round.results.filter((x) => x.result === 'fail')
    if (!st || failed.length === 0) return
    const fallback = st.target.defaultRole ?? this.fixRoles(cfg, c)[0] ?? null
    const byRole = new Map<string, AcceptanceCriterionResult[]>()
    for (const x of failed) {
      const role = x.fixRole ?? fallback ?? ''
      byRole.set(role, [...(byRole.get(role) ?? []), x])
    }
    for (const [role, list] of byRole) {
      const item = this.addWorkItem(
        c,
        {
          id: this.uniqueWorkItemId(c, `wi-${c.workItems.length + 1}`),
          title:
            `整體驗收修正（第 ${round.round} 輪）：${list.map((x) => x.id).join('、')} ${list[0]!.text}`.slice(
              0,
              200,
            ),
          doneWhen: list
            .map((x) => `${x.id}「${x.text}」要通過`)
            .join('；')
            .slice(0, 4000),
        },
        false,
        'acceptance',
      )
      item.role = role || null
      item.covers = list.map((x) => x.id)
      round.fixWorkItemIds.push(item.id)
      const wo = this.addHandoff(c, {
        kind: 'work-order',
        from: PLATFORM,
        to: this.nodeParty(st.target),
        done: `工作單：${item.title}`,
        sections: [
          { title: '做什麼', body: `修好整體驗收（第 ${round.round} 輪）不過的項目` },
          { title: '交給誰', body: this.describeAssignee(cfg, st.target, item) },
          { title: '什麼時候算做完', body: item.doneWhen },
          {
            title: '不過的項目（驗收的人看到的）',
            body: list
              .map(
                (x) =>
                  `- ${x.id}：${x.text}\n  怎麼驗：${x.howVerified}\n  看到：${x.evidence || '（沒寫）'}${x.fixHint ? `\n  建議：${x.fixHint}` : ''}`,
              )
              .join('\n'),
          },
        ],
        workItemId: item.id,
        attachments: round.summaryHandoffId
          ? [{ kind: 'handoff', ref: round.summaryHandoffId, label: '整體驗收結果' }]
          : [],
      })
      this.createStep(c, {
        kind: 'main',
        flowId: flow.id,
        node: st.target,
        workItemId: item.id,
        inputHandoffIds: [...inputs, wo.id],
      })
      this.note(
        c,
        'acceptance.fix-created',
        `平台開修正工作項目「${item.title}」（${item.id}）給角色「${role || '（預設）'}」：照常開發 → 驗證 → 審查，合併後再整體驗收一次`,
        { handoffId: wo.id },
      )
    }
  }

  /** 整體驗收好幾輪沒過，使用者回答了：再修一輪（或文字指示），或照現在的結果寫完成報告 */
  private afterAcceptanceAnswer(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    choice: QuestionChoice | undefined,
    answer: Handoff,
  ): void {
    const flow = findFlow(cfg.flows, c.flowId)
    const join = flow ? joinNode(flow) : undefined
    const round = c.acceptanceRounds.filter((r) => r.status === 'failed').at(-1)
    if (!flow || !join || !round) return
    if (choice?.id === 'accept-anyway') {
      round.status = 'accepted'
      const sum = c.handoffs.find((h) => h.id === round.summaryHandoffId) ?? answer
      this.note(
        c,
        'acceptance.accepted',
        `你決定不再修：照整體驗收第 ${round.round} 輪的結果寫完成報告（沒過的項目會列出來）`,
        { handoffId: answer.id },
      )
      this.afterAcceptance(c, cfg, flow, join, sum, [answer.id])
      return
    }
    this.createAcceptanceFixes(c, cfg, flow, round, [
      ...(round.summaryHandoffId ? [round.summaryHandoffId] : []),
      answer.id,
    ])
  }

  /** 整體驗收結束（通過、略過、或使用者決定不修）：交給匯合節點的下一關（完成報告） */
  private afterAcceptance(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    join: DepartmentNode,
    summary: Handoff | null,
    extraInputs: string[] = [],
  ): void {
    const items = c.workItems.filter((w) => w.status !== 'cancelled')
    const inputs = [
      ...items
        .map(
          (w) =>
            c.handoffs
              .filter(
                (h) => h.kind === 'handoff' && h.to.nodeId === join.id && h.workItemId === w.id,
              )
              .at(-1)?.id,
        )
        .filter((x): x is string => typeof x === 'string'),
      ...(summary ? [summary.id] : []),
      ...extraInputs,
    ]
    const what = `所有工作項目都完成${summary ? '、整體驗收結束' : ''}`
    const direct = outEdges(flow, join.id, 'handoff')
      .map((e) => findNode(flow, e.to))
      .find((t) => t?.type === 'end')
    if (direct?.type === 'end' && summary) return this.reachEnd(c, cfg, flow, direct, summary)
    // #96：文件部門先寫最終交接文件，再交給完成報告
    this.finalDocsThenProceed(c, cfg, flow, join, inputs, what)
  }

  /** 最近一輪有結果的整體驗收的白話摘要（沒有驗收過回 null） */
  private acceptanceSummary(c: FlowCase): string | null {
    const r = c.acceptanceRounds
      .filter((x) => x.status === 'passed' || x.status === 'accepted')
      .at(-1)
    return r ? describeAcceptance(r).slice(0, 8000) : null
  }

  /* ───────── #101 接手現有專案：基準、現有專案的規則、優化案件 ───────── */

  /** 平台檢查交付用的基準：跑完了才有；沒有基準回 null（測試沒過就是沒過） */
  private baselineCtx(c: FlowCase): BaselineContext | null {
    const b = c.baseline
    return b && b.status === 'done'
      ? { testsRunnable: b.testsRunnable, failingTests: b.failingTests }
      : null
  }

  /** 誰跑基準：整體驗收節點指定的人（測試工程師）；沒有那個節點就找會驗證、不用畫面的 agent */
  private baselineVerifier(
    c: FlowCase,
    cfg: FlowCompanyConfig,
  ): { departmentId: string; agentId: string } | null {
    for (const flow of cfg.flows.flows) {
      for (const n of flow.nodes) {
        if (n.type !== 'department' || !n.acceptance) continue
        const v = this.acceptanceVerifiers({ ...c, needsUi: false }, cfg, n)[0]
        if (v) return v
      }
    }
    for (const d of cfg.departments.departments) {
      const a = d.agents.find((x) => !x.requiresUi && (x.verifiesRoles ?? []).length > 0)
      if (a) return { departmentId: d.id, agentId: a.id }
    }
    return null
  }

  /** 開案時工作區已經有專案：排一次基準（測試工程師在主線工作樹跑專案既有的安裝、測試、建置、檢查） */
  private async startBaseline(c: FlowCase, cfg: FlowCompanyConfig): Promise<void> {
    const who = this.baselineVerifier(c, cfg)
    let commit: string | null
    try {
      commit = (await this.o.git?.captureState?.(c.companyId, null))?.head ?? null
    } catch {
      commit = null
    }
    c.baseline = {
      status: 'running',
      commit,
      stepId: null,
      handoffId: null,
      commands: [],
      testsRunnable: false,
      failingTests: [],
      notVerifiable: [],
      stack: '',
      note: '',
      notifiedUser: false,
      startedAt: this.iso(),
      finishedAt: null,
    }
    if (!who) {
      this.finishBaselineWithout(c, 'skipped', '公司裡沒有可以跑基準的驗證 agent')
      return
    }
    const h = this.addHandoff(c, {
      kind: 'notify',
      from: PLATFORM,
      to: this.deptParty(who.departmentId, who.agentId, null),
      done: '基準：公司工作區已經有專案。開發開始前請在 main 上跑專案既有的安裝、測試、建置、檢查，交出基準報告',
      notes:
        '之後的驗證與整體驗收都拿這份基準來比：基準就失敗的測試不算在這個案件上，新的失敗才算。所以失敗的測試名稱要寫完整',
    })
    const step = this.createStep(c, {
      kind: 'baseline',
      flowId: null,
      nodeId: null,
      departmentId: who.departmentId,
      agentId: who.agentId,
      workItemId: null,
      inputHandoffIds: [h.id],
    })
    c.baseline.stepId = step.id
    this.note(
      c,
      'baseline.started',
      `公司工作區已經有專案（接手現有專案）：先由「${this.agentName(cfg, who.departmentId, who.agentId)}」在 main${commit ? `（${commit.slice(0, 7)}）` : ''} 跑一次基準；架構師與所有工作項目等基準跑完才開始`,
      { stepId: step.id, handoffId: h.id },
    )
  }

  /** 基準沒有跑、或跑不出結果：記下來，案件照常繼續（沒有基準可以比） */
  private finishBaselineWithout(
    c: FlowCase,
    status: 'skipped' | 'failed',
    reason: string,
    refs: { stepId?: string | null; runId?: string | null } = {},
  ): void {
    if (!c.baseline) return
    c.baseline.status = status
    c.baseline.note = reason.slice(0, 4000)
    c.baseline.finishedAt = this.iso()
    this.note(
      c,
      status === 'skipped' ? 'baseline.skipped' : 'baseline.failed',
      `${reason}。案件照常繼續，但沒有基準可以比：之後測試沒過都算在這個案件上`,
      refs,
    )
  }

  /** 測試工程師交出基準報告：平台檢查格式、記在案件上；有無法驗證的東西就告訴使用者 */
  private onBaselineReport(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): void {
    step.status = 'done'
    if (!c.baseline || c.baseline.status !== 'running') return
    const who = this.agentName(cfg, step.departmentId, step.agentId ?? '')
    const details =
      d.formatId === BASELINE_FORMAT && d.decision === 'pass'
        ? parseDetails('baseline-report', d.details)
        : null
    const problems = details
      ? checkDeliverableDetails(d).map((i) => i.message)
      : [
          d.decision !== 'pass'
            ? `基準只是記錄現況，不能退件或跳過：專案跑不起來也要交 pass，把跑不起來的原因寫在 commands 與 notVerifiable（你交的是 ${d.decision}：${d.rejectReason ?? d.done}）`
            : d.formatId === BASELINE_FORMAT
              ? '基準報告的 details 格式不對（要有 reportPath、commands）'
              : `基準要交「${BASELINE_FORMAT}」格式，收到的是「${d.formatId}」`,
        ]
    if (problems.length > 0 || !details) {
      const reason = `平台檢查基準報告不合格：${problems.join('；')}`
      const h = this.addHandoff(c, {
        kind: 'reject',
        from: PLATFORM,
        to: this.stepParty(step),
        decision: 'reject',
        done: '平台檢查基準報告：不合格，請重交（已經跑過的不用重跑，補上缺的、改掉不對的）',
        rejectReason: reason,
        runId: run.id,
        attachments: [this.runAttachment(run)],
      })
      const tries = c.steps.filter((s) => s.kind === 'baseline').length
      if (tries > BASELINE_MAX_RETRIES) {
        this.finishBaselineWithout(c, 'failed', `基準報告 ${tries} 次都不合格（${reason}）`, {
          stepId: step.id,
          runId: run.id,
        })
        return
      }
      const again = this.createStep(c, {
        kind: 'baseline',
        flowId: null,
        nodeId: null,
        departmentId: step.departmentId,
        agentId: step.agentId,
        workItemId: null,
        inputHandoffIds: [...step.inputHandoffIds.filter((id) => id !== h.id), h.id],
      })
      c.baseline.stepId = again.id
      this.note(
        c,
        'baseline.report-rejected',
        `「${who}」的基準報告不合格，平台請它重交：${reason}`,
        {
          stepId: step.id,
          runId: run.id,
          handoffId: h.id,
        },
      )
      return
    }
    const sum = summarizeBaseline(details)
    const h = this.addHandoff(c, {
      kind: 'handoff',
      from: this.stepParty(step),
      to: PLATFORM,
      ...this.fromDeliverable(d),
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    Object.assign(c.baseline, {
      status: 'done',
      handoffId: h.id,
      stepId: step.id,
      commands: details.commands,
      testsRunnable: sum.testsRunnable,
      failingTests: sum.failingTests,
      notVerifiable: sum.notVerifiable,
      stack: details.stack,
      finishedAt: this.iso(),
    })
    this.copyToDocs(c, cfg, h)
    this.note(
      c,
      'baseline.done',
      `「${who}」跑完基準：${details.commands.map((x) => `${x.kind} ${x.result}`).join('、')}；基準就失敗的測試 ${sum.failingTests.length} 個（不算在這個案件上）${sum.testsRunnable ? '' : '；測試在這個環境跑不起來'}${sum.notVerifiable.length > 0 ? `；無法驗證 ${sum.notVerifiable.length} 項` : ''}`,
      { stepId: step.id, runId: run.id, handoffId: h.id },
    )
    // 沒辦法驗證的東西要讓使用者知道：架構核准關卡還沒開就寫在那裡；已經開著就補上；都過了就另外通知一次
    if (sum.notVerifiable.length > 0) {
      const openGate = c.gates.find(
        (g) => g.status === 'open' && (g.kind === 'architecture' || g.kind === 'plan'),
      )
      const decided = c.gates.some(
        (g) => (g.kind === 'architecture' || g.kind === 'plan') && g.status === 'approved',
      )
      if (openGate) {
        openGate.detail = [openGate.detail ?? '', ...this.gateBaselineLines(c)]
          .filter((x) => x !== '')
          .join('\n')
          .slice(0, 8000)
        c.baseline.notifiedUser = true
      } else if (decided) {
        const n = this.addHandoff(c, {
          kind: 'notify',
          from: this.ownerParty(cfg),
          to: USER,
          done: `基準跑完了，有 ${sum.notVerifiable.length} 項在這個環境沒辦法驗證，這個案件只能驗證跑得起來的部分`,
          notes: sum.notVerifiable.map((x) => `- ${x}`).join('\n'),
        })
        c.baseline.notifiedUser = true
        this.note(
          c,
          'baseline.not-verifiable',
          `通知使用者：有 ${sum.notVerifiable.length} 項在這個環境沒辦法驗證（${sum.notVerifiable.slice(0, 5).join('；')}）`,
          { handoffId: n.id },
        )
      }
    }
  }

  /** 架構核准關卡給使用者看的基準（跑完了才有） */
  private gateBaselineLines(c: FlowCase): string[] {
    const b = c.baseline
    const out: string[] = []
    if (c.kind === 'optimize' && c.goals) {
      out.push(
        `案件種類：優化案件（目標：${c.goals.text.slice(0, 500)}${c.goals.scopes.length > 0 ? `；範圍：${c.goals.scopes.map((x) => OPTIMIZE_GOAL_SCOPE_NAMES[x]).join('、')}` : ''}）`,
      )
    }
    if (!b) return out
    if (b.status === 'done') {
      out.push('基準（開工前在原本的程式上跑的結果）：', describeBaseline(b))
      if (b.notVerifiable.length > 0) {
        out.push('注意：上面「沒辦法驗證」的部分這個案件驗不到，要你自己確認；其他的照常驗證。')
      }
    } else if (b.status === 'failed' || b.status === 'skipped') {
      out.push(`基準沒有結果（${b.note}）：之後測試沒過都會算在這個案件上。`)
    }
    return out
  }

  /** 完成報告附的段落：基準、優化前後對照表 */
  private reportExtraSections(c: FlowCase): Array<{ title: string; body: string }> {
    const out: Array<{ title: string; body: string }> = []
    if (c.baseline?.status === 'done') {
      out.push({ title: '基準（開工前）', body: describeBaseline(c.baseline).slice(0, 8000) })
    }
    const table = this.optimizationTable(c)
    if (table) out.push({ title: '優化前後', body: table })
    return out
  }

  /** 已經合併的優化工作項目的優化前後對照表（markdown 表格）；沒有數據回 null */
  private optimizationTable(c: FlowCase): string | null {
    const rows: string[] = []
    for (const w of c.workItems) {
      if (w.role !== OPTIMIZATION_ROLE || w.status !== 'done' || !w.optimization) continue
      for (const m of w.optimization.metrics) {
        const diff = m.after - m.before
        const pct =
          m.before !== 0 ? `${diff > 0 ? '+' : ''}${((diff / m.before) * 100).toFixed(1)}%` : '—'
        rows.push(
          `| ${w.id} | ${m.name.replace(/\|/g, '／')} | ${m.before} ${m.unit} | ${m.after} ${m.unit} | ${pct} | ${m.betterWhen === 'lower' ? '越小越好' : '越大越好'} |`,
        )
      }
    }
    if (rows.length === 0) return null
    return [
      '| 工作項目 | 量什麼 | 優化前 | 優化後 | 變化 | 方向 |',
      '| --- | --- | --- | --- | --- | --- |',
      ...rows,
    ]
      .join('\n')
      .slice(0, 8000)
  }

  /** 需求文件與架構文件寫的「可以量的目標」（整體優化要不要排看這個） */
  private measurableTargets(c: FlowCase): string[] {
    const cur = this.currentVersion(c)
    const rh = cur ? c.handoffs.find((x) => x.id === cur.handoffId) : undefined
    const req = rh ? parseDetails('requirements-doc', rh.details) : null
    const ah = c.handoffs.find((h) => h.id === c.approvedPlanHandoffId)
    const arch = ah ? parseDetails('architecture-doc', ah.details) : null
    return [
      ...(req?.measurableTargets ?? []),
      ...(arch?.nonFunctional ?? []).map((x) => `${x.target}（${x.measure}）`),
    ]
  }

  /** 優化案件的排程：以優化（與補測試）為主、優化工作項目不超過上限、會改變行為的要寫明 */
  private optimizeScheduleProblems(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    d: Pick<Deliverable, 'workItems'>,
  ): string[] {
    if (c.kind !== 'optimize') return []
    const out: string[] = []
    const opt = d.workItems.filter((w) => w.role === OPTIMIZATION_ROLE)
    const tests = d.workItems.filter((w) => w.role === 'test')
    if (opt.length + tests.length === 0) {
      out.push(
        '這是優化案件：排程至少要有一個 role 是 optimization 的工作項目（目標是補測試時可以是 test）',
      )
    }
    const cap = this.optimizationCap(c)
    if (opt.length > cap) {
      out.push(
        `優化工作項目有 ${opt.length} 個，超過這個案件的上限 ${cap} 個：合併相近的、或只留最重要的`,
      )
    }
    const devRoles = new Set(this.fixRoles(cfg, c))
    for (const w of d.workItems) {
      if (!w.role || !devRoles.has(w.role)) continue
      if ((w.behaviourChange ?? '').trim() === '') {
        out.push(
          `工作項目「${w.title}」的角色是 ${w.role}：優化案件裡不改變行為的工作要交給 optimization（或 test）；真的會改變行為才用 ${w.role}，而且要在 behaviourChange 寫清楚改了什麼`,
        )
      }
    }
    return out
  }

  /**
   * 平台照這個案件的規則再檢查一次交付（runner 不知道案件的基準與種類）：
   * 驗證報告、優化報告的測試結果跟基準比；優化案件的需求文件要有可以量的目標、最多問一題。
   * 不合格就帶著原因請同一個人重交（跟交付格式不對一樣：自動一次，再不對才找使用者）。回 true = 已經處理
   */
  private rejectForCaseRules(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): boolean {
    if (step.kind !== 'main' || !isOpen(c)) return false
    const problems: string[] = []
    if (
      step.workItemId &&
      d.decision !== 'question' &&
      (d.formatId === 'verification-report' || d.formatId === 'optimization-report')
    ) {
      problems.push(
        ...checkDeliverableDetails(d, { baseline: this.baselineCtx(c) }).map((i) => i.message),
      )
    }
    if (c.kind === 'optimize' && d.formatId === 'requirements-doc') {
      const dept = findDepartment(cfg.departments, step.departmentId)
      const r = d.decision === 'pass' ? parseDetails('requirements-doc', d.details) : null
      if (r && r.measurableTargets.length === 0) {
        problems.push(
          '這是優化案件：需求文件要把使用者的目標變成可以量的目標，寫在 details.measurableTargets（量什麼、目標數字或「比基準好多少」、怎麼量），而且每一項都要在 acceptance 裡有對應的驗收條件',
        )
      }
      const asked = c.questions.filter(
        (q) => q.kind === 'agent' && q.askedBy.departmentId === step.departmentId,
      ).length
      if (d.decision === 'question' && asked >= 1 && dept?.permissions.maintainsRequirements) {
        problems.push(
          '優化案件最多問使用者一題，你已經問過了：其他不確定的自己選保守的做法（不改變行為、範圍小的那一個），寫在 details.chosenForUser，然後交出需求文件',
        )
      }
    }
    if (problems.length === 0) {
      // 沒過的測試都是基準就失敗的：記一筆，讓人看得出為什麼測試沒全過還放行
      const ctx = this.baselineCtx(c)
      const v =
        d.formatId === 'verification-report' ? parseDetails('verification-report', d.details) : null
      if (ctx && v && d.decision === 'pass' && !v.automatedTests.passed) {
        this.note(
          c,
          'baseline.known-failures',
          ctx.testsRunnable
            ? `${this.itemLabel(c, step.workItemId)}驗證通過：${v.automatedTests.failingTests.length} 個沒過的測試都是基準就已經失敗的，不算這個工作項目造成的`
            : `${this.itemLabel(c, step.workItemId)}驗證通過：基準時測試就跑不起來，測試結果不算在這個工作項目上`,
          { stepId: step.id, runId: run.id },
        )
      }
      return false
    }
    const reason = `平台照案件的規則檢查這份交付，不合格：${problems.join('；')}`
    if (step.formatRetries >= 1) {
      this.onFailure(c, cfg, step, run, reason)
      return true
    }
    step.formatRetries += 1
    const h = this.addHandoff(c, {
      kind: 'reject',
      from: PLATFORM,
      to: this.stepParty(step),
      decision: 'reject',
      done: '平台檢查你上一次的交付，不合格；請照原因修正後重新交出（已經做好的工作不用重做）',
      rejectReason: reason.slice(0, 4000),
      workItemId: step.workItemId,
      runId: run.id,
      attachments: [this.runAttachment(run)],
    })
    step.inputHandoffIds.push(h.id)
    step.status = 'pending'
    step.updatedAt = this.iso()
    this.note(
      c,
      'step.case-rule-retry',
      `「${this.deptName(cfg, step.departmentId)}」的交付不合這個案件的規則，平台請它重交一次：${reason.slice(0, 300)}`,
      { stepId: step.id, runId: run.id, handoffId: h.id },
    )
    return true
  }

  /** 工作內容裡跟「現有專案」「優化案件」「基準」有關的段落 */
  private caseKindSections(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    dept: DepartmentConfig,
    s: FlowStep,
    formatId: string,
  ): string[] {
    const out: string[] = []
    const ws = this.o.git?.pathOf(null) ?? '/workspace'
    if (s.kind === 'baseline') {
      return [
        [
          '## 基準（接手現有專案）',
          `- 你的工作目錄是主線工作樹 \`${ws}\`（main）。**不要改程式、不要修測試、不要 commit、不要切分支**；只能寫 \`verification/\` 底下（報告寫在 \`verification/baseline.md\`，\`details.reportPath\` 寫這個路徑）。`,
          '- 先看專案怎麼裝、怎麼跑：`package.json` 的 scripts、鎖定檔（有 `package-lock.json` 用 `npm ci`）、README、CI 設定檔。**照專案原本的指令**，不要自己發明、不要升級套件。',
          ...baselineEnvLines(cfg.company.envs ?? []),
          '- 依序跑：安裝 → 測試 → 建置（有的話）→ 程式檢查 lint／typecheck（有的話）。每個指令在 `details.commands` 寫一筆：`kind`（install／test／build／lint／other）、實際的 `command`、`result`（pass／fail／not-runnable／not-present）、`durationSeconds`、`summary`。install 與 test 一定要有一筆（專案沒有就寫 not-present）。',
          '- 測試有失敗：`result` 寫 fail，**把每個失敗的測試名稱完整寫在那一筆的 `failingTests`**（測試檔＋測試名稱，照測試工具印出來的寫）。之後平台用這份清單分辨「原本就失敗」與「這個案件弄壞的」，寫漏了、寫錯了，別人會被冤枉或壞掉的測試會被放過。',
          '- 這個環境跑不起來的（工作內容最後「這家公司的環境」寫**沒有**的東西、要私有套件庫的帳號、要別的作業系統…）：`result` 寫 not-runnable、`summary` 寫缺什麼，並在 `details.notVerifiable` 寫清楚哪些東西因此沒辦法驗證。**不要為了讓它跑起來去改專案或裝大型的東西**；能跑的部分照常跑。',
          '- `details.stack` 用一句話寫專案用什麼（語言、框架、測試工具）。',
          '- 基準只是記錄現況：不管結果好壞 `decision` 都是 pass。失敗的測試、跑不起來的東西不用你修。',
        ].join('\n'),
      ]
    }
    if (s.kind !== 'main' && s.kind !== 'acceptance' && s.kind !== 'copy') return out
    const onItem = s.kind === 'main' && !!s.workItemId
    const canMerge = dept.permissions.canMerge
    if (c.kind === 'optimize' && c.goals) {
      const goal = `優化目標：${c.goals.text}${c.goals.scopes.length > 0 ? `\n範圍：${c.goals.scopes.map((x) => OPTIMIZE_GOAL_SCOPE_NAMES[x]).join('、')}` : ''}`
      const lines = [`## 這是${CASE_KIND_NAMES[c.kind]}案件（不是做新功能）`, goal]
      if (formatId === 'requirements-doc') {
        lines.push(
          '- 把目標變成**可以量的驗收條件**：量什麼、目標數字（或「比基準好多少」）、怎麼量；同時寫在 `details.measurableTargets`（平台會檢查，沒有會退回）。',
          '- 一定要有一項驗收條件是「既有的測試結果不能比基準差」（基準就失敗的不算）。',
          '- **最多問使用者一題**（真的會影響方向的那一題）；其他不確定的自己選保守的做法（不改變行為、範圍小的），寫在 `details.chosenForUser`。',
          '- `outOfScope` 寫明：不加新功能、不改變對外行為（除非目標本身就是要改）。',
        )
      } else if (formatId === 'architecture-doc') {
        lines.push(
          '- 架構文件寫的是**現況分析＋優化計畫**：現在的結構與慢／亂／重的地方在哪（熱點，附你怎麼看出來的）、每個熱點打算怎麼改、**怎麼量**（寫在 `details.nonFunctional`：目標與量法）、不動哪些地方。',
          '- 不要重新設計整個系統；模組與介面照現有的寫（`modules`、`interfaces` 寫現況），只標出要動的。',
        )
      } else if (formatId === 'schedule') {
        lines.push(
          `- 工作項目**以 \`role: optimization\` 為主**（每一項寫 \`optimization.target\`、\`scope\`）；最多 ${this.optimizationCap(c)} 個優化工作項目。目標是補測試時排 \`role: test\`。`,
          '- `db`／`backend`／`frontend` 的工作項目**只有在會改變行為時**才排，而且要在那一項的 `behaviourChange` 寫清楚改了什麼（沒寫平台會退回）；不改變行為的一律交給 optimization。',
          '- 每個優化工作項目的 `doneWhen` 寫量什麼、目標數字、怎麼量。',
        )
      } else if (onItem && canMerge) {
        lines.push('- 優化工作項目：數據沒有改善就不合併；跟優化目標無關的改動請退回。')
      } else if (!onItem && s.kind !== 'acceptance') {
        const table = this.optimizationTable(c)
        if (table) {
          lines.push(
            '- 完成報告與最終文件要有**優化前後對照表**（平台照優化工程師交的數據整理的，照抄，不要改數字）：',
            table,
          )
        }
      }
      out.push(lines.join('\n'))
    }
    if (c.existingProject) {
      const lines: string[] = []
      if (formatId === 'architecture-doc' || formatId === 'plan') {
        lines.push(
          '## 現有專案（公司工作區已經有程式，不是從零開始）',
          `- **先讀現有的程式**（\`${ws}\`）：目錄結構、\`package.json\` 的 scripts 與相依套件、用的框架與版本、測試怎麼寫怎麼跑、命名與排版的慣例、README 與既有文件。`,
          '- 架構文件不要從頭設計：`overview` 先寫「**現況**」（現在怎麼分、資料怎麼流），再寫「**這次要改哪裡、不改哪裡**」（要動的模組與檔案、明確不動的部分與原因）。`modules` 寫現有的模組（標出這次會動的），新增的另外列。',
          '- `details.commands`（install／test／build／start／port）與 `details.layout` **照專案現在的樣子抄**（下面的基準有實際跑過的指令），不要自己發明、不要換工具；專案真的沒有安裝步驟（基準的 install 是 not-present），`install` 寫 `null`。',
          '- 尊重現有的慣例：沿用現有的框架、測試工具、資料夾配置與寫法；真的要換，寫在 `techChoices` 並說明為什麼值得。',
          '- 不要安排「順便」升級套件、重排版、搬檔案——除非那就是這次的需求。',
        )
      } else if (formatId === 'schedule') {
        lines.push(
          '## 現有專案',
          '- 每個工作項目的 `doneWhen` 要寫出**會動到哪些現有的模組或檔案**（照架構文件「這次要改哪裡」）。',
          '- **不要讓兩個可以同時開工的工作項目改同一個檔案**：會撞到的用 `dependsOn` 排成先後。',
          '- 不用排專案骨架；不要排「整理程式碼」「升級套件」這種需求沒有要的工作項目。',
        )
      } else if (onItem && canMerge) {
        lines.push(
          '## 現有專案',
          '- **跟這個工作項目無關的改動要退回**（must-fix）：重排版別的檔案、順手改名、沒有交代的套件升級、動到工作項目沒提的模組。',
          '- 新的程式有沒有照現有的寫法與慣例（命名、錯誤處理、測試的寫法）。',
        )
      } else if (onItem && (formatId === 'change-note' || formatId === 'optimization-report')) {
        lines.push(
          '## 現有專案',
          '- 先看你要改的檔案附近怎麼寫，**照現有的風格**（命名、縮排、匯入方式、錯誤處理、測試的寫法）。',
          '- **只改工作項目要你改的地方**：不要重排版、不要順手整理無關的檔案（diff 會變得沒辦法審查，審查會退回）。',
          '- **不要升級或更換套件**，除非工作單寫明要；要加新套件照部門規則。',
          '- 專案既有的測試原本過的要繼續過；原本就失敗的（下面基準列的）不用你修，也不要為了讓它過去改測試。',
        )
      }
      const b = c.baseline
      if (b?.status === 'done') {
        const head =
          lines.length > 0 ? '### 基準' : '## 基準（開工前在 main 上跑專案既有測試的結果）'
        lines.push(head, describeBaseline(b))
        if (formatId === 'verification-report' || s.kind === 'acceptance') {
          lines.push(
            b.testsRunnable
              ? `- 跑**完整**的既有測試，跟上面的基準比。測試沒有全過時：\`passed\` 寫 false，並在 ${s.kind === 'acceptance' ? '`details.fullTest.failingTests`' : '`details.automatedTests.failingTests`'} **列出每一個沒過的測試名稱**（寫法跟基準一樣）。`
              : '- 基準時測試在這個環境就跑不起來：照樣試一次；還是跑不起來就 `passed` 寫 false、`failingTests` 寫一筆說明原因，平台不會把它算在這個案件上（會列成無法驗證）。',
            '- **基準就已經失敗的測試不算這個案件造成的**：沒過的都在基準的清單裡、其他都過，就交 pass（notes 寫明哪些是原本就失敗的）。',
            '- **基準是過的、現在沒過 = 這個案件弄壞的**：一定要退件（reject），寫出是哪幾個測試。平台會照清單比對，判斷錯了會退回請你重交。',
          )
        } else if (formatId === 'optimization-report') {
          lines.push(
            '- 你交的 `details.tests`：既有測試原本過的都要過。有沒過的要列在 `details.tests.failingTests`；只有「都在基準的失敗清單裡」平台才收。',
          )
        }
      } else if (b && (b.status === 'failed' || b.status === 'skipped') && lines.length > 0) {
        lines.push(`### 基準\n沒有基準（${b.note}）：測試沒過都算在這個案件上。`)
      }
      if (lines.length > 0) out.push(lines.join('\n'))
    }
    return out
  }

  /* ───────── #100 推回 GitHub：把 PR 記在案件上 ───────── */

  /** 平台把分支推上去、開了 PR：記在案件上、寫時間軸（網頁與 SSE 會更新） */
  recordPullRequest(caseId: string, pr: CasePullRequest, message: string): Promise<FlowCase> {
    return this.serial(async () => {
      const c = this.getCase(caseId)
      c.pullRequest = pr
      this.note(c, 'pr.pushed', message)
      this.touch(c)
      return c
    })
  }

  /** 平台做的事記一筆在案件時間軸（推回被擋下、失敗） */
  noteExternal(caseId: string, type: string, message: string): Promise<FlowCase> {
    return this.serial(async () => {
      const c = this.getCase(caseId)
      this.note(c, type, message)
      this.touch(c)
      return c
    })
  }

  /* ───────── 派工作 ───────── */

  private async dispatchPending(): Promise<void> {
    for (const c of this.cases.values()) {
      if (c.status === 'cancelled') continue
      const waitingDocs = c.steps.some((s) => s.status === 'waiting_handoff' && this.isFinalDocs(s))
      if (!waitingDocs && !c.steps.some((s) => s.status === 'pending')) continue
      const cfg = await this.cfgSafe(c.companyId)
      if (!cfg || cfg.company.status === 'archived') continue
      // #96：等「文件對不上」處理完的最終交接文件，處理完了就繼續
      if (waitingDocs) this.resumeFinalDocs(c, cfg)
      // 派的過程中可能再開新的步驟（審查前平台併 main → 重新驗證、解衝突）：一起派出去
      const tried = new Set<string>()
      for (;;) {
        const pending = c.steps.filter((s) => s.status === 'pending' && !tried.has(s.id))
        if (pending.length === 0) break
        for (const s of pending) {
          tried.add(s.id)
          if (s.status !== 'pending') continue
          if (c.status === 'closed' && s.kind !== 'copy') continue
          await this.dispatch(c, cfg, s)
        }
      }
    }
  }

  private async dispatch(c: FlowCase, cfg: FlowCompanyConfig, s: FlowStep): Promise<void> {
    // #88：照工作項目的角色找人（可以跨部門）、依賴還沒合併進 main 就先等；驗證挑測試工程師或畫面驗證員
    const rFlow = s.flowId ? findFlow(cfg.flows, s.flowId) : undefined
    const rNode = rFlow && s.nodeId ? findNode(rFlow, s.nodeId) : undefined
    // #96：平台代辦的拆分節點（照排程開工作單）不派 agent
    if (
      rFlow &&
      rNode?.type === 'department' &&
      rNode.byPlatform &&
      rNode.workItems === 'split' &&
      s.kind === 'main' &&
      !s.workItemId
    ) {
      if (this.platformSplit(c, cfg, rFlow, rNode, s)) return
    }
    if (rNode?.type === 'department' && rNode.assign && s.kind === 'main' && s.workItemId) {
      const r = this.routeStep(c, cfg, rNode, s)
      if (r === 'wait') return
      if ('error' in r) {
        this.onFailure(c, cfg, s, null, r.error)
        this.touch(c)
        return
      }
      if (s.departmentId !== r.departmentId || s.agentId !== r.agentId) {
        s.departmentId = r.departmentId
        s.agentId = r.agentId
        s.updatedAt = this.iso()
        this.touch(c)
      }
    }
    const dept = findDepartment(cfg.departments, s.departmentId)
    if (!dept) {
      this.onFailure(c, cfg, s, null, `公司設定裡沒有部門「${s.departmentId}」`)
      this.touch(c)
      return
    }
    const flow = s.flowId ? findFlow(cfg.flows, s.flowId) : undefined
    const node = flow && s.nodeId ? findNode(flow, s.nodeId) : undefined
    const keyOf = (agentId: string): AgentKey => ({
      companyId: c.companyId,
      departmentId: dept.id,
      agentId,
    })
    let agentId = s.agentId ?? (node?.type === 'department' ? node.agent : undefined) ?? null
    if (!agentId || !dept.agents.some((a) => a.id === agentId)) {
      agentId = (dept.agents.find((a) => !this.o.manager.hasActiveRun(keyOf(a.id))) ??
        dept.agents[0])!.id
    }
    const key = keyOf(agentId)
    // 同一個 agent 一次只做一件；它還在忙就等下一次
    if (this.o.manager.hasActiveRun(key)) return
    // #101 基準還在跑：架構師（要照基準寫現況）與所有工作項目先等它
    if (c.baseline?.status === 'running' && s.kind === 'main') {
      const fmt = agentFormatId(
        dept,
        dept.agents.find((a) => a.id === agentId),
      )
      if (s.workItemId || fmt === 'architecture-doc' || fmt === 'plan') return
    }
    // 審查前：平台先把 main 併進工作分支（有衝突交給工程師解、main 有新的程式就重新驗證）
    if (flow && node?.type === 'department') {
      const target = this.mergeTarget(c, dept, s)
      if (target && (await this.syncWithMain(c, cfg, flow, node, s, target, 'before-review'))) {
        return
      }
    }
    // 開發工作項目：在它自己的 git worktree 做（平台先建好）
    const workdir = await this.prepareWorkdir(c, cfg, dept, s)
    if (workdir === false) return
    const agent = dept.agents.find((a) => a.id === agentId)!
    // #94：整體驗收不管誰做都交 acceptance-report
    const formatId =
      s.kind === 'acceptance'
        ? ACCEPTANCE_FORMAT
        : s.kind === 'baseline'
          ? BASELINE_FORMAT
          : agentFormatId(dept, agent)
    const format =
      cfg.departments.deliverableFormats.find((f) => f.id === formatId) ??
      (s.kind === 'acceptance'
        ? ACCEPTANCE_FORMAT_FALLBACK
        : s.kind === 'baseline'
          ? BASELINE_FORMAT_FALLBACK
          : undefined)
    const task = this.taskText(c, cfg, s, node)
    if (formatId === 'schedule') await this.refreshScaffoldNeeded(c)
    const prompt = buildPrompt({
      c,
      step: s,
      companyName: cfg.company.name,
      dept,
      agent,
      format,
      inputs: this.contextFor(c, s),
      task,
      deptName: (id) => this.deptName(cfg, id),
      canContactUser: dept.permissions.canContactUser,
      extraSections: [
        ...this.worktreeSection(c, dept, s, workdir),
        ...this.planningSection(c, formatId),
        ...this.commandsSection(c, s, formatId),
        ...this.acceptanceSection(c, cfg, s),
        ...this.optimizationSection(c, dept, agent, s),
        ...this.caseKindSections(c, cfg, dept, s, formatId),
        ...this.librarySections(c, dept),
      ],
      allowedRequests: allowedRequests(cfg.departments, flow, s.nodeId),
    })
    const body: Record<string, unknown> = { prompt, mode: c.mode }
    if (workdir) body.workdir = workdir
    if (s.kind === 'acceptance') {
      body.formatId = ACCEPTANCE_FORMAT
      body.restrictWritePaths = [...ACCEPTANCE_WRITE_GLOBS]
    }
    if (s.kind === 'baseline') {
      body.formatId = BASELINE_FORMAT
      body.restrictWritePaths = [...ACCEPTANCE_WRITE_GLOBS]
    }
    let countKey: string | null = null
    if (c.mode === 'fake') {
      const f = this.fakeFor(c, cfg, s, dept, format, flow, node, agentId, workdir)
      body.fake = f.fake
      countKey = f.countKey
    }
    // #95：可以跑任意指令的工作開始前，記下主線工作樹（與沒人在用的其他 worktree）的狀態
    const guardSnap = await this.guardBegin(c, cfg, dept, agent, s, workdir)
    let run: AgentRun
    try {
      run = await this.o.manager.startRun(key, body)
    } catch (err) {
      if (err instanceof ServiceError && err.code === 'AGENT_BUSY') return
      this.onFailure(
        c,
        cfg,
        s,
        null,
        `派不出去：${err instanceof Error ? err.message : String(err)}`,
      )
      this.touch(c)
      return
    }
    if (countKey) c.dispatchCounts[countKey] = (c.dispatchCounts[countKey] ?? 0) + 1
    s.agentId = agentId
    s.status = 'dispatched'
    s.currentRunId = run.id
    s.runIds.push(run.id)
    s.updatedAt = this.iso()
    this.runIndex.set(run.id, { caseId: c.id, stepId: s.id })
    this.runCases.set(run.id, c.id)
    this.lastProgress.set(run.id, this.now().getTime())
    this.guardStarted(c, cfg, dept, agent, s, run.id, workdir, guardSnap)
    this.note(c, 'step.dispatched', `派給「${dept.name}／${agent.name}」：${task}`, {
      stepId: s.id,
      runId: run.id,
    })
  }

  /**
   * #88 照工作項目派工：
   * - assign=role：依賴（dependsOn）都合併進 main（done）或取消了才派；找 workRoles 有這個 role 的 agent
   *   （案件不需要畫面時不找 requiresUi 的），已經派過／改派過的沿用，否則挑沒在忙的
   * - assign=verifier：在節點的部門裡挑驗證的人：verifiesRoles 有這個 role、而且不是做這個工作項目的人優先
   */
  private routeStep(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    node: DepartmentNode,
    s: FlowStep,
  ): { departmentId: string; agentId: string } | { error: string } | 'wait' {
    const item = c.workItems.find((w) => w.id === s.workItemId)
    const busy = (departmentId: string, agentId: string) =>
      this.o.manager.hasActiveRun({ companyId: c.companyId, departmentId, agentId })
    const usable = (a: AgentConfig) => !(a.requiresUi && !c.needsUi)
    if (node.assign === 'role') {
      if (item) {
        const waiting = item.dependsOn.filter(
          (id) => c.workItems.find((w) => w.id === id)?.status === 'open',
        )
        if (waiting.length > 0) {
          const key = `${c.id}|${s.id}|${waiting.join(',')}`
          if (!this.depWaitNoted.has(key)) {
            this.depWaitNoted.add(key)
            this.note(
              c,
              'work-item.waiting-deps',
              `工作項目「${item.title}」等依賴的 ${waiting.map((id) => `「${c.workItems.find((w) => w.id === id)?.title ?? id}」`).join('、')}合併進 main 才開工`,
              { stepId: s.id },
            )
          }
          return 'wait'
        }
      }
      const role = item?.role ?? node.defaultRole ?? null
      let cands = role ? roleCandidates(cfg.departments, role, c.needsUi) : []
      if (cands.length === 0) {
        const dept = findDepartment(cfg.departments, node.department)
        cands = (dept?.agents ?? [])
          .filter(usable)
          .map((agent) => ({ departmentId: node.department, agent }))
      }
      if (cands.length === 0) {
        return { error: `沒有 agent 負責工作項目的角色「${role ?? '（沒寫）'}」` }
      }
      const cur = s.agentId ? cands.find((x) => x.agent.id === s.agentId) : undefined
      if (cur) return { departmentId: cur.departmentId, agentId: cur.agent.id }
      const ra = c.reassignments
        .filter(
          (r) =>
            r.key === s.workItemId &&
            cands.some((x) => x.departmentId === r.departmentId && x.agent.id === r.toAgentId),
        )
        .at(-1)
      if (ra) return { departmentId: ra.departmentId, agentId: ra.toAgentId }
      const pick = cands.find((x) => !busy(x.departmentId, x.agent.id)) ?? cands[0]!
      return { departmentId: pick.departmentId, agentId: pick.agent.id }
    }
    const dept = findDepartment(cfg.departments, node.department)
    const pool = (dept?.agents ?? []).filter(usable)
    if (!dept || pool.length === 0) {
      return { error: `「${this.deptName(cfg, node.department)}」沒有可以驗證的 agent` }
    }
    if (s.agentId && pool.some((a) => a.id === s.agentId)) {
      return { departmentId: dept.id, agentId: s.agentId }
    }
    // #92：跟畫面有關的優化（打包大小、載入時間）在有畫面的案件照前端的工作挑驗證的人（畫面驗證員）
    const role =
      item?.role === OPTIMIZATION_ROLE && item.optimization?.ui && c.needsUi
        ? 'frontend'
        : (item?.role ?? null)
    const did = c.steps
      .filter(
        (x) =>
          x.workItemId === s.workItemId &&
          x.kind === 'main' &&
          x.nodeId !== node.id &&
          x.agentId &&
          x.runIds.length > 0,
      )
      .at(-1)?.agentId
    const pick =
      pool.find((a) => role !== null && (a.verifiesRoles ?? []).includes(role) && a.id !== did) ??
      pool.find((a) => a.id !== did && !a.requiresUi) ??
      pool.find((a) => a.id !== did) ??
      pool[0]!
    return { departmentId: dept.id, agentId: pick.id }
  }

  /** 提示裡附的共用資料（#69）：技能庫清單（所有部門）、其他公司的研究報告（資料蒐集部） */
  private librarySections(c: FlowCase, dept: DepartmentConfig): string[] {
    const out: string[] = []
    const lib = this.o.skills
    if (lib) {
      const pub = lib.published()
      out.push(
        [
          '## 共用技能庫（所有公司共用，唯讀）',
          `容器裡在 ${lib.mountTarget}（唯讀，寫入會失敗）：${lib.mountTarget}/INDEX.md 是清單，每個技能一個資料夾，照 ${lib.mountTarget}/<技能 id>/SKILL.md 的步驟做。需要新技能、或發現技能有錯或不夠：在交付的 requests 發 kind=skill 給技能部門。`,
          ...(pub.length === 0
            ? ['（目前沒有技能）']
            : pub
                .slice(0, 30)
                .map(
                  ({ skill, version }) =>
                    `- ${skill.id}（${skill.name}，v${version.version}，${skill.origin === 'external' ? '外來' : '自己寫的'}）：${skill.whenToUse.slice(0, 200)}`,
                )),
        ].join('\n'),
      )
    }
    const research = this.o.research
    if (research && dept.deliverableFormat === 'research-report') {
      const reports = research.list({ excludeCompanyId: c.companyId }).slice(0, 10)
      out.push(
        [
          '## 其他公司的研究報告（共用研究索引，只能讀不能改）',
          '可以引用，但要寫在 details.reusedReports（companyId、ref 寫 research:<id>、kind、reportDate 照下面寫、usedAt 今天、rechecked）。超過有效期限（技術報告 30 天、產品比較 90 天）的，引用前一定要重新查證並設 rechecked=true；平台會照索引檢查，對不上就當成沒交出合格的交付。',
          ...(reports.length === 0
            ? ['（目前沒有其他公司的報告）']
            : reports.map((r) =>
                [
                  `- ${r.ref}（公司「${r.companyName}」，${r.kind === 'tech' ? '技術報告' : '產品比較'}，報告日期 ${r.reportDate}，到期 ${r.expiresAt}${r.expired ? '，**已過期：引用前要重新查證**' : ''}）：${r.title.slice(0, 200)}`,
                  ...r.questions
                    .slice(0, 5)
                    .map(
                      (q) =>
                        `  - 問：${q.question.slice(0, 200)}／答（${q.status === 'answered' ? '有答案' : '查不到'}）：${q.answer.slice(0, 300)}`,
                    ),
                ].join('\n'),
              )),
        ].join('\n'),
      )
    }
    return out
  }

  private taskText(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    s: FlowStep,
    node: FlowNode | undefined,
  ): string {
    if (s.kind === 'copy' && this.isFinalDocs(s)) {
      return '所有工作項目都合併進 main、整體驗收結束了（結果在收到的交接單裡）。這是這個案件你第二次、也是最後一次工作：寫最終的交接文件（做了什麼、怎麼安裝與啟動、怎麼操作、已知限制、整體驗收結果與無法驗證的項目）、成品說明（`docs/README.md`）、決定紀錄，每份附白話摘要；並且**對照 main 上實際的程式**檢查文件（含需求文件、架構文件）跟實際有沒有對不上，有就填 mismatches（哪份文件、文件寫什麼、實際是什麼、證據）'
    }
    if (s.kind === 'copy' && this.milestoneDocs(cfg)?.id === s.departmentId) {
      return '架構文件核准了。這是這個案件你第一次工作（第二次在整體驗收結束後）：把收到的需求文件與架構文件整理進交接文件（要做什麼、怎樣算做好、系統怎麼分、為什麼這樣選），每份附白話摘要。之後各關的交付由平台留紀錄，不用你逐關更新'
    }
    if (s.kind === 'copy')
      return '把收到的各關交付更新進交接文件、進度紀錄、操作說明（每份附白話摘要）；檢查文件跟實際有沒有對不上，有就填 mismatches（哪份文件、文件寫什麼、實際是什麼、證據）'
    if (s.kind === 'change-draft') {
      const cr = c.changeRequests.find((x) => x.id === s.changeRequestId)
      return `使用者中途改需求：「${cr?.change ?? ''}」${cr?.reason ? `（為什麼：${cr.reason}）` : ''}。更新需求文件（在「版本紀錄」寫哪天、為什麼改、改了什麼），交給專案經理評估影響`
    }
    if (s.kind === 'change-impact') {
      return '評估需求變更的影響：哪些已做的要重做（affectedWorkItemIds 用工作項目 id）、多花多少時間與費用，填在 impact；使用者看了才決定要不要改'
    }
    if (s.kind === 'mismatch-triage') {
      const m = c.mismatches.find((x) => x.id === s.mismatchId)
      return `文件部門回報「${m?.document ?? ''}」跟實際對不上：判斷是文件寫錯（doc-wrong）、做出來的不對（impl-wrong），還是判斷不了要問使用者（unclear），填在 classification`
    }
    if (s.kind === 'doc-fix') {
      const m = c.mismatches.find((x) => x.id === s.mismatchId)
      return `照專案經理的判斷修正文件「${m?.document ?? ''}」：文件寫「${m?.says ?? ''}」，實際是「${m?.reality ?? ''}」`
    }
    if (s.kind === 'skill-review' || s.kind === 'skill-verify' || s.kind === 'skill-revise') {
      const v =
        s.skillId && s.skillVersion
          ? this.o.skills?.get(s.skillId)?.versions.find((x) => x.version === s.skillVersion)
          : undefined
      const head = `技能「${s.skillId ?? '?'}」v${s.skillVersion ?? '?'}`
      const body = v ? `\n\n技能內容（SKILL.md）：\n${v.contentMd.slice(0, 6000)}` : ''
      if (s.kind === 'skill-review')
        return `審查技能部門交來的${head}（${v?.details.origin === 'external' ? '外來' : '自己寫的'}）：檢查步驟裡有沒有危險或可疑的指令（刪除整個資料夾、把資料傳到外部、讀取憑證或環境變數、下載執行來路不明的程式）、有沒有夾帶任何公司的資料；有「一定要改」就 decision=reject（comments 至少一條 must-fix），沒有就 pass${body}`
      if (s.kind === 'skill-verify')
        return `照${head}的步驟實際做一次，確認照著做真的會成功（criteria 的 source 用 skill，每一步都要有測過的紀錄）；不過就 decision=reject 並寫重現步驟${body}`
      return `${head}沒通過審查或驗證（原因在收到的退件交接單），照意見修改後重新交出（version 換新的版本號，例如加 .1）${body}`
    }
    if (s.kind === 'acceptance') {
      const r = c.acceptanceRounds.at(-1)
      return `整體驗收（第 ${r?.round ?? 1} 輪）：所有工作項目都合併進 main 了。在主線工作樹跑完整測試與建置，逐項檢查${r?.requirementVersion ? `需求文件 v${r.requirementVersion}` : '案件'}的 ${r?.criteria.length ?? 0} 項驗收條件（每一項都要有結果），交出整體驗收報告`
    }
    if (s.kind === 'baseline') {
      return '基準：這家公司接手的是現有專案。開發開始前，在主線工作樹（main）照專案自己的做法安裝，跑它既有的測試、建置、程式檢查，記下每個指令的結果、花多久、哪些測試原本就失敗、哪些東西在這個環境沒辦法驗證，交出基準報告（不要改任何程式、不要修任何測試）'
    }
    if (s.kind === 'request') {
      const parent = c.steps.find((x) => x.id === s.parentStepId)
      const req = c.handoffs.find((h) => h.id === s.inputHandoffIds[0])?.requests[0]
      const kind = { query: '查詢單', discuss: '討論', skill: '技能需求單', notify: '通知' }[
        s.requestKind ?? 'query'
      ]
      return `「${parent ? this.deptName(cfg, parent.departmentId) : '?'}」發來的${kind}：${req?.ask ?? ''}（做完交回）`
    }
    const label = node?.label ?? `${this.deptName(cfg, s.departmentId)}的工作`
    // #88：照角色派工的節點是通用的名稱，加上這次的工作項目（時間軸、提示看得出在做哪一項）
    const item = s.workItemId ? c.workItems.find((w) => w.id === s.workItemId) : undefined
    return node?.type === 'department' && node.assign && item
      ? `${label}（工作項目 ${item.id}「${item.title}」）`
      : label
  }

  /** 這一步要讀的交接單：觸發它的那幾份，加上案件裡交給這個部門（同一工作項目）的最近幾份與確認過的規劃書 */
  private contextFor(c: FlowCase, s: FlowStep): Handoff[] {
    const ids = new Set(s.inputHandoffIds)
    if (s.fullHistory) {
      // 改派：新接手的 agent 沒有之前的記憶，帶這件事（同一工作項目／同一階段）完整的交接歷史
      const all = c.handoffs.filter(
        (h) =>
          h.workItemId === s.workItemId &&
          h.kind !== 'copy' &&
          h.kind !== 'docs' &&
          (s.workItemId !== null ||
            ids.has(h.id) ||
            h.to.departmentId === s.departmentId ||
            h.from.departmentId === s.departmentId),
      )
      for (const h of all) ids.add(h.id)
      if (c.approvedPlanHandoffId) ids.add(c.approvedPlanHandoffId)
      return c.handoffs.filter((h) => ids.has(h.id))
    }
    if (s.kind === 'main') {
      const related = c.handoffs.filter(
        (h) =>
          h.to.departmentId === s.departmentId &&
          h.workItemId === s.workItemId &&
          h.kind !== 'copy' &&
          h.kind !== 'question',
      )
      for (const h of related.slice(-6)) ids.add(h.id)
      if (c.approvedPlanHandoffId && (s.workItemId || c.flowId !== c.steps[0]?.flowId)) {
        ids.add(c.approvedPlanHandoffId)
      }
    }
    return c.handoffs.filter((h) => ids.has(h.id)).slice(-12)
  }

  /** 假 agent 這次要交出什麼：照案件的假劇本（第幾次派到這個部門、哪個工作項目） */
  private fakeFor(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    s: FlowStep,
    dept: DepartmentConfig,
    format: DeliverableFormat | undefined,
    flow: FlowConfig | undefined,
    node: FlowNode | undefined,
    agentId: string,
    workdir: string | null = null,
  ): { fake: Record<string, unknown>; countKey: string } {
    const script = c.fake ?? fakeCaseScriptSchema.parse({})
    // 主線、請求、副本照舊算次數；需求變更、文件對不上這些另外算（不影響原本劇本的 nth）
    const countKey =
      s.kind === 'main' || s.kind === 'request' || s.kind === 'copy'
        ? `${s.departmentId}|${s.workItemId ?? ''}`
        : `${s.departmentId}|${s.workItemId ?? ''}|${s.kind}`
    const nth = (c.dispatchCounts[countKey] ?? 0) + 1
    const wiIndex = s.workItemId
      ? c.workItems.findIndex((w) => w.id === s.workItemId) + 1
      : undefined
    const rule = script.rules.find(
      (r, i) =>
        r.department === s.departmentId &&
        (!r.agent || r.agent === agentId) &&
        (r.nth === undefined || r.nth === nth) &&
        (r.workItem === undefined || r.workItem === wiIndex) &&
        (r.when !== 'needsUi' || c.needsUi) &&
        (!r.flow || r.flow === c.flowId) &&
        (!r.once || !c.dispatchCounts[`rule#${i}`]) &&
        (r.stepKind ? r.stepKind === s.kind : s.kind === 'main' || s.kind === 'request'),
    )
    if (rule?.once) {
      const i = script.rules.indexOf(rule)
      c.dispatchCounts[`rule#${i}`] = 1
    }
    const item = s.workItemId ? c.workItems.find((w) => w.id === s.workItemId) : undefined
    const formatId =
      s.kind === 'acceptance'
        ? ACCEPTANCE_FORMAT
        : s.kind === 'baseline'
          ? BASELINE_FORMAT
          : agentFormatId(
              dept,
              dept.agents.find((a) => a.id === agentId),
            )
    const result: FakeResultSpec = {
      decision: rule?.decision ?? 'pass',
      departmentName: dept.name,
      formatId,
      formatName: format?.name ?? formatId,
      sections: format?.sections ?? [],
    }
    const agentSkill = dept.agents.find((a) => a.id === agentId)?.skill
    if (agentSkill) result.agentSkill = agentSkill
    if (item) result.workItemTitle = item.title
    if (rule?.rejectReason) result.rejectReason = rule.rejectReason
    if (rule?.question) result.question = rule.question
    if (rule?.requests) result.requests = rule.requests
    if (rule?.needsUi !== undefined) result.needsUi = rule.needsUi
    if (
      result.decision === 'pass' &&
      s.kind === 'main' &&
      flow &&
      node &&
      feedsGate(flow, node.id)
    ) {
      result.options = rule?.options ?? script.options
      if (formatId === 'architecture-doc') {
        // #88 架構文件：不排工作項目（排程規劃師在核准後排）；要不要畫面照案件目前的判斷
        if (result.needsUi === undefined) result.needsUi = c.needsUi
      } else {
        result.workItems = script.workItems.map((w, i) => ({
          id: `wi-${i + 1}`,
          title: w.title,
          doneWhen: w.doneWhen || '依規劃書',
        }))
      }
    }
    if (result.decision === 'pass' && s.kind === 'main' && formatId === 'schedule') {
      const crit = this.acceptanceCriteria(c)
      const ids = crit.version === null ? [] : crit.criteria.map((x) => x.id)
      result.workItems = fakeScheduleItems(script, {
        scaffold: (this.scaffoldNeeded.get(c.id) ?? false) && !rule?.schedule?.noScaffold,
        dropScaffold: rule?.schedule?.noScaffold === true,
        criteria: ids.filter((_, i) => !(rule?.schedule?.uncovered ?? []).includes(i + 1)),
        needsProject: (role) => this.roleNeedsProject(cfg, role),
      })
    }
    if (item?.scaffold) {
      result.scaffold = true
      if (rule?.omitCommands) result.omitCommands = true
    }
    if (rule?.noInstall) result.noInstall = true
    if (node?.type === 'department' && node.workItems === 'split') {
      const plan = c.handoffs.find((h) => h.id === (c.scheduleHandoffId ?? c.approvedPlanHandoffId))
      if (plan) result.workItems = plan.workItems
    }
    if (rule?.optimizationRequests) result.optimizationRequests = rule.optimizationRequests
    if (rule?.metrics) result.optimizationMetrics = rule.metrics
    if (rule?.noTargets) result.noTargets = true
    if (s.kind === 'baseline') {
      result.baseline = {
        failingTests: [...(rule?.baseline?.failingTests ?? [])],
        notRunnable: rule?.baseline?.notRunnable ?? false,
      }
    }
    // #101 這次跑測試沒過的：劇本有寫就照劇本；沒寫而基準有失敗的測試，就跟基準一樣（原本就壞的還是壞的）
    const testFormats = ['verification-report', ACCEPTANCE_FORMAT, 'optimization-report']
    if (testFormats.includes(formatId) && result.decision !== 'question') {
      const ctx = this.baselineCtx(c)
      const failing = rule?.failingTests ?? (ctx?.testsRunnable ? [...ctx.failingTests] : [])
      if (failing.length > 0) {
        result.failingTests = failing
        const fresh = ctx ? newFailures(failing, ctx) : failing
        if (fresh.length > 0 && formatId !== 'optimization-report') {
          // 有基準沒有的失敗：像認真的驗證一樣退件（優化工程師照劇本交，由平台擋）
          result.testsBlamed = true
          result.decision = 'reject'
          result.rejectReason ??= `這些測試在基準是過的、現在沒過：${fresh.join('、')}`
        }
      }
    }
    if (item?.optimization) result.optimizationTarget = item.optimization.target
    if (rule?.mismatches) result.mismatches = rule.mismatches
    if (rule?.skill) result.skill = rule.skill
    else if (s.kind === 'skill-revise' && s.skillId && s.skillVersion) {
      // 技能修改：同一個技能、新的版本號
      const prev = this.o.skills?.get(s.skillId)
      result.skill = {
        id: s.skillId,
        origin: prev?.origin ?? 'internal',
        version: `${s.skillVersion}.1`,
        ...(prev?.name ? { name: prev.name } : {}),
        ...(prev?.sourceUrl ? { sourceUrl: prev.sourceUrl } : {}),
        ...(prev?.license ? { license: prev.license } : {}),
      }
    }
    if (rule?.reusedReports) result.reusedReports = rule.reusedReports
    else if (rule?.reuseReports && this.o.research) {
      const today = this.iso().slice(0, 10)
      result.reusedReports = this.o.research
        .list({ excludeCompanyId: c.companyId })
        .slice(0, 3)
        .map((r) => ({
          companyId: r.companyId,
          ref: r.ref,
          kind: r.kind,
          reportDate: r.reportDate,
          usedAt: today,
          // 過期的照規則重新查證
          rechecked: r.expired,
        }))
    }
    if (s.kind === 'change-draft') {
      const cr = c.changeRequests.find((x) => x.id === s.changeRequestId)
      if (cr) result.context = `依需求變更更新：${cr.change}`
    }
    if (s.kind === 'change-impact') {
      result.impact = this.fakeImpact(c, rule?.impact)
    }
    if (s.kind === 'mismatch-triage') result.classification = rule?.classify ?? 'doc-wrong'
    if (s.kind === 'acceptance') {
      // #94 假的整體驗收：預設每一項都過；劇本可以指定第幾項不過（交給哪個角色）、無法驗證、故意漏掉
      const round = c.acceptanceRounds.at(-1)
      const crit = round?.criteria ?? []
      const idOf = (n: number) => crit[n - 1]?.id
      const fail = (rule?.acceptance?.fail ?? []).flatMap((f) => {
        const id = idOf(f.criterion)
        return id
          ? [
              {
                id,
                ...(f.role ? { role: f.role } : {}),
                ...(f.reason ? { reason: f.reason } : {}),
              },
            ]
          : []
      })
      const pick = (list: number[] | undefined) =>
        (list ?? []).map(idOf).filter((x): x is string => typeof x === 'string')
      result.acceptance = {
        criteria: crit,
        fail,
        notVerifiable: pick(rule?.acceptance?.notVerifiable),
        omit: pick(rule?.acceptance?.omit),
      }
      if (result.decision === 'pass' && fail.length > 0) result.decision = 'reject'
      if (result.decision === 'reject' && !result.rejectReason) {
        result.rejectReason = `整體驗收有 ${fail.length} 項不過`
      }
    }
    const actions = this.fakeActions(c, s, dept, agentId, workdir, result.decision, nth, rule)
    return {
      fake: {
        outcome: rule?.fail ? 'fail' : 'success',
        steps: script.steps,
        stepMs: script.stepMs,
        result,
        ...(actions.length > 0 ? { actions } : {}),
      },
      countKey,
    }
  }

  /**
   * #95 假 agent 真的動檔案（只有 fakeGitActions 開著才有；沒有 Docker 的假模式端到端用）：
   * 在自己的 worktree 做的工程師寫一個檔並 commit、設計寫 docs/design、驗證寫 verification/（平台 commit）、
   * 審查在主線工作樹 merge 工作分支；假劇本的 fakeWrites 是「想寫到別的地方」的檔案（測平台會不會還原、退件）
   */
  private fakeActions(
    c: FlowCase,
    s: FlowStep,
    dept: DepartmentConfig,
    agentId: string,
    workdir: string | null,
    decision: FakeResultSpec['decision'],
    nth: number,
    rule: { fakeWrites?: Array<{ path: string; content: string }> | undefined } | undefined,
  ): FakeAction[] {
    const out: FakeAction[] = []
    if (!this.o.git || !this.o.settings.fakeGitActions) return out
    for (const w of rule?.fakeWrites ?? []) out.push({ kind: 'write', ...w })
    // #94 整體驗收：驗的人把報告寫在主線工作樹的 verification/（平台 commit 進 main）
    if (s.kind === 'acceptance' && !workdir) {
      const round = c.acceptanceRounds.at(-1)?.round ?? 1
      out.push({
        kind: 'write',
        path: `verification/acceptance/round-${round}-${agentId}.md`,
        content: `整體驗收第 ${round} 輪（假 agent ${agentId} 第 ${nth} 次；案件 ${c.id}）：${decision}\n`,
      })
      return out
    }
    if (decision !== 'pass' || s.kind !== 'main' || !s.workItemId) return out
    const item = c.workItems.find((w) => w.id === s.workItemId)
    if (!item) return out
    const cfgDept = dept
    const agent = cfgDept.agents.find((a) => a.id === agentId)
    const format = agentFormatId(cfgDept, agent)
    const body = `${item.title}\n（假 agent ${agentId} 第 ${nth} 次；案件 ${c.id}）\n`
    if (workdir) {
      if (format === 'verification-report') {
        out.push({ kind: 'write', path: `verification/${item.id}.md`, content: body })
      } else if (format === 'design-spec') {
        out.push({ kind: 'write', path: `docs/design/${item.id}.md`, content: body })
      } else {
        // 平台併 main 有衝突：把衝突的檔案寫成解好的內容，commit 結束合併
        for (const f of item.mergeConflict?.files ?? []) {
          out.push({
            kind: 'write',
            path: f,
            content: `（假 agent 解合併衝突：${item.id} 與 main 兩邊的內容都保留）\n`,
          })
        }
        out.push({ kind: 'write', path: `src/${item.id}.txt`, content: body })
        out.push({
          kind: 'commit',
          message: item.mergeConflict
            ? `合併：解決 ${item.id} 與 main 的衝突（假 agent）`
            : `功能：${item.title.slice(0, 80)}（假 agent）`,
        })
      }
    } else if (this.mergeTarget(c, cfgDept, s) && item.worktree) {
      out.push({ kind: 'merge', branch: item.worktree.branch })
    }
    return out
  }

  /** 假的影響評估：圖 1 是回到規劃重做；圖 2 是劇本指定（或全部）的工作項目重做 */
  private fakeImpact(
    c: FlowCase,
    spec:
      | {
          workItems?: number[] | undefined
          hours: number
          cost: number
          summary?: string | undefined
        }
      | undefined,
  ): ImpactAssessment {
    const live = c.workItems.filter((w) => w.status !== 'cancelled')
    const picked = spec?.workItems
      ? spec.workItems
          .map((n) => c.workItems[n - 1])
          .filter((w): w is WorkItem => w !== undefined && w.status !== 'cancelled')
      : live
    const n = Math.max(1, picked.length)
    return {
      summary:
        spec?.summary ??
        (live.length === 0
          ? '還在需求到規劃階段：規劃書要依新版需求重做、再給你確認'
          : `${picked.length} 個工作項目要重做，其他照常`),
      affectedWorkItemIds: picked.map((w) => w.id),
      redo: live.length === 0 ? ['規劃書依新版需求重做'] : picked.map((w) => w.title),
      extraHours: spec ? spec.hours : 4 * n,
      extraCost: spec ? spec.cost : 2000 * n,
      currency: 'TWD',
    }
  }

  /* ───────── agent 狀態（等使用者／等交付） ───────── */

  private async syncAgents(): Promise<void> {
    const desired = new Map<string, WaitDesired>()
    const rank = { idle: 0, waiting_handoff: 1, waiting_user: 2 }
    const put = (d: WaitDesired) => {
      const k = agentKeyOf(d.key)
      const prev = desired.get(k)
      if (!prev || rank[d.state] > rank[prev.state]) desired.set(k, d)
    }
    for (const c of this.openCases()) {
      const cfg = await this.cfgSafe(c.companyId)
      if (!cfg) continue
      const key = (departmentId: string, agentId: string | null): AgentKey | null => {
        const a = agentId ?? this.firstAgentId(cfg, departmentId)
        return a ? { companyId: c.companyId, departmentId, agentId: a } : null
      }
      for (const q of c.questions.filter((x) => x.status === 'open')) {
        if (q.via) {
          const v = key(q.via.departmentId, q.via.agentId)
          if (v) put({ key: v, state: 'waiting_user', question: q.text, waitingFor: null })
          const a = q.askedBy.agentId ? key(q.askedBy.departmentId, q.askedBy.agentId) : null
          if (a)
            put({
              key: a,
              state: 'waiting_handoff',
              question: null,
              waitingFor: q.via.departmentId,
            })
        } else {
          const a = key(q.askedBy.departmentId, q.askedBy.agentId)
          if (a) put({ key: a, state: 'waiting_user', question: q.text, waitingFor: null })
        }
      }
      const owner = ownerDepartmentId(cfg.flows)
      for (const g of c.gates.filter((x) => x.status === 'open')) {
        const o = owner ? key(owner, null) : null
        if (o) {
          put({
            key: o,
            state: 'waiting_user',
            question:
              g.kind === 'plan'
                ? `請確認案件「${c.title}」的規劃書`
                : g.kind === 'architecture'
                  ? `請核准案件「${c.title}」的架構文件`
                  : g.kind === 'change'
                    ? `請決定案件「${c.title}」的需求變更`
                    : g.kind === 'skill'
                      ? `請決定外來技能「${g.skillId ?? ''}」要不要放進共用技能庫`
                      : `請確認案件「${c.title}」可以結案`,
            waitingFor: null,
          })
        }
      }
      for (const s of c.steps.filter((x) => x.status === 'waiting_handoff' && x.agentId)) {
        const first = c.steps.find((x) => x.id === s.waitingForStepIds[0])
        put({
          key: { companyId: c.companyId, departmentId: s.departmentId, agentId: s.agentId! },
          state: 'waiting_handoff',
          question: null,
          waitingFor: first?.departmentId ?? null,
        })
      }
    }
    for (const [k, d] of desired) {
      if (this.o.manager.applyWaitState(d.key, d)) this.touchedAgents.set(k, d.key)
    }
    for (const [k, key] of [...this.touchedAgents]) {
      if (desired.has(k)) continue
      const cur = this.o.manager.agentWaitState(key)
      if (!cur || cur.state === 'idle') {
        this.touchedAgents.delete(k)
      } else if (
        this.o.manager.applyWaitState(key, { state: 'idle', question: null, waitingFor: null })
      ) {
        this.touchedAgents.delete(k)
      }
    }
  }

  /* ───────── 內部工具 ───────── */

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => {
      const result = await fn()
      await this.afterOp()
      return result
    })
    this.chain = run.catch((err: unknown) => {
      if (!(err instanceof ServiceError)) this.log('error', `流程引擎錯誤：${String(err)}`)
      // 失敗也要把已經改的存起來
      return this.afterOp().catch(() => undefined)
    })
    return run
  }

  private async afterOp(): Promise<void> {
    await this.dispatchPending()
    await this.syncAgents()
    const ids = [...this.dirty]
    this.dirty.clear()
    for (const id of ids) {
      const c = this.cases.get(id)
      if (!c) continue
      c.updatedAt = this.iso()
      await this.o.store
        .save(c)
        .catch((err: unknown) => this.log('error', `存案件失敗：${String(err)}`))
      this.o.bus.publish({ type: 'case.updated', case: summarizeCase(c) })
    }
  }

  private openCases(): FlowCase[] {
    return [...this.cases.values()].filter(isOpen)
  }

  private touch(c: FlowCase): void {
    this.dirty.add(c.id)
  }

  private iso(): string {
    return this.now().toISOString()
  }

  private nextId(c: FlowCase, prefix: string): string {
    return `${c.id}-${prefix}${c.nextSeq++}`
  }

  private async cfgSafe(companyId: string): Promise<FlowCompanyConfig | null> {
    try {
      return await this.o.directory.load(companyId)
    } catch (err) {
      this.log(
        'warn',
        `讀不到公司「${companyId}」的流程設定：${err instanceof Error ? err.message : String(err)}`,
      )
      return null
    }
  }

  private async cfgOrThrow(companyId: string): Promise<FlowCompanyConfig> {
    let cfg: FlowCompanyConfig | null
    try {
      cfg = await this.o.directory.load(companyId)
    } catch (err) {
      if (err instanceof ConfigLoadError) {
        throw new ServiceError(409, 'CONFIG_INVALID', err.message, err.errors)
      }
      throw err
    }
    if (!cfg) throw new ServiceError(404, 'COMPANY_NOT_FOUND', `找不到公司「${companyId}」`)
    return cfg
  }

  private findQuestion(questionId: string): { c: FlowCase; q: CaseQuestion } {
    for (const c of this.cases.values()) {
      const q = c.questions.find((x) => x.id === questionId)
      if (q) return { c, q }
    }
    throw new ServiceError(404, 'QUESTION_NOT_FOUND', `找不到問題「${questionId}」`)
  }

  /** 開著的關卡；kind=plan 也找架構文件核准（#88，同一組 API） */
  private openGate(c: FlowCase, kind: 'plan' | 'close'): CaseGate {
    const g = c.gates.find(
      (x) =>
        x.status === 'open' && (x.kind === kind || (kind === 'plan' && x.kind === 'architecture')),
    )
    if (!g) {
      throw new ServiceError(
        409,
        'NO_OPEN_GATE',
        kind === 'plan'
          ? '這個案件現在沒有等你確認的規劃書或架構文件'
          : '這個案件現在沒有等你點頭的結案',
      )
    }
    return g
  }

  private deptName(cfg: FlowCompanyConfig | null, id: string): string {
    return cfg ? (findDepartment(cfg.departments, id)?.name ?? id) : id
  }

  private firstAgentId(cfg: FlowCompanyConfig, departmentId: string): string | null {
    return findDepartment(cfg.departments, departmentId)?.agents[0]?.id ?? null
  }

  private ownerRef(cfg: FlowCompanyConfig | null): {
    departmentId: string
    agentId: string | null
  } {
    const id = cfg ? ownerDepartmentId(cfg.flows) : null
    if (!cfg || !id) return { departmentId: 'pm', agentId: null }
    return { departmentId: id, agentId: this.firstAgentId(cfg, id) }
  }

  private ownerParty(cfg: FlowCompanyConfig): HandoffParty {
    const o = this.ownerRef(cfg)
    return this.deptParty(o.departmentId, o.agentId)
  }

  private deptParty(
    departmentId: string,
    agentId: string | null,
    nodeId: string | null = null,
  ): HandoffParty {
    return { kind: 'department', departmentId, agentId, nodeId }
  }

  private nodeParty(n: DepartmentNode): HandoffParty {
    return this.deptParty(n.department, n.agent ?? null, n.id)
  }

  private stepParty(s: FlowStep): HandoffParty {
    return this.deptParty(s.departmentId, s.agentId, s.nodeId)
  }

  private runAttachment(run: AgentRun): Handoff['attachments'][number] {
    return { kind: 'run', ref: run.id, label: '這次工作的完整紀錄' }
  }

  private itemLabel(c: FlowCase, workItemId: string | null): string {
    const item = workItemId ? c.workItems.find((w) => w.id === workItemId) : undefined
    return item ? `（${item.title}）` : ''
  }

  private fromDeliverable(d: Deliverable): Partial<Handoff> {
    return {
      decision: d.decision,
      formatId: d.formatId,
      done: d.done,
      missing: d.missing,
      notes: d.notes,
      sections: d.sections,
      rejectReason: d.rejectReason,
      question: d.question,
      requests: d.requests,
      options: d.options,
      workItems: d.workItems,
      details: d.details,
    }
  }

  private addHandoff(c: FlowCase, init: HandoffInit, publish = true): Handoff {
    const h: Handoff = {
      id: this.nextId(c, 'h'),
      caseId: c.id,
      companyId: c.companyId,
      workItemId: null,
      decision: 'pass',
      formatId: null,
      done: '',
      missing: '',
      notes: '',
      sections: [],
      rejectReason: null,
      question: null,
      answer: null,
      requests: [],
      options: [],
      workItems: [],
      attachments: [],
      details: null,
      runId: null,
      ...init,
      createdAt: this.iso(),
    }
    c.handoffs.push(h)
    this.touch(c)
    if (publish) this.o.bus.publish({ type: 'handoff.created', handoff: h })
    return h
  }

  private addWorkItem(
    c: FlowCase,
    spec: { id: string; title: string; doneWhen: string },
    fromUserReturn: boolean,
    source: WorkItem['source'] = fromUserReturn ? 'user-return' : 'plan',
  ): WorkItem {
    const time = this.iso()
    const item: WorkItem = {
      id: spec.id,
      title: spec.title,
      doneWhen: spec.doneWhen,
      status: 'open',
      rejects: 0,
      fromUserReturn,
      source,
      redoCount: 0,
      worktree: null,
      mergedCommit: null,
      role: null,
      dependsOn: [],
      priority: null,
      estimateHours: null,
      estimateMinutes: null,
      scaffold: false,
      covers: [],
      mergeConflict: null,
      syncedMain: null,
      dueAt: null,
      lateNotifiedAt: null,
      skipReason: null,
      optimization: null,
      createdAt: time,
      updatedAt: time,
    }
    c.workItems.push(item)
    this.touch(c)
    return item
  }

  private uniqueWorkItemId(
    c: FlowCase,
    want: string,
    reserved: ReadonlyMap<string, string> = new Map(),
  ): string {
    const taken = (id: string) =>
      c.workItems.some((w) => w.id === id) || [...reserved.values()].includes(id)
    if (!taken(want)) return want
    for (let i = c.workItems.length + 1; ; i++) {
      const id = `wi-${i}`
      if (!taken(id)) return id
    }
  }

  private createStep(
    c: FlowCase,
    init: {
      kind: FlowStep['kind']
      flowId: string | null
      node?: DepartmentNode
      nodeId?: string | null
      departmentId?: string
      agentId?: string | null
      workItemId?: string | null
      parentStepId?: string | null
      requestKind?: FlowStep['requestKind']
      changeRequestId?: string | null
      mismatchId?: string | null
      skillId?: string | null
      skillVersion?: string | null
      inputHandoffIds: string[]
    },
  ): FlowStep {
    const time = this.iso()
    const departmentId = init.node?.department ?? init.departmentId ?? ''
    const workItemId = init.workItemId ?? null
    // 改派過的事（同部門、同工作項目）之後都交給改派後的 agent
    const key = workItemId ?? `flow:${init.flowId ?? ''}`
    const reassigned =
      init.kind === 'main' && !init.node?.agent
        ? c.reassignments.filter((r) => r.departmentId === departmentId && r.key === key).at(-1)
        : undefined
    const s: FlowStep = {
      id: this.nextId(c, 's'),
      kind: init.kind,
      flowId: init.flowId,
      nodeId: init.node?.id ?? init.nodeId ?? null,
      departmentId,
      agentId: init.node?.agent ?? reassigned?.toAgentId ?? init.agentId ?? null,
      workItemId,
      parentStepId: init.parentStepId ?? null,
      requestKind: init.requestKind ?? null,
      inputHandoffIds: [...init.inputHandoffIds],
      // 案件已結束：結案後還在跑的工作交回來時可能再開步驟（例如專案經理判斷完文件對不上要文件部門改），
      // 這些不會再派出（結案後只派文件副本），直接標成取消，不留下永遠等著的步驟（#70）
      status: !isOpen(c) && init.kind !== 'copy' ? 'cancelled' : 'pending',
      runIds: [],
      currentRunId: null,
      waitingForStepIds: [],
      stuckEscalatedRunId: null,
      redispatchAfterCancel: false,
      changeRequestId: init.changeRequestId ?? null,
      mismatchId: init.mismatchId ?? null,
      fullHistory: false,
      skillId: init.skillId ?? null,
      skillVersion: init.skillVersion ?? null,
      formatRetries: 0,
      createdAt: time,
      updatedAt: time,
    }
    c.steps.push(s)
    this.touch(c)
    return s
  }

  private openQuestion(
    c: FlowCase,
    cfg: FlowCompanyConfig | null,
    init: {
      kind: QuestionKind
      askedBy: CaseQuestion['askedBy']
      via: CaseQuestion['via']
      text: string
      stepId: string | null
      workItemId: string | null
      note: string | null
      choices?: QuestionChoice[]
    },
  ): CaseQuestion {
    const q: CaseQuestion = {
      id: this.nextId(c, 'q'),
      caseId: c.id,
      companyId: c.companyId,
      ...init,
      choices: init.choices ?? [],
      choice: null,
      text: init.text.slice(0, 4000),
      status: 'open',
      answer: null,
      createdAt: this.iso(),
      answeredAt: null,
      lastReminderAt: null,
      reminderCount: 0,
    }
    c.questions.push(q)
    this.touch(c)
    this.o.bus.publish({ type: 'question.opened', question: { ...q } })
    const who = this.deptName(cfg, init.askedBy.departmentId)
    const label =
      init.kind === 'agent'
        ? init.via
          ? `「${who}」有問題，由「${this.deptName(cfg, init.via.departmentId)}」轉給你`
          : `「${who}」問你`
        : init.kind === 'escalation-reject'
          ? `退件太多次，「${who}」找你`
          : init.kind === 'escalation-stuck'
            ? `有部門卡住，「${who}」找你`
            : init.kind === 'mismatch'
              ? `文件與實際對不上，「${who}」判斷不了，找你`
              : init.kind === 'acceptance'
                ? `整體驗收沒過太多次，「${who}」找你`
                : `工作沒完成，「${who}」找你`
    this.note(c, 'question.opened', `${label}：${q.text}`, { questionId: q.id })
    return q
  }

  private note(
    c: FlowCase,
    type: string,
    message: string,
    refs: Partial<
      Pick<TimelineEntry, 'handoffId' | 'questionId' | 'gateId' | 'stepId' | 'runId'>
    > = {},
  ): void {
    const entry: TimelineEntry = {
      at: this.iso(),
      type,
      message: message.slice(0, 4000),
      handoffId: refs.handoffId ?? null,
      questionId: refs.questionId ?? null,
      gateId: refs.gateId ?? null,
      stepId: refs.stepId ?? null,
      runId: refs.runId ?? null,
    }
    c.timeline.push(entry)
    this.touch(c)
    this.o.bus.publish({ type: 'case.timeline', caseId: c.id, companyId: c.companyId, entry })
  }
}

/** 需求文件兩個版本差在哪（比段落與三段） */
/**
 * 假劇本的工作項目 → 排程規劃師交出的工作項目（#88）：沒寫的欄位補上合理的值
 * （角色預設 backend、優先程度 must、估 10 分鐘、預計完成時間 = 依賴裡最晚的＋自己的時間；劇本用舊的小時欄位就照小時交）。
 * opts.scaffold = 公司工作區還沒有專案：劇本沒有指定 scaffold 就把第一個要用到專案、又不依賴別的專案工作的工作項目
 * 當成專案骨架，其他要用到專案的都依賴它。opts.criteria = 平台給的驗收條件編號：劇本都沒寫 covers 就每一項都涵蓋全部
 */
export function fakeScheduleItems(
  script: {
    workItems: Array<{
      title: string
      doneWhen: string
      role?: string | undefined
      dependsOn?: number[] | undefined
      priority?: WorkItemSpec['priority']
      estimateHours?: number | undefined
      dueAfterHours?: number | undefined
      estimateMinutes?: number | undefined
      dueAfterMinutes?: number | undefined
      scaffold?: boolean | undefined
      covers?: string[] | undefined
      optimization?: WorkItemSpec['optimization']
      behaviourChange?: string | undefined
    }>
  },
  opts: {
    scaffold?: boolean
    dropScaffold?: boolean
    criteria?: string[]
    needsProject?: (role: string) => boolean
  } = {},
): WorkItemSpec[] {
  const n = script.workItems.length
  const roleOf = (i: number) => script.workItems[i]!.role ?? 'backend'
  const needs = (i: number) => (opts.needsProject ? opts.needsProject(roleOf(i)) : true)
  const deps: number[][] = script.workItems.map((w, i) =>
    (w.dependsOn ?? []).filter((d) => d >= 1 && d <= n && d !== i + 1).map((d) => d - 1),
  )
  const explicit = script.workItems.findIndex((w) => w.scaffold === true)
  let scaffold = -1
  if (!opts.dropScaffold) {
    if (explicit >= 0) scaffold = explicit
    else if (opts.scaffold) {
      scaffold = script.workItems.findIndex((_, i) => needs(i) && !deps[i]!.some((d) => needs(d)))
    }
  }
  if (scaffold >= 0 && explicit < 0) {
    const reaches = (i: number, seen = new Set<number>()): boolean => {
      if (i === scaffold) return true
      if (seen.has(i)) return false
      seen.add(i)
      return deps[i]!.some((d) => reaches(d, seen))
    }
    for (let i = 0; i < n; i++) {
      if (i !== scaffold && needs(i) && !reaches(i)) deps[i]!.push(scaffold)
    }
  }
  const anyCovers = script.workItems.some((w) => w.covers !== undefined)
  const legacy = (i: number) => {
    const w = script.workItems[i]!
    return w.estimateHours !== undefined && w.estimateMinutes === undefined
  }
  const est = (i: number) => {
    const w = script.workItems[i]!
    return w.estimateMinutes ?? (w.estimateHours !== undefined ? w.estimateHours * 60 : 10)
  }
  const dueMemo = new Map<number, number>()
  const due = (i: number, seen = new Set<number>()): number => {
    const hit = dueMemo.get(i)
    if (hit !== undefined) return hit
    const w = script.workItems[i]!
    if (seen.has(i)) return est(i)
    seen.add(i)
    const own =
      w.dueAfterMinutes ??
      (w.dueAfterHours !== undefined
        ? w.dueAfterHours * 60
        : Math.max(0, ...deps[i]!.map((d) => due(d, seen))) + est(i))
    dueMemo.set(i, own)
    return own
  }
  return script.workItems.map((w, i) => ({
    id: `wi-${i + 1}`,
    title: w.title,
    doneWhen: w.doneWhen || '依排程',
    role: roleOf(i),
    dependsOn: deps[i]!.map((d) => `wi-${d + 1}`),
    priority: w.priority ?? 'must',
    ...(legacy(i)
      ? { estimateHours: est(i) / 60, dueAfterHours: due(i) / 60 }
      : { estimateMinutes: est(i), dueAfterMinutes: due(i) }),
    ...(i === scaffold ? { scaffold: true } : {}),
    covers: anyCovers
      ? (w.covers ?? []).filter((id) => !opts.criteria || opts.criteria.includes(id))
      : [...(opts.criteria ?? [])],
    ...(w.optimization ? { optimization: w.optimization } : {}),
    ...(w.behaviourChange ? { behaviourChange: w.behaviourChange } : {}),
  }))
}

export function diffSummary(
  base: Handoff | undefined,
  next: Handoff,
  baseVersion: number | null,
): string {
  if (!base) return '第一版'
  const map = (h: Handoff) =>
    new Map<string, string>([
      ['做了什麼', h.done],
      ['還缺什麼', h.missing],
      ['要注意什麼', h.notes],
      ...h.sections.map((x) => [x.title, x.body] as [string, string]),
    ])
  const a = map(base)
  const b = map(next)
  const changed: string[] = []
  const added: string[] = []
  const removed: string[] = []
  for (const [k, v] of b) {
    if (!a.has(k)) added.push(k)
    else if (a.get(k) !== v) changed.push(k)
  }
  for (const k of a.keys()) if (!b.has(k)) removed.push(k)
  const parts = [
    changed.length > 0 ? `改了：${changed.join('、')}` : null,
    added.length > 0 ? `新增：${added.join('、')}` : null,
    removed.length > 0 ? `拿掉：${removed.join('、')}` : null,
  ].filter((x): x is string => x !== null)
  const vs = baseVersion ? `跟 v${baseVersion} 比` : '跟上一版比'
  return parts.length > 0 ? `${vs}，${parts.join('；')}` : `${vs}內容沒有變`
}
