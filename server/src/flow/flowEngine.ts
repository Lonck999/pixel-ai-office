import { randomBytes } from 'node:crypto'
import {
  answerQuestionRequestSchema,
  approvePlanRequestSchema,
  checkPlanForGate,
  createCaseRequestSchema,
  fakeCaseScriptSchema,
  formatPath,
  returnRequestSchema,
  summarizeCase,
} from '@pixel-ai-office/shared'
import type {
  AgentKey,
  AgentMode,
  AgentRun,
  CaseGate,
  CaseQuestion,
  CaseSummary,
  Deliverable,
  DeliverableFormat,
  DepartmentConfig,
  FakeResultSpec,
  FlowCase,
  FlowConfig,
  FlowNode,
  FlowStep,
  Handoff,
  HandoffParty,
  InboxResponse,
  PlatformEvent,
  QuestionKind,
  TimelineEntry,
  WorkItem,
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
  outEdges,
  ownerDepartmentId,
  resolveRequest,
  splitTarget,
  startNode,
} from './flowGraph.ts'
import type { DepartmentNode } from './flowGraph.ts'
import { buildPrompt } from './prompt.ts'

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
}

export interface FlowEngineOptions {
  manager: AgentRunManager
  bus: EventBus
  directory: FlowDirectory
  store: CaseStore
  settings: FlowEngineSettings
  now?: () => Date
  newCaseId?: () => string
  log?: Logger
}

const TERMINAL_RUN = new Set<AgentRun['status']>([
  'succeeded',
  'failed',
  'cancelled',
  'waiting_user',
])
const zhTW = z.locales.zhTW()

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
  /** run id → 最後一次有進度的時間（毫秒） */
  private readonly lastProgress = new Map<string, number>()
  /** 流程引擎設過等待狀態的 agent */
  private readonly touchedAgents = new Map<string, AgentKey>()
  private readonly dirty = new Set<string>()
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
    const out: InboxResponse = { questions: [], gates: [] }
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
      const time = this.iso()
      const mode = this.o.settings.mode
      const c: FlowCase = {
        schemaVersion: 1,
        id: this.newCaseId(),
        companyId,
        title: req.title ?? req.idea.slice(0, 40),
        idea: req.idea,
        status: 'active',
        flowId: entry.id,
        needsUi: false,
        chosenOptionId: null,
        approvedPlanHandoffId: null,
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
        nextSeq: 1,
        createdAt: time,
        updatedAt: time,
        closedAt: null,
      }
      this.cases.set(c.id, c)
      const ownerName = this.deptName(cfg, targets[0]!.department)
      this.note(c, 'case.created', `使用者提出想法：「${c.title}」，交給「${ownerName}」開案`)
      for (const t of targets) {
        const h = this.addHandoff(c, {
          kind: 'handoff',
          from: USER,
          to: this.nodeParty(t),
          done: `使用者提出的想法或工作：${req.idea}`,
        })
        this.createStep(c, { kind: 'main', flowId: entry.id, node: t, inputHandoffIds: [h.id] })
      }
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
      q.status = 'answered'
      q.answer = req.answer
      q.answeredAt = this.iso()
      const to = q.via ?? q.askedBy
      const answer = this.addHandoff(c, {
        kind: 'answer',
        from: USER,
        to: this.deptParty(to.departmentId, to.agentId),
        question: q.text,
        answer: req.answer,
        done: `使用者回答：${req.answer}`,
        workItemId: q.workItemId,
      })
      const inputs = [answer.id]
      if (q.via && q.kind === 'agent') {
        const relay = this.addHandoff(c, {
          kind: 'relay',
          from: this.deptParty(q.via.departmentId, q.via.agentId),
          to: this.deptParty(q.askedBy.departmentId, q.askedBy.agentId),
          question: q.text,
          answer: req.answer,
          done: `「${this.deptName(cfg, q.via.departmentId)}」把使用者的回答轉給「${this.deptName(cfg, q.askedBy.departmentId)}」`,
          workItemId: q.workItemId,
        })
        inputs.push(relay.id)
      }
      this.o.bus.publish({ type: 'question.updated', question: { ...q } })
      this.note(
        c,
        'question.answered',
        `使用者回答了「${this.deptName(cfg, q.askedBy.departmentId)}」的問題`,
        {
          questionId: q.id,
          handoffId: answer.id,
        },
      )
      const step = c.steps.find((s) => s.id === q.stepId)
      if (step && step.status !== 'done' && step.status !== 'cancelled') {
        step.inputHandoffIds.push(...inputs)
        step.updatedAt = this.iso()
        if (q.kind === 'escalation-stuck') {
          if (step.status === 'dispatched' && step.currentRunId) {
            // 停掉卡住的這次工作，停好後帶著回答用新對話重派
            step.redispatchAfterCancel = true
            await this.o.manager.cancelRun(step.currentRunId).catch(() => undefined)
          }
        } else if (step.status === 'waiting_user' || step.status === 'held') {
          step.status = 'pending'
        }
      }
      this.touch(c)
      return c
    })
  }

  approvePlan(caseId: string, body: unknown): Promise<FlowCase> {
    const req = parseBody(approvePlanRequestSchema, body, '確認規劃')
    return this.serial(async () => {
      const c = this.getCase(caseId)
      const gate = this.openGate(c, 'plan')
      const option = req.optionId
        ? gate.options.find((o) => o.id === req.optionId)
        : gate.options.find((o) => o.recommended)
      if (!option) {
        throw new ServiceError(
          400,
          'INVALID_REQUEST',
          `規劃書沒有方案「${req.optionId ?? '（建議）'}」`,
        )
      }
      const cfg = await this.cfgOrThrow(c.companyId)
      gate.status = 'approved'
      gate.chosenOptionId = option.id
      gate.comment = req.comment ?? null
      gate.resolvedAt = this.iso()
      c.status = 'active'
      c.approvedPlanHandoffId = gate.handoffId
      c.chosenOptionId = option.id
      const owner = this.ownerParty(cfg)
      const h = this.addHandoff(c, {
        kind: 'gate',
        from: USER,
        to: owner,
        done: `使用者確認規劃書，選「${option.title}」`,
        answer: req.comment ?? null,
        options: [option],
        attachments: gate.handoffId
          ? [{ kind: 'handoff', ref: gate.handoffId, label: '規劃書' }]
          : [],
      })
      this.o.bus.publish({ type: 'gate.resolved', gate: { ...gate } })
      this.note(c, 'gate.approved', `你確認了規劃書，選「${option.title}」`, {
        gateId: gate.id,
        handoffId: h.id,
      })
      this.followGate(c, cfg, gate, 'approve', h)
      return c
    })
  }

  returnPlan(caseId: string, body: unknown): Promise<FlowCase> {
    const req = parseBody(returnRequestSchema, body, '退回規劃')
    return this.serial(async () => {
      const c = this.getCase(caseId)
      const gate = this.openGate(c, 'plan')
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
        done: '使用者看過規劃書，要改',
        rejectReason: req.comment,
        attachments: gate.handoffId
          ? [{ kind: 'handoff', ref: gate.handoffId, label: '規劃書' }]
          : [],
      })
      this.o.bus.publish({ type: 'gate.resolved', gate: { ...gate } })
      this.note(c, 'gate.returned', `你把規劃書退回：${req.comment}`, {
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
      this.o.bus.publish({ type: 'gate.resolved', gate: { ...gate } })
      this.note(c, 'case.closed', '你點頭了，案件結案', { gateId: gate.id, handoffId: h.id })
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
      for (const s of c.steps) {
        if (s.status === 'done' || s.status === 'cancelled') continue
        if (s.currentRunId) {
          const run = this.o.manager.peekRun(s.currentRunId)
          if (
            run &&
            run.status !== 'succeeded' &&
            run.status !== 'failed' &&
            run.status !== 'cancelled'
          ) {
            await this.o.manager.cancelRun(s.currentRunId).catch(() => undefined)
          }
        }
        // waiting_user 的工作也要取消（清掉 agent 的「等你回答」）
        const last = s.runIds.at(-1)
        if (s.status === 'waiting_user' && last) {
          await this.o.manager.cancelRun(last).catch(() => undefined)
        }
        s.status = 'cancelled'
        s.updatedAt = this.iso()
      }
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
      c.status = 'cancelled'
      c.closedAt = this.iso()
      this.note(c, 'case.cancelled', '案件已取消')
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
          this.openQuestion(c, cfg, {
            kind: 'escalation-stuck',
            askedBy: this.ownerRef(cfg),
            via: null,
            text: `「${this.deptName(cfg, s.departmentId)}」已經 ${minutes} 分鐘沒有進度（卡住了）。要怎麼處理？回答後會停掉這次工作，帶著你的回答用新的對話重做`,
            stepId: s.id,
            workItemId: s.workItemId,
            note: run.id,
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
        for (const g of c.gates.filter((x) => x.status === 'open')) {
          remind(
            g,
            'gate',
            g.kind === 'plan'
              ? `案件「${c.title}」的規劃書等你確認`
              : `案件「${c.title}」等你點頭結案`,
          )
        }
      }
    })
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
        void this.serial(() => this.processRun(id)).catch(() => undefined)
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
    if (step.status === 'cancelled') return
    const cfg = await this.cfgSafe(c.companyId)
    if (!cfg) return
    this.resolveStuckQuestions(c, step)
    if (step.redispatchAfterCancel) {
      step.redispatchAfterCancel = false
      step.status = 'pending'
      this.note(
        c,
        'step.restarted',
        `「${this.deptName(cfg, step.departmentId)}」照你的回答用新的對話重做`,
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
      if (!d) return this.onFailure(c, cfg, step, run, '沒有交出規定格式的交付內容')
      return this.onDeliverable(c, cfg, step, run, d)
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
    step.status = 'held'
    step.updatedAt = this.iso()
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

  private onDeliverable(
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

    if (step.kind === 'request') return this.onReply(c, cfg, step, run, d)
    if (step.kind === 'copy') {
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
      return
    }
    if (d.decision === 'reject') return this.onReject(c, cfg, step, run, d, flow, node)
    return this.onPass(c, cfg, step, run, d, flow, node)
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
  ): void {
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
      s.status = 'held'
      this.openQuestion(c, cfg, {
        kind: 'escalation-reject',
        askedBy: this.ownerRef(cfg),
        via: null,
        text: `${subject}已經被退件 ${n} 次（最後一次：${reason}）。要怎麼處理？你的回答會交給「${targetName}」繼續`,
        stepId: s.id,
        workItemId,
        note: key,
      })
    }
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
        const err = checkPlanForGate(d)
        if (err && node.type === 'department') {
          const back = this.addHandoff(c, {
            kind: 'reject',
            from: PLATFORM,
            to: this.nodeParty(node),
            decision: 'reject',
            done: '平台檢查規劃書格式，不合格',
            rejectReason: err,
            attachments: [{ kind: 'handoff', ref: h.id, label: '不合格的規劃書' }],
          })
          this.sendBack(c, cfg, flow, node, null, back, err)
          continue
        }
        this.openPlanGate(c, cfg, flow, t, h, d)
      } else if (t.type === 'end') {
        const h = this.addHandoff(c, {
          kind: 'handoff',
          from,
          to: { ...USER, nodeId: t.id },
          ...this.fromDeliverable(d),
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
  }

  private splitWorkItems(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    node: DepartmentNode,
    target: DepartmentNode,
    step: FlowStep,
    run: AgentRun,
    d: Deliverable,
  ): void {
    const plan = c.handoffs.find((h) => h.id === c.approvedPlanHandoffId)
    const specs = d.workItems.length > 0 ? d.workItems : (plan?.workItems ?? [])
    if (specs.length === 0) {
      step.status = 'held'
      this.onFailure(c, cfg, step, run, '規劃書沒有工作項目，無法開工作單')
      return
    }
    const targetName = this.deptName(cfg, target.department)
    let created = 0
    for (const spec of specs) {
      if (c.workItems.some((w) => w.id === spec.id && w.status !== 'cancelled')) continue
      const item = this.addWorkItem(c, { ...spec, id: this.uniqueWorkItemId(c, spec.id) }, false)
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
          { title: '交給誰', body: targetName },
          { title: '什麼時候算做完', body: item.doneWhen },
        ],
        workItems: [spec],
        workItemId: item.id,
        runId: run.id,
        attachments: plan ? [{ kind: 'handoff', ref: plan.id, label: '確認過的規劃書' }] : [],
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
      `「${this.deptName(cfg, node.department)}」把規劃書的 ${created} 個工作項目變成工作單，派給「${targetName}」`,
    )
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
    }
    const items = c.workItems.filter((w) => w.status !== 'cancelled')
    if (items.some((w) => w.status !== 'done')) return
    const active = c.steps.some(
      (s) =>
        s.nodeId === join.id &&
        s.flowId === flow.id &&
        s.status !== 'done' &&
        s.status !== 'cancelled',
    )
    if (active) return
    const inputs = items
      .map(
        (w) =>
          c.handoffs
            .filter((h) => h.kind === 'handoff' && h.to.nodeId === join.id && h.workItemId === w.id)
            .at(-1)?.id,
      )
      .filter((x): x is string => typeof x === 'string')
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
      `所有工作項目都完成，交給「${this.deptName(cfg, join.department)}」彙整回報`,
    )
  }

  private openPlanGate(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    flow: FlowConfig,
    gateNode: Extract<FlowNode, { type: 'userGate' }>,
    h: Handoff,
    d: Deliverable,
  ): void {
    const gate: CaseGate = {
      id: this.nextId(c, 'g'),
      caseId: c.id,
      companyId: c.companyId,
      kind: 'plan',
      flowId: flow.id,
      nodeId: gateNode.id,
      handoffId: h.id,
      options: d.options,
      status: 'open',
      chosenOptionId: null,
      comment: null,
      auto: false,
      createdAt: this.iso(),
      resolvedAt: null,
      lastReminderAt: null,
      reminderCount: 0,
    }
    c.gates.push(gate)
    if (cfg.company.settings[gateNode.settingKey] === false) {
      // 公司設定不用確認：自動採用建議方案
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
        done: `公司設定 ${gateNode.settingKey}=false，不用使用者確認，自動採用建議方案「${rec?.title ?? '?'}」`,
        options: rec ? [rec] : [],
        attachments: [{ kind: 'handoff', ref: h.id, label: '規劃書' }],
      })
      this.o.bus.publish({ type: 'gate.resolved', gate: { ...gate } })
      this.note(
        c,
        'gate.auto',
        `公司設定不用確認規劃書，自動採用建議方案「${rec?.title ?? '?'}」`,
        {
          gateId: gate.id,
          handoffId: gh.id,
        },
      )
      this.followGate(c, cfg, gate, 'approve', gh)
      return
    }
    c.status = 'waiting_plan_approval'
    this.o.bus.publish({ type: 'gate.opened', gate: { ...gate } })
    this.note(
      c,
      'gate.opened',
      `規劃書（${d.options.length} 個方案）經「${this.deptName(cfg, ownerDepartmentId(cfg.flows) ?? '')}」轉給你確認`,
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
        if (kind === 'revise' && gate.handoffId) inputs.unshift(gate.handoffId)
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

  /** 文件部門（receivesAllDeliverables）收到每一關的副本；同一案件還沒派出的副本合成一件 */
  private copyToDocs(c: FlowCase, cfg: FlowCompanyConfig, src: Handoff): void {
    for (const docs of cfg.departments.departments.filter(
      (d) => d.permissions.receivesAllDeliverables,
    )) {
      if (src.from.departmentId === docs.id) continue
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

  /* ───────── 派工作 ───────── */

  private async dispatchPending(): Promise<void> {
    for (const c of this.cases.values()) {
      if (c.status === 'cancelled') continue
      const pending = c.steps.filter((s) => s.status === 'pending')
      if (pending.length === 0) continue
      const cfg = await this.cfgSafe(c.companyId)
      if (!cfg || cfg.company.status === 'archived') continue
      for (const s of pending) {
        if (c.status === 'closed' && s.kind !== 'copy') continue
        await this.dispatch(c, cfg, s)
      }
    }
  }

  private async dispatch(c: FlowCase, cfg: FlowCompanyConfig, s: FlowStep): Promise<void> {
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
    const agent = dept.agents.find((a) => a.id === agentId)!
    const format = cfg.departments.deliverableFormats.find((f) => f.id === dept.deliverableFormat)
    const task = this.taskText(c, cfg, s, node)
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
    })
    const body: Record<string, unknown> = { prompt, mode: c.mode }
    let countKey: string | null = null
    if (c.mode === 'fake') {
      const f = this.fakeFor(c, s, dept, format, flow, node, agentId)
      body.fake = f.fake
      countKey = f.countKey
    }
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
    this.lastProgress.set(run.id, this.now().getTime())
    this.note(c, 'step.dispatched', `派給「${dept.name}／${agent.name}」：${task}`, {
      stepId: s.id,
      runId: run.id,
    })
  }

  private taskText(
    c: FlowCase,
    cfg: FlowCompanyConfig,
    s: FlowStep,
    node: FlowNode | undefined,
  ): string {
    if (s.kind === 'copy')
      return '把收到的各關交付更新進交接文件、進度紀錄、操作說明（每份附白話摘要）'
    if (s.kind === 'request') {
      const parent = c.steps.find((x) => x.id === s.parentStepId)
      const req = c.handoffs.find((h) => h.id === s.inputHandoffIds[0])?.requests[0]
      const kind = { query: '查詢單', discuss: '討論', skill: '技能需求單', notify: '通知' }[
        s.requestKind ?? 'query'
      ]
      return `「${parent ? this.deptName(cfg, parent.departmentId) : '?'}」發來的${kind}：${req?.ask ?? ''}（做完交回）`
    }
    return node?.label ?? `${this.deptName(cfg, s.departmentId)}的工作`
  }

  /** 這一步要讀的交接單：觸發它的那幾份，加上案件裡交給這個部門（同一工作項目）的最近幾份與確認過的規劃書 */
  private contextFor(c: FlowCase, s: FlowStep): Handoff[] {
    const ids = new Set(s.inputHandoffIds)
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
    s: FlowStep,
    dept: DepartmentConfig,
    format: DeliverableFormat | undefined,
    flow: FlowConfig | undefined,
    node: FlowNode | undefined,
    agentId: string,
  ): { fake: Record<string, unknown>; countKey: string } {
    const script = c.fake ?? fakeCaseScriptSchema.parse({})
    const countKey = `${s.departmentId}|${s.workItemId ?? ''}`
    const nth = (c.dispatchCounts[countKey] ?? 0) + 1
    const wiIndex = s.workItemId
      ? c.workItems.findIndex((w) => w.id === s.workItemId) + 1
      : undefined
    const rule = script.rules.find(
      (r) =>
        r.department === s.departmentId &&
        (!r.agent || r.agent === agentId) &&
        (r.nth === undefined || r.nth === nth) &&
        (r.workItem === undefined || r.workItem === wiIndex) &&
        (r.when !== 'needsUi' || c.needsUi) &&
        (r.stepKind ? r.stepKind === s.kind : s.kind !== 'copy'),
    )
    const item = s.workItemId ? c.workItems.find((w) => w.id === s.workItemId) : undefined
    const result: FakeResultSpec = {
      decision: rule?.decision ?? 'pass',
      departmentName: dept.name,
      formatId: dept.deliverableFormat,
      formatName: format?.name ?? dept.deliverableFormat,
      sections: format?.sections ?? [],
    }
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
      result.workItems = script.workItems.map((w, i) => ({
        id: `wi-${i + 1}`,
        title: w.title,
        doneWhen: w.doneWhen || '依規劃書',
      }))
    }
    if (node?.type === 'department' && node.workItems === 'split') {
      const plan = c.handoffs.find((h) => h.id === c.approvedPlanHandoffId)
      if (plan) result.workItems = plan.workItems
    }
    return {
      fake: {
        outcome: rule?.fail ? 'fail' : 'success',
        steps: script.steps,
        stepMs: script.stepMs,
        result,
      },
      countKey,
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

  private openGate(c: FlowCase, kind: 'plan' | 'close'): CaseGate {
    const g = c.gates.find((x) => x.kind === kind && x.status === 'open')
    if (!g) {
      throw new ServiceError(
        409,
        'NO_OPEN_GATE',
        kind === 'plan' ? '這個案件現在沒有等你確認的規劃書' : '這個案件現在沒有等你點頭的結案',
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
  ): WorkItem {
    const time = this.iso()
    const item: WorkItem = {
      id: spec.id,
      title: spec.title,
      doneWhen: spec.doneWhen,
      status: 'open',
      rejects: 0,
      fromUserReturn,
      createdAt: time,
      updatedAt: time,
    }
    c.workItems.push(item)
    this.touch(c)
    return item
  }

  private uniqueWorkItemId(c: FlowCase, want: string): string {
    if (!c.workItems.some((w) => w.id === want)) return want
    for (let i = c.workItems.length + 1; ; i++) {
      const id = `wi-${i}`
      if (!c.workItems.some((w) => w.id === id)) return id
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
      inputHandoffIds: string[]
    },
  ): FlowStep {
    const time = this.iso()
    const s: FlowStep = {
      id: this.nextId(c, 's'),
      kind: init.kind,
      flowId: init.flowId,
      nodeId: init.node?.id ?? init.nodeId ?? null,
      departmentId: init.node?.department ?? init.departmentId ?? '',
      agentId: init.node?.agent ?? init.agentId ?? null,
      workItemId: init.workItemId ?? null,
      parentStepId: init.parentStepId ?? null,
      requestKind: init.requestKind ?? null,
      inputHandoffIds: [...init.inputHandoffIds],
      status: 'pending',
      runIds: [],
      currentRunId: null,
      waitingForStepIds: [],
      stuckEscalatedRunId: null,
      redispatchAfterCancel: false,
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
    },
  ): CaseQuestion {
    const q: CaseQuestion = {
      id: this.nextId(c, 'q'),
      caseId: c.id,
      companyId: c.companyId,
      ...init,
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
