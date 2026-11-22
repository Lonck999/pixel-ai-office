import { z } from 'zod'
import { idSchema } from './common.ts'
import {
  HANDOFF_DECISIONS,
  fakeReusedReportSchema,
  fakeSkillSpecSchema,
  MISMATCH_CLASSIFICATIONS,
  REQUEST_KINDS,
  deliverableSectionSchema,
  handoffRequestSchema,
  impactAssessmentSchema,
  mismatchReportSchema,
  planOptionSchema,
  workItemSpecSchema,
} from './handoff.ts'
import {
  OPTIMIZATION_SCOPES,
  WORK_ITEM_PRIORITIES,
  baselineCommandSchema,
  optimizationMetricSchema,
  optimizationRequestSchema,
} from './deliverableDetails.ts'
import { casePullRequestSchema } from './projectSource.ts'

/**
 * 流程引擎（#64）的資料格式：案件、交接單、工作項目、步驟、問題、確認關卡、時間軸。
 * 存在 <資料目錄>/companies/<公司 id>/cases/<案件 id>.json，完整歷史都留著。
 */

const iso = z.iso.datetime()
const text = (max: number) => z.string().max(max)

/* ───────── 交接單 ───────── */

/** 交接單的一端：部門（可含 agent、流程節點）、使用者、或平台自己 */
export const handoffPartySchema = z
  .object({
    kind: z.enum(['department', 'user', 'platform']),
    departmentId: idSchema.nullable(),
    agentId: idSchema.nullable(),
    /** 流程圖上的節點 id（不在圖上的，例如技能部門、文件副本，是 null） */
    nodeId: idSchema.nullable(),
  })
  .strict()
export type HandoffParty = z.infer<typeof handoffPartySchema>

/**
 * 交接單種類：
 * handoff = 交下一關；reject = 退件；request = 查詢單／討論／技能需求單；reply = 查詢的回覆；
 * notify = 通知；copy = 給文件部門的副本；question = 問使用者；answer = 使用者的回答；
 * relay = 專案經理轉達；gate = 使用者在確認關卡的決定；work-order = 專案經理給開發的工作單；
 * docs = 文件部門更新文件；change-request = 使用者中途改需求；impact = 專案經理的影響評估；
 * reassign = 專案經理改派給同部門另一個 agent；mismatch = 文件部門回報文件與實際對不上（與專案經理的處理）
 */
export const HANDOFF_KINDS = [
  'handoff',
  'reject',
  'request',
  'reply',
  'notify',
  'copy',
  'question',
  'answer',
  'relay',
  'gate',
  'work-order',
  'docs',
  'change-request',
  'impact',
  'reassign',
  'mismatch',
  /** #94 整體驗收：平台列的驗收條件、驗證部門的驗收報告、平台彙整的結果 */
  'acceptance',
] as const
export type HandoffKind = (typeof HANDOFF_KINDS)[number]

export const attachmentRefSchema = z
  .object({
    /** run = 某次工作的完整事件紀錄；handoff = 另一份交接單；file = 公司工作區裡的檔案 */
    kind: z.enum(['run', 'handoff', 'file']),
    ref: z.string().min(1).max(500),
    label: z.string().max(200),
  })
  .strict()
export type AttachmentRef = z.infer<typeof attachmentRefSchema>

export const handoffSchema = z
  .object({
    id: z.string().min(1).max(100),
    caseId: z.string().min(1).max(100),
    companyId: idSchema,
    kind: z.enum(HANDOFF_KINDS),
    from: handoffPartySchema,
    to: handoffPartySchema,
    /** 工作項目（圖 2 才有） */
    workItemId: idSchema.nullable(),
    decision: z.enum(HANDOFF_DECISIONS),
    /** 交付格式 id（departments.json）；使用者與平台產生的是 null */
    formatId: idSchema.nullable(),
    /** 做了什麼 */
    done: text(20_000),
    /** 還缺什麼 */
    missing: text(20_000),
    /** 要注意什麼 */
    notes: text(20_000),
    sections: z.array(deliverableSectionSchema),
    rejectReason: text(4000).nullable(),
    question: text(4000).nullable(),
    answer: text(20_000).nullable(),
    requests: z.array(handoffRequestSchema),
    options: z.array(planOptionSchema),
    workItems: z.array(workItemSpecSchema),
    attachments: z.array(attachmentRefSchema),
    /** 交付格式的結構化內容（#65；舊資料沒有這欄，當成 null） */
    details: z.record(z.string(), z.unknown()).nullable().default(null),
    /** 產生這份交接單的工作（run id） */
    runId: z.string().nullable(),
    createdAt: iso,
  })
  .strict()
export type Handoff = z.infer<typeof handoffSchema>

/* ───────── 工作項目、步驟 ───────── */

/** 工作項目：open = 進行中；done = 走完圖 2 各關（審查合併）；cancelled = 取消 */
export const WORK_ITEM_STATUSES = ['open', 'done', 'cancelled'] as const
export const WORKTREE_STATUSES = ['active', 'removed', 'failed'] as const
export const workItemWorktreeSchema = z
  .object({
    /** 相對公司工作區，例如 `.worktrees/wi-1` */
    path: z.string().min(1).max(200),
    /** 例如 `work/wi-1` */
    branch: z.string().min(1).max(200),
    /** 建立時 main 的 commit（用來確認工作分支真的有新的提交） */
    base: z.string().max(100).nullable(),
    status: z.enum(WORKTREE_STATUSES),
    error: z.string().max(2000).nullable().default(null),
  })
  .strict()
export type WorkItemWorktree = z.infer<typeof workItemWorktreeSchema>
/**
 * #92 優化工作項目（role = optimization）的來源與數據：
 * trigger：schedule = 排程規劃師排的；verification／review = 驗證或審查提出的優化需求；holistic = 必要的工作項目都合併後平台排的整體優化
 */
export const OPTIMIZATION_TRIGGERS = ['schedule', 'verification', 'review', 'holistic'] as const
export type OptimizationTrigger = (typeof OPTIMIZATION_TRIGGERS)[number]
export const workItemOptimizationSchema = z
  .object({
    trigger: z.enum(OPTIMIZATION_TRIGGERS),
    /** 去重用：範圍＋目標（optimizationKey） */
    key: z.string().min(1).max(300),
    target: text(500),
    evidence: text(4000).default(''),
    scope: z.array(z.enum(OPTIMIZATION_SCOPES)).min(1).max(3),
    /** 跟畫面有關：案件有畫面時由畫面驗證員驗證 */
    ui: z.boolean().default(false),
    /** 哪個工作項目的驗證／審查提出的（holistic、schedule 是 null） */
    sourceWorkItemId: idSchema.nullable().default(null),
    /** 誰提出的（agent id） */
    requestedBy: idSchema.nullable().default(null),
    /** holistic：哪一組優先程度的工作項目都合併後排的 */
    group: z.enum(WORK_ITEM_PRIORITIES).nullable().default(null),
    /** 優化工程師最後一次交出的優化前後數據 */
    metrics: z.array(optimizationMetricSchema).max(50).default([]),
    /** 平台照數據算的：至少一項變好、沒有一項變差（還沒交出是 null） */
    improved: z.boolean().nullable().default(null),
  })
  .strict()
export type WorkItemOptimization = z.infer<typeof workItemOptimizationSchema>

export const workItemSchema = z
  .object({
    id: idSchema,
    title: z.string().min(1).max(200),
    doneWhen: text(4000),
    status: z.enum(WORK_ITEM_STATUSES),
    /** 被退件總次數 */
    rejects: z.number().int().min(0),
    /** 結案前使用者試用發現問題而加的 */
    fromUserReturn: z.boolean(),
    /** 從哪裡來：plan = 規劃書；user-return = 結案前使用者回報；mismatch = 文件部門發現實作與文件對不上 */
    source: z
      .enum(['plan', 'user-return', 'mismatch', 'optimization', 'acceptance'])
      .default('plan'),
    /** 因為需求變更重做過幾次 */
    redoCount: z.number().int().min(0).default(0),
    /**
     * 這個工作項目自己的 git worktree（#70 第二次試跑：以前所有 agent 共用一個工作樹）。
     * 平台在第一次派開發前建立：`.worktrees/<id>`、分支 `work/<id>`（從 main 開）；合併或取消後移除
     */
    worktree: workItemWorktreeSchema.nullable().default(null),
    /** 審查合併後平台確認過、在 main 上的工作分支 commit */
    mergedCommit: z.string().max(100).nullable().default(null),
    /** #88 排程：交給哪種工程師（db／backend／frontend／ui-ux／interaction／test／ui-verify…） */
    role: idSchema.nullable().default(null),
    /** #88 排程：依賴哪些工作項目（它們合併進 main 才開工，worktree 從那時的 main 開） */
    dependsOn: z.array(idSchema).default([]),
    /** #88 排程：必要／重要／加分 */
    priority: z.enum(WORK_ITEM_PRIORITIES).nullable().default(null),
    /** #88 排程：估計工時（舊欄位，小時） */
    estimateHours: z.number().nullable().default(null),
    /** 排程：估計幾分鐘（agent 的時間；舊案件沒有） */
    estimateMinutes: z.number().nullable().default(null),
    /** 這一項是專案骨架（公司工作區還沒有專案時排程一定要有一個） */
    scaffold: z.boolean().default(false),
    /** 這一項完成哪些驗收條件（平台給的編號 ac-N） */
    covers: z.array(idSchema).default([]),
    /**
     * 平台把 main 併進這一項的工作分支時有衝突：衝突的檔案、也改到這些檔案的工作項目。
     * 衝突的合併留在 worktree 裡，交給做這一項的工程師解；解完（合併 commit 了）就清掉
     */
    mergeConflict: z
      .object({
        files: z.array(z.string().max(1000)).max(500),
        withWorkItemIds: z.array(idSchema).max(50).default([]),
        at: iso,
      })
      .strict()
      .nullable()
      .default(null),
    /** 平台最後一次把 main 併進這一項工作分支的 commit（合併有衝突時是工程師解完的那個） */
    syncedMain: z.string().max(100).nullable().default(null),
    /** #88 排程：預計完成時間（開工時間＋排程的 dueAfterHours）；專案經理追進度用 */
    dueAt: iso.nullable().default(null),
    /** #88：專案經理已經通知過使用者「這項落後了」的時間（同一項只通知一次） */
    lateNotifiedAt: iso.nullable().default(null),
    /** #88：平台略過這個工作項目的原因（例如案件不需要畫面，設計工作項目不做） */
    skipReason: text(1000).nullable().default(null),
    /** #92：優化工作項目（role = optimization）的來源、目標與優化前後數據 */
    optimization: workItemOptimizationSchema.nullable().default(null),
    createdAt: iso,
    updatedAt: iso,
  })
  .strict()
export type WorkItem = z.infer<typeof workItemSchema>

/**
 * 步驟 = 派給某部門的一件事（可能跑好幾次 run：查詢回來、使用者回答後都會用新對話重派）
 * - main：流程圖上的主線節點
 * - request：別的部門發的查詢單／討論／技能需求單（做完交回發出的部門）
 * - copy：給文件部門的副本
 * - change-draft：需求變更，負責需求文件的部門更新需求文件
 * - change-impact：需求變更，案件負責部門（專案經理）評估影響
 * - mismatch-triage：文件與實際對不上，案件負責部門判斷是文件錯還是實作錯
 * - doc-fix：文件部門照專案經理的判斷修正文件
 * - skill-review：技能草稿送審查部門（檢查危險或可疑的指令，#69）
 * - skill-verify：技能送驗證部門實際用一次（#69）
 * - skill-revise：審查或驗證不過，技能部門修改後重送（#69）
 */
export const STEP_KINDS = [
  'main',
  'request',
  'copy',
  'change-draft',
  'change-impact',
  'mismatch-triage',
  'doc-fix',
  'skill-review',
  'skill-verify',
  'skill-revise',
  /** #94 整體驗收（在主線工作樹，所有工作項目都合併之後） */
  'acceptance',
  /** #101 基準（接手現有專案：開發開始前在 main 上跑專案既有的安裝、測試、建置、檢查） */
  'baseline',
] as const
export type StepKind = (typeof STEP_KINDS)[number]

/**
 * 步驟狀態：
 * pending = 等派出（該 agent 還有別的工作時先等）；dispatched = 已派出（排隊或執行中）；
 * waiting_user = 等使用者回答；waiting_handoff = 等別的部門交回；
 * held = 退件太多次／卡住／失敗，等使用者決定；done／cancelled
 */
export const STEP_STATUSES = [
  'pending',
  'dispatched',
  'waiting_user',
  'waiting_handoff',
  'held',
  'done',
  'cancelled',
] as const
export type StepStatus = (typeof STEP_STATUSES)[number]

export const flowStepSchema = z
  .object({
    id: z.string().min(1).max(100),
    kind: z.enum(STEP_KINDS),
    flowId: idSchema.nullable(),
    nodeId: idSchema.nullable(),
    departmentId: idSchema,
    agentId: idSchema.nullable(),
    workItemId: idSchema.nullable(),
    /** request 步驟：是誰發的（等它交回的步驟） */
    parentStepId: z.string().nullable(),
    requestKind: z.enum(REQUEST_KINDS).nullable(),
    /** 這一步要讀的交接單（依時間順序；每次重派都帶全部） */
    inputHandoffIds: z.array(z.string()),
    status: z.enum(STEP_STATUSES),
    runIds: z.array(z.string()),
    currentRunId: z.string().nullable(),
    /** 等哪些 request 步驟交回 */
    waitingForStepIds: z.array(z.string()),
    /** 卡住已經找過使用者（同一次 run 只找一次） */
    stuckEscalatedRunId: z.string().nullable(),
    /** 使用者回答卡住的問題後：取消正在跑的 run，取消完重派 */
    redispatchAfterCancel: z.boolean(),
    /** 需求變更步驟對應的變更單 */
    changeRequestId: z.string().nullable().default(null),
    /** 文件與實際對不上的步驟對應的回報 */
    mismatchId: z.string().nullable().default(null),
    /** 改派後的第一次：提示裡帶這個工作項目完整的交接歷史（不只最近幾份） */
    fullHistory: z.boolean().default(false),
    /** 技能流程（#69）：這一步處理的是哪個技能、哪一版（技能需求單、審查、驗證、修改） */
    skillId: idSchema.nullable().default(null),
    skillVersion: z.string().max(60).nullable().default(null),
    /** 交付格式不對時平台自動帶著錯誤原因重做的次數（#70 第二次試跑：只自動重做一次，再不對才問使用者） */
    formatRetries: z.number().int().min(0).default(0),
    createdAt: iso,
    updatedAt: iso,
  })
  .strict()
export type FlowStep = z.infer<typeof flowStepSchema>

/* ───────── 問題、確認關卡 ───────── */

/**
 * 問題種類：
 * agent = 部門的問題（需求部門直接問；其他部門由專案經理轉）；
 * escalation-reject = 同一項退件太多次；escalation-stuck = 卡住太久；failure = 工作失敗或沒照格式交付；
 * mismatch = 文件與實際對不上，專案經理判斷不了
 */
export const QUESTION_KINDS = [
  'agent',
  'escalation-reject',
  'escalation-stuck',
  'failure',
  'mismatch',
  /** #94 整體驗收好幾輪都沒過，專案經理找使用者 */
  'acceptance',
] as const
export type QuestionKind = (typeof QUESTION_KINDS)[number]
export const QUESTION_STATUSES = ['open', 'answered', 'resolved', 'cancelled'] as const
export type QuestionStatus = (typeof QUESTION_STATUSES)[number]

/**
 * 問題的選項（使用者可以直接點）：
 * reassign = 改派給同部門另一個同職能的 agent；restart = 用新對話重做；
 * cancel-item = 取消這個工作項目；instruct = 文字指示（寫在 answer）；
 * doc-fix = 文件錯了，請文件部門改；dev-fix = 實作錯了，開工作項目給開發
 */
export const QUESTION_CHOICE_IDS = [
  'reassign',
  'restart',
  'cancel-item',
  'instruct',
  'doc-fix',
  'dev-fix',
  /** #94 整體驗收沒過也照現在的結果寫完成報告（沒過的項目列給使用者） */
  'accept-anyway',
] as const
export type QuestionChoiceId = (typeof QUESTION_CHOICE_IDS)[number]
export const questionChoiceSchema = z
  .object({
    id: z.enum(QUESTION_CHOICE_IDS),
    label: z.string().min(1).max(200),
    /** reassign：改派給哪個 agent */
    agentId: idSchema.nullable().default(null),
  })
  .strict()
export type QuestionChoice = z.infer<typeof questionChoiceSchema>

export const caseQuestionSchema = z
  .object({
    id: z.string().min(1).max(100),
    caseId: z.string().min(1).max(100),
    companyId: idSchema,
    kind: z.enum(QUESTION_KINDS),
    /** 提出問題的部門與 agent */
    askedBy: z.object({ departmentId: idSchema, agentId: idSchema.nullable() }).strict(),
    /** 由哪個部門轉給使用者（null = 提問的部門自己可以直接找使用者） */
    via: z.object({ departmentId: idSchema, agentId: idSchema.nullable() }).strict().nullable(),
    text: text(4000).min(1),
    status: z.enum(QUESTION_STATUSES),
    answer: text(20_000).nullable(),
    stepId: z.string().nullable(),
    workItemId: idSchema.nullable(),
    /** 回答後要接著做的事的補充（例如退件要送回哪個部門） */
    note: text(2000).nullable(),
    /** 使用者可以直接點的選項（沒有就是單純回答文字） */
    choices: z.array(questionChoiceSchema).default([]),
    /** 使用者選了哪個 */
    choice: z.enum(QUESTION_CHOICE_IDS).nullable().default(null),
    createdAt: iso,
    answeredAt: iso.nullable(),
    lastReminderAt: iso.nullable(),
    reminderCount: z.number().int().min(0),
  })
  .strict()
export type CaseQuestion = z.infer<typeof caseQuestionSchema>

/**
 * 確認關卡：plan = 規劃書確認（userGate，舊版設定）；architecture = 架構文件核准（userGate，#88）；
 * close = 結案確認；change = 需求變更（看過影響評估才改）；
 * skill = 外來技能過了審查與驗證，等使用者點頭才放進共用技能庫（#69）
 */
export const GATE_KINDS = ['plan', 'architecture', 'close', 'change', 'skill'] as const
export const GATE_STATUSES = ['open', 'approved', 'returned', 'cancelled'] as const
export const caseGateSchema = z
  .object({
    id: z.string().min(1).max(100),
    caseId: z.string().min(1).max(100),
    companyId: idSchema,
    kind: z.enum(GATE_KINDS),
    flowId: idSchema.nullable(),
    nodeId: idSchema.nullable(),
    /** 要確認的那份交接單（規劃書／完成報告） */
    handoffId: z.string().nullable(),
    options: z.array(planOptionSchema),
    status: z.enum(GATE_STATUSES),
    chosenOptionId: idSchema.nullable(),
    comment: text(20_000).nullable(),
    /** 公司設定不用確認時自動通過 */
    auto: z.boolean(),
    /** change 關卡：對應的變更單 */
    changeRequestId: z.string().nullable().default(null),
    /** skill 關卡：哪個技能、哪一版（POST /api/skills/:skillId/approve｜reject） */
    skillId: idSchema.nullable().default(null),
    skillVersion: z.string().max(60).nullable().default(null),
    /** 給使用者看的說明（例如影響評估摘要） */
    detail: text(8000).nullable().default(null),
    createdAt: iso,
    resolvedAt: iso.nullable(),
    lastReminderAt: iso.nullable(),
    reminderCount: z.number().int().min(0),
  })
  .strict()
export type CaseGate = z.infer<typeof caseGateSchema>

/* ───────── #94 整體驗收 ───────── */

export const ACCEPTANCE_ROUND_STATUSES = [
  /** 驗證部門正在驗 */
  'running',
  /** 每一項都沒有不過（無法驗證的列給使用者） */
  'passed',
  /** 有不過的：平台開了修正工作項目（或在等使用者決定） */
  'failed',
  /** 使用者決定不修了，照現在的結果寫完成報告 */
  'accepted',
  /** 中途有新工作（需求變更、取消）這一輪不算 */
  'cancelled',
  /** 驗完之後又有新工作（需求變更、結案前退回、文件對不上要改實作）：全部做完要再驗一次 */
  'superseded',
] as const
export type AcceptanceRoundStatus = (typeof ACCEPTANCE_ROUND_STATUSES)[number]

export const acceptanceResultSchema = z
  .object({
    id: idSchema,
    text: text(4000),
    result: z.enum(['pass', 'fail', 'not-verifiable']),
    evidence: text(4000).default(''),
    howVerified: text(4000).default(''),
    fixRole: idSchema.nullable().default(null),
    fixHint: text(4000).default(''),
    /** 哪些驗證的人驗了這一項（agent id） */
    by: z.array(idSchema).default([]),
  })
  .strict()
export type AcceptanceCriterionResult = z.infer<typeof acceptanceResultSchema>

export const acceptanceRoundSchema = z
  .object({
    round: z.number().int().min(1),
    status: z.enum(ACCEPTANCE_ROUND_STATUSES),
    /** 這一輪照哪一版需求文件驗（沒有需求文件 = null，改用工作項目的完成條件） */
    requirementVersion: z.number().int().nullable().default(null),
    /** 平台列的驗收條件（編號＋原文） */
    criteria: z.array(z.object({ id: idSchema, text: text(4000) }).strict()).default([]),
    /** 平台列驗收條件的交接單 */
    criteriaHandoffId: z.string().nullable().default(null),
    /** 這一輪誰要驗（依序）：測試工程師；案件有畫面再加畫面驗證員 */
    verifiers: z
      .array(
        z
          .object({
            departmentId: idSchema,
            agentId: idSchema,
            /** 驗收報告的交接單（還沒交 = null） */
            handoffId: z.string().nullable().default(null),
          })
          .strict(),
      )
      .default([]),
    /** 彙整後每一項的結果（有人說不過就是不過；有人說過、沒人說不過就是過；都驗不了就是無法驗證） */
    results: z.array(acceptanceResultSchema).default([]),
    /** 在 main 上跑的完整測試 */
    fullTests: z
      .array(
        z
          .object({
            agentId: idSchema,
            command: text(500),
            passed: z.boolean(),
            summary: text(4000).default(''),
          })
          .strict(),
      )
      .default([]),
    /** 這一輪不過，平台開的修正工作項目 */
    fixWorkItemIds: z.array(z.string()).default([]),
    /** 平台彙整結果的交接單 */
    summaryHandoffId: z.string().nullable().default(null),
    startedAt: iso,
    finishedAt: iso.nullable().default(null),
  })
  .strict()
export type AcceptanceRound = z.infer<typeof acceptanceRoundSchema>

/** 一輪整體驗收的數字（給結案確認、Telegram、網頁用） */
export function acceptanceCounts(r: Pick<AcceptanceRound, 'results'>): {
  total: number
  pass: number
  fail: number
  notVerifiable: number
} {
  return {
    total: r.results.length,
    pass: r.results.filter((x) => x.result === 'pass').length,
    fail: r.results.filter((x) => x.result === 'fail').length,
    notVerifiable: r.results.filter((x) => x.result === 'not-verifiable').length,
  }
}

/**
 * 整體驗收的白話摘要（完成報告與結案確認用）：第幾輪、幾項通過、完整測試、
 * 無法驗證的項目逐項列出（請使用者自己確認）、使用者決定不修的不過項目
 */
export function describeAcceptance(r: AcceptanceRound): string {
  const n = acceptanceCounts(r)
  const head =
    r.status === 'accepted'
      ? `整體驗收（第 ${r.round} 輪）：還有 ${n.fail} 項不過，你決定照現在的結果結案`
      : r.status === 'passed'
        ? `整體驗收通過（第 ${r.round} 輪）`
        : r.status === 'failed'
          ? `整體驗收沒過（第 ${r.round} 輪）`
          : `整體驗收（第 ${r.round} 輪）`
  const lines = [
    `${head}：${n.total} 項驗收條件，${n.pass} 項通過、${n.fail} 項不過、${n.notVerifiable} 項無法驗證${r.requirementVersion ? `（照需求文件 v${r.requirementVersion}）` : ''}`,
    ...r.fullTests.map(
      (t) =>
        `完整測試（${t.agentId}）：${t.command} → ${t.passed ? '通過' : '沒過'}${t.summary ? `（${t.summary}）` : ''}`,
    ),
  ]
  const failed = r.results.filter((x) => x.result === 'fail')
  if (failed.length > 0) {
    lines.push('不過的項目：')
    for (const x of failed) lines.push(`- ${x.id} ${x.text}：${x.evidence || '（沒寫）'}`)
  }
  const nv = r.results.filter((x) => x.result === 'not-verifiable')
  if (nv.length > 0) {
    lines.push('無法驗證、請你自己確認的項目：')
    for (const x of nv) lines.push(`- ${x.id} ${x.text}：${x.howVerified || '（沒寫原因）'}`)
  }
  return lines.join('\n')
}

/* ───────── 案件 ───────── */

/**
 * 案件狀態：
 * active = 進行中（可能有部門在等使用者回答，看 questions）；
 * waiting_plan_approval = 規劃書等使用者確認；waiting_architecture_approval = 架構文件等使用者核准（#88）；
 * waiting_close_approval = 完成報告等使用者點頭結案；closed = 已結案；cancelled = 已取消
 */
/* ───────── #101 案件種類、優化目標、基準 ───────── */

/** 案件種類：standard = 一般（做功能、改東西）；optimize = 優化案件（整個案件都是優化，由優化工程師主導） */
export const CASE_KINDS = ['standard', 'optimize'] as const
export type CaseKind = (typeof CASE_KINDS)[number]
export const CASE_KIND_NAMES: Record<CaseKind, string> = { standard: '一般', optimize: '優化' }

/** 優化案件可以勾的範圍：效能、重構、套件、補測試 */
export const OPTIMIZE_GOAL_SCOPES = [...OPTIMIZATION_SCOPES, 'tests'] as const
export type OptimizeGoalScope = (typeof OPTIMIZE_GOAL_SCOPES)[number]
export const OPTIMIZE_GOAL_SCOPE_NAMES: Record<OptimizeGoalScope, string> = {
  performance: '效能',
  refactor: '重構',
  dependencies: '套件',
  tests: '補測試',
}

export const caseGoalsSchema = z
  .object({
    /** 使用者寫的優化目標（白話） */
    text: text(20_000),
    scopes: z.array(z.enum(OPTIMIZE_GOAL_SCOPES)).max(4).default([]),
  })
  .strict()
export type CaseGoals = z.infer<typeof caseGoalsSchema>

/**
 * 基準：running = 測試工程師正在跑；done = 跑完了（結果在下面）；
 * skipped = 沒有跑（沒有可以跑的人、案件取消）；failed = 跑不出結果（報告一直不合格、工作失敗），案件照常繼續、沒有基準可以比
 */
export const BASELINE_STATUSES = ['running', 'done', 'skipped', 'failed'] as const
export const caseBaselineSchema = z
  .object({
    status: z.enum(BASELINE_STATUSES),
    /** 跑基準時 main 的 commit（平台看不到就是 null） */
    commit: z.string().max(100).nullable().default(null),
    stepId: z.string().nullable().default(null),
    handoffId: z.string().nullable().default(null),
    commands: z.array(baselineCommandSchema).max(30).default([]),
    /** 測試跑不跑得起來（跑不起來 = 之後測試沒過不算在案件上，但會列成「無法驗證」） */
    testsRunnable: z.boolean().default(false),
    /** 基準就已經失敗的測試 */
    failingTests: z.array(z.string().max(500)).max(1000).default([]),
    /** 這個環境沒辦法驗證的東西 */
    notVerifiable: z.array(z.string().max(4000)).max(100).default([]),
    stack: text(4000).default(''),
    /** 沒有跑或跑不出結果的原因 */
    note: text(4000).default(''),
    /** 已經把「無法驗證的東西」告訴過使用者（架構核准關卡或另外的通知） */
    notifiedUser: z.boolean().default(false),
    startedAt: iso,
    finishedAt: iso.nullable().default(null),
  })
  .strict()
export type CaseBaseline = z.infer<typeof caseBaselineSchema>

export const CASE_STATUSES = [
  'active',
  'waiting_plan_approval',
  'waiting_architecture_approval',
  'waiting_close_approval',
  'closed',
  'cancelled',
] as const
export type CaseStatus = (typeof CASE_STATUSES)[number]

export const timelineEntrySchema = z
  .object({
    at: iso,
    type: z.string().min(1).max(50),
    message: text(4000),
    handoffId: z.string().nullable(),
    questionId: z.string().nullable(),
    gateId: z.string().nullable(),
    stepId: z.string().nullable(),
    runId: z.string().nullable(),
  })
  .strict()
export type TimelineEntry = z.infer<typeof timelineEntrySchema>

/* ───────── 需求文件版本、需求變更、改派、文件對不上 ───────── */

/**
 * 需求文件版本（每次負責需求文件的部門交出需求文件就多一版；需求變更的草稿也算一版，使用者不同意就標 declined）
 * current = 現在用的；superseded = 被新版取代；proposed = 需求變更的草稿，等使用者點頭；declined = 使用者不同意
 */
export const REQUIREMENT_VERSION_STATUSES = [
  'current',
  'superseded',
  'proposed',
  'declined',
] as const
export const requirementVersionSchema = z
  .object({
    version: z.number().int().min(1),
    status: z.enum(REQUIREMENT_VERSION_STATUSES),
    createdAt: iso,
    /** 為什麼改（第一版：初版） */
    reason: text(4000),
    departmentId: idSchema,
    agentId: idSchema.nullable(),
    /** 跟上一個 current 版本比，改了什麼 */
    diffSummary: text(4000),
    /** 產生這一版的交接單 */
    handoffId: z.string(),
    changeRequestId: z.string().nullable(),
    /** 使用者點頭／不同意的時間（需求變更才有） */
    decidedAt: iso.nullable(),
  })
  .strict()
export type RequirementVersion = z.infer<typeof requirementVersionSchema>

/**
 * 需求變更單：drafting = 需求部門更新需求文件中；assessing = 專案經理評估影響中；
 * waiting_user = 等使用者點頭；approved／declined = 使用者決定了；cancelled = 案件結束
 */
export const CHANGE_REQUEST_STATUSES = [
  'drafting',
  'assessing',
  'waiting_user',
  'approved',
  'declined',
  'cancelled',
] as const
export const changeRequestSchema = z
  .object({
    id: z.string().min(1).max(100),
    caseId: z.string().min(1).max(100),
    /** 使用者要改什麼 */
    change: text(20_000).min(1),
    /** 為什麼改 */
    reason: text(4000),
    status: z.enum(CHANGE_REQUEST_STATUSES),
    /** 提出時案件在哪張流程圖 */
    flowId: idSchema,
    /** 需求部門的草稿是第幾版 */
    proposedVersion: z.number().int().min(1).nullable(),
    impact: impactAssessmentSchema.nullable(),
    impactHandoffId: z.string().nullable(),
    gateId: z.string().nullable(),
    comment: text(20_000).nullable(),
    createdAt: iso,
    decidedAt: iso.nullable(),
  })
  .strict()
export type ChangeRequest = z.infer<typeof changeRequestSchema>

/** 改派紀錄：專案經理把某部門的工作從一個 agent 改派給同部門同職能的另一個 agent */
export const reassignmentSchema = z
  .object({
    id: z.string().min(1).max(100),
    at: iso,
    departmentId: idSchema,
    fromAgentId: idSchema.nullable(),
    toAgentId: idSchema,
    workItemId: idSchema.nullable(),
    /** 退件／卡住的計數 key（工作項目 id，或 `flow:<流程 id>`） */
    key: z.string(),
    /** reject = 退件太多次；stuck = 卡太久；user = 使用者選改派 */
    trigger: z.enum(['reject', 'stuck', 'user']),
    reason: text(4000),
    stepId: z.string(),
    handoffId: z.string().nullable(),
  })
  .strict()
export type Reassignment = z.infer<typeof reassignmentSchema>

/**
 * 文件與實際對不上：triage = 專案經理判斷中；doc-fix = 文件部門改文件中；dev-fix = 開發修正中；
 * asked-user = 問使用者；resolved = 處理完；cancelled
 */
export const MISMATCH_STATUSES = [
  'triage',
  'doc-fix',
  'dev-fix',
  'asked-user',
  'resolved',
  'cancelled',
] as const
export const caseMismatchSchema = mismatchReportSchema
  .extend({
    id: z.string().min(1).max(100),
    caseId: z.string().min(1).max(100),
    status: z.enum(MISMATCH_STATUSES),
    classification: z.enum(MISMATCH_CLASSIFICATIONS).nullable(),
    reportedBy: z.object({ departmentId: idSchema, agentId: idSchema.nullable() }).strict(),
    /** 文件部門回報的那份交接單 */
    handoffId: z.string(),
    /** 開發修正時的工作項目 */
    workItemId: idSchema.nullable(),
    questionId: z.string().nullable(),
    resolution: text(4000).nullable(),
    createdAt: iso,
    resolvedAt: iso.nullable(),
  })
  .strict()
export type CaseMismatch = z.infer<typeof caseMismatchSchema>

/* ───────── 假 agent 的案件劇本 ───────── */

/** 假劇本的一條規則：第幾次派給某部門（可限定工作項目）時交出什麼 */
export const fakeRuleSchema = z
  .object({
    department: idSchema,
    agent: idSchema.optional(),
    /** 這個部門在這個案件（同一工作項目）第幾次被派到（1 起算）；不填 = 每次 */
    nth: z.number().int().min(1).optional(),
    /** 第幾個工作項目（1 起算）；不填 = 不限 */
    workItem: z.number().int().min(1).optional(),
    /** 只在案件需要畫面時才套用 */
    when: z.enum(['needsUi']).optional(),
    /** 限定步驟種類（main／request／copy…）；不填 = 只套用在 main 與 request */
    stepKind: z.enum(STEP_KINDS).optional(),
    /** 只在案件目前在這張流程圖時套用 */
    flow: idSchema.optional(),
    /** 這條規則只套用一次（第一次符合時） */
    once: z.boolean().optional(),
    decision: z.enum(HANDOFF_DECISIONS).default('pass'),
    rejectReason: text(4000).optional(),
    question: text(4000).optional(),
    requests: z.array(handoffRequestSchema).max(10).optional(),
    needsUi: z.boolean().optional(),
    /** 規劃書給幾個方案（測試不合格的規劃書用） */
    options: z.number().int().min(0).max(5).optional(),
    /** 這次 run 失敗（測試用） */
    fail: z.boolean().optional(),
    /**
     * 案件負責部門評估需求變更時的假影響評估：workItems = 第幾個工作項目要重做（1 起算；不填 = 全部還沒取消的），
     * hours／cost = 估計多花的時間與費用
     */
    impact: z
      .object({
        workItems: z.array(z.number().int().min(1)).max(50).optional(),
        hours: z.number().min(0).max(100_000).default(4),
        cost: z.number().min(0).max(100_000_000).default(2000),
        summary: text(4000).optional(),
      })
      .strict()
      .optional(),
    /** 文件部門這次回報文件與實際對不上（通常配 stepKind: copy） */
    mismatches: z.array(mismatchReportSchema).max(20).optional(),
    /** 案件負責部門判斷文件對不上（stepKind: mismatch-triage）；不填 = doc-wrong */
    classify: z.enum(MISMATCH_CLASSIFICATIONS).optional(),
    /** 技能部門這次交出的技能（#69；配 department 是技能部門）；不填 = 自己寫的示範技能 */
    skill: fakeSkillSpecSchema.optional(),
    /** 資料蒐集部：引用共用研究索引裡其他公司的報告（平台幫假 agent 填 reusedReports） */
    reuseReports: z.boolean().optional(),
    /** 資料蒐集部：直接指定 reusedReports（測試引用不存在或過期的報告用） */
    reusedReports: z.array(fakeReusedReportSchema).max(20).optional(),
    /** #92 驗證／審查這次提出的優化需求（平台開工作項目給優化工程師） */
    optimizationRequests: z.array(optimizationRequestSchema).max(10).optional(),
    /** #92 優化工程師這次的數據：ok（預設，有改善）／missing（沒附）／not-improved（沒有改善） */
    metrics: z.enum(['ok', 'missing', 'not-improved']).optional(),
    /**
     * #94 整體驗收這次的結果（配 stepKind: acceptance）：fail = 第幾項驗收條件不過、交給哪個角色修；
     * notVerifiable = 第幾項無法驗證；omit = 故意漏掉第幾項（測平台會不會退回重交）。都是從 1 開始的序號
     */
    acceptance: z
      .object({
        fail: z
          .array(
            z
              .object({
                criterion: z.number().int().min(1),
                role: idSchema.optional(),
                reason: z.string().max(2000).optional(),
              })
              .strict(),
          )
          .max(100)
          .default([]),
        notVerifiable: z.array(z.number().int().min(1)).max(100).default([]),
        omit: z.array(z.number().int().min(1)).max(100).default([]),
      })
      .strict()
      .optional(),
    /** 專案骨架的程式改動說明故意不附指令（測平台會不會退回重交） */
    omitCommands: z.boolean().optional(),
    /** #105 不用安裝的專案：架構文件與專案骨架的指令 install 寫 null（測平台收不收、後面的人看到什麼） */
    noInstall: z.boolean().optional(),
    /**
     * #101 基準這次的結果（配 stepKind: baseline）：failingTests = 基準就失敗的測試；
     * notRunnable = 專案在這個環境裝不起來（測試跑不了）
     */
    baseline: z
      .object({
        failingTests: z.array(z.string().trim().min(1).max(500)).max(100).default([]),
        notRunnable: z.boolean().default(false),
      })
      .strict()
      .optional(),
    /** #101 需求文件與架構文件這次都不寫可以量的目標 */
    noTargets: z.boolean().optional(),
    /** #101 驗證、整體驗收、優化工程師這次跑測試時沒過的測試（平台拿來跟基準比） */
    failingTests: z.array(z.string().trim().min(1).max(500)).max(100).optional(),
    /** 排程規劃師這次故意不排專案骨架、或漏掉某些驗收條件（測平台會不會退回重排） */
    schedule: z
      .object({
        noScaffold: z.boolean().optional(),
        /** 故意不涵蓋第幾項驗收條件（1 起算） */
        uncovered: z.array(z.number().int().min(1)).max(100).optional(),
      })
      .strict()
      .optional(),
    /**
     * #95：假 agent 這次另外寫的檔案（相對這次工作的工作目錄；`../../x` = 主線工作樹的 x）。
     * 用來測「工程師動到主線工作樹 → 平台還原、退件」；只有平台開著假 agent 的檔案動作時才會真的寫
     */
    fakeWrites: z
      .array(
        z
          .object({
            path: z.string().trim().min(1).max(500),
            content: z.string().max(20_000).default('假 agent 寫的\n'),
          })
          .strict(),
      )
      .max(20)
      .optional(),
  })
  .strict()
export type FakeRule = z.infer<typeof fakeRuleSchema>

export const fakeCaseScriptSchema = z
  .object({
    /** 每個假 agent 用幾次工具 */
    steps: z.number().int().min(1).max(20).default(2),
    /** 每步幾毫秒 */
    stepMs: z.number().int().min(0).max(600_000).default(300),
    /** 規劃書的方案數（預設 3） */
    options: z.number().int().min(0).max(5).default(3),
    /** 規劃書的工作項目 */
    workItems: z
      .array(
        z
          .object({
            title: z.string().trim().min(1).max(200),
            doneWhen: text(4000).default(''),
            /** #88 排程：角色（db／backend／frontend／ui-ux…）；不填 = 照順序輪流 */
            role: idSchema.optional(),
            /** #88 排程：依賴第幾個工作項目（1 起算） */
            dependsOn: z.array(z.number().int().min(1)).max(20).optional(),
            priority: z.enum(WORK_ITEM_PRIORITIES).optional(),
            estimateHours: z.number().positive().max(10_000).optional(),
            dueAfterHours: z.number().positive().max(100_000).optional(),
            estimateMinutes: z.number().positive().max(600_000).optional(),
            dueAfterMinutes: z.number().positive().max(6_000_000).optional(),
            /** 這一項是專案骨架（不寫：需要骨架時假排程自己把第一個寫程式的工作項目當骨架） */
            scaffold: z.boolean().optional(),
            /** 這一項完成哪些驗收條件（ac-N）；整份劇本都沒寫 = 假排程自己把每一項都排到 */
            covers: z.array(idSchema).max(300).optional(),
            /** #101 優化案件：這一項會改變行為時寫改了什麼 */
            behaviourChange: z.string().trim().max(2000).optional(),
            /** #92：role 是 optimization 時的目標、範圍、跟畫面有沒有關 */
            optimization: z
              .object({
                target: z.string().trim().min(1).max(500),
                scope: z.enum(OPTIMIZATION_SCOPES).default('performance'),
                ui: z.boolean().default(false),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .min(1)
      .max(20)
      .default([
        { title: '工作項目 1：主要功能', doneWhen: '功能可以操作、自動測試通過' },
        { title: '工作項目 2：畫面與說明', doneWhen: '畫面與設計稿一致、說明寫好' },
      ]),
    rules: z.array(fakeRuleSchema).max(200).default([]),
  })
  .strict()
export type FakeCaseScript = z.infer<typeof fakeCaseScriptSchema>
/** 劇本檔（公司設定資料夾裡選用的 fake-scenario.json） */
export const fakeScenarioFileSchema = fakeCaseScriptSchema.extend({
  schemaVersion: z.literal(1),
})
export type FakeScenarioFile = z.infer<typeof fakeScenarioFileSchema>

export const flowCaseSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().min(1).max(100),
    companyId: idSchema,
    title: z.string().min(1).max(200),
    /** 使用者提出的想法或工作 */
    idea: text(20_000).min(1),
    status: z.enum(CASE_STATUSES),
    /** 目前在哪張流程圖（flows.json 的 flow id） */
    flowId: idSchema,
    needsUi: z.boolean(),
    /** 使用者在規劃確認選的方案 */
    chosenOptionId: idSchema.nullable(),
    /** 使用者確認過的規劃書（#88 起：使用者核准過的架構文件） */
    approvedPlanHandoffId: z.string().nullable(),
    /** #88：通過平台檢查、直接派工的排程（工作項目、角色、依賴、優先程度） */
    scheduleHandoffId: z.string().nullable().default(null),
    /** #88：開工時間（排程通過檢查的時間）；工作項目的預計完成時間從這裡算 */
    scheduleStartedAt: iso.nullable().default(null),
    mode: z.enum(['fake', 'claude']),
    fake: fakeCaseScriptSchema.nullable(),
    steps: z.array(flowStepSchema),
    workItems: z.array(workItemSchema),
    handoffs: z.array(handoffSchema),
    questions: z.array(caseQuestionSchema),
    gates: z.array(caseGateSchema),
    timeline: z.array(timelineEntrySchema),
    /** 退件次數（key = 工作項目 id，或 `flow:<流程 id>`）；找過使用者後歸零 */
    rejectCounts: z.record(z.string(), z.number().int().min(0)),
    /** 每個部門（＋工作項目）被派到幾次（假劇本的 nth 用） */
    dispatchCounts: z.record(z.string(), z.number().int().min(0)),
    /** 需求文件的版本紀錄（哪天、為什麼改、誰改、改了什麼） */
    requirementVersions: z.array(requirementVersionSchema).default([]),
    /** 使用者中途改需求的變更單 */
    changeRequests: z.array(changeRequestSchema).default([]),
    /** 改派紀錄 */
    reassignments: z.array(reassignmentSchema).default([]),
    /** 文件部門回報的「文件與實際對不上」 */
    mismatches: z.array(caseMismatchSchema).default([]),
    /**
     * #92：已經處理過整體優化的優先程度組（例如 must = 必要的工作項目都合併後，排過或略過了一次整體優化）；
     * 每組只處理一次
     */
    holisticPasses: z.array(z.enum(WORK_ITEM_PRIORITIES)).default([]),
    /** #94 整體驗收的每一輪（舊的案件檔沒有 = 空的） */
    acceptanceRounds: z.array(acceptanceRoundSchema).default([]),
    /** #101 案件種類（舊的案件檔沒有 = 一般） */
    kind: z.enum(CASE_KINDS).default('standard'),
    /** #101 優化案件的目標（一般案件是 null） */
    goals: caseGoalsSchema.nullable().default(null),
    /** #101 開案時公司工作區已經有專案（接手現有專案的流程：先看現況、跑基準、不排骨架） */
    existingProject: z.boolean().default(false),
    /** #101 基準（沒有跑過就是 null） */
    baseline: caseBaselineSchema.nullable().default(null),
    /** #100 推回 GitHub 的 PR（沒推過就是 null） */
    pullRequest: casePullRequestSchema.nullable().default(null),
    nextSeq: z.number().int().min(1),
    createdAt: iso,
    updatedAt: iso,
    closedAt: iso.nullable(),
  })
  .strict()
export type FlowCase = z.infer<typeof flowCaseSchema>

export interface CaseSummary {
  id: string
  companyId: string
  title: string
  status: CaseStatus
  flowId: string
  openQuestions: number
  openGates: number
  workItems: { total: number; done: number }
  /** 現在用的需求文件版本（還沒有就是 null） */
  requirementVersion: number | null
  /** #101 案件種類（舊資料沒有 = 一般） */
  kind?: CaseKind
  /** #100 推回 GitHub 的 PR 網址 */
  pullRequestUrl?: string | null
  createdAt: string
  updatedAt: string
}

export const caseSummarySchema = z
  .object({
    id: z.string(),
    companyId: idSchema,
    title: z.string(),
    status: z.enum(CASE_STATUSES),
    flowId: idSchema,
    openQuestions: z.number().int().min(0),
    openGates: z.number().int().min(0),
    workItems: z.object({ total: z.number().int(), done: z.number().int() }).strict(),
    requirementVersion: z.number().int().nullable(),
    kind: z.enum(CASE_KINDS).optional(),
    pullRequestUrl: z.string().nullable().optional(),
    createdAt: iso,
    updatedAt: iso,
  })
  .strict()

export function summarizeCase(c: FlowCase): CaseSummary {
  return {
    id: c.id,
    companyId: c.companyId,
    title: c.title,
    status: c.status,
    flowId: c.flowId,
    openQuestions: c.questions.filter((q) => q.status === 'open').length,
    openGates: c.gates.filter((g) => g.status === 'open').length,
    workItems: {
      total: c.workItems.filter((w) => w.status !== 'cancelled').length,
      done: c.workItems.filter((w) => w.status === 'done').length,
    },
    requirementVersion: c.requirementVersions.find((v) => v.status === 'current')?.version ?? null,
    kind: c.kind,
    pullRequestUrl: c.pullRequest?.url ?? null,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  }
}

/* ───────── 平台事件（SSE） ───────── */

export const flowPlatformEventSchemas = [
  z.object({ type: z.literal('case.updated'), case: caseSummarySchema }).strict(),
  z
    .object({
      type: z.literal('case.timeline'),
      caseId: z.string(),
      companyId: idSchema,
      entry: timelineEntrySchema,
    })
    .strict(),
  z.object({ type: z.literal('handoff.created'), handoff: handoffSchema }).strict(),
  z.object({ type: z.literal('question.opened'), question: caseQuestionSchema }).strict(),
  /** 問題被回答、自動解除或取消 */
  z.object({ type: z.literal('question.updated'), question: caseQuestionSchema }).strict(),
  z.object({ type: z.literal('gate.opened'), gate: caseGateSchema }).strict(),
  z.object({ type: z.literal('gate.resolved'), gate: caseGateSchema }).strict(),
  /** 有東西在等使用者，每天提醒一次（Telegram 通知 #68 之後聽這個） */
  z
    .object({
      type: z.literal('reminder.due'),
      companyId: idSchema,
      caseId: z.string(),
      itemKind: z.enum(['question', 'gate']),
      itemId: z.string(),
      text: z.string(),
      /** 第幾次提醒 */
      count: z.number().int().min(1),
      at: iso,
    })
    .strict(),
  /** 共用技能庫的技能狀態改變（#69：草稿、審查中、驗證中、等你點頭、已放進技能庫、沒通過） */
  z
    .object({
      type: z.literal('skill.updated'),
      skillId: idSchema,
      version: z.string(),
      status: z.string(),
      at: iso,
    })
    .strict(),
  /** #88 專案經理追進度：排程裡的工作項目過了預計完成時間還沒做完（同一項只發一次） */
  z
    .object({
      type: z.literal('schedule.late'),
      companyId: idSchema,
      caseId: z.string(),
      workItemId: idSchema,
      title: z.string(),
      dueAt: iso,
      text: z.string(),
      at: iso,
    })
    .strict(),
  /** 文件部門交出新的交接文件與白話摘要（#69） */
  z
    .object({
      type: z.literal('documents.updated'),
      companyId: idSchema,
      caseId: z.string(),
      version: z.number().int().min(1),
      at: iso,
    })
    .strict(),
] as const

/* ───────── API ───────── */

export const createCaseRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    /** 想法或工作；優化案件可以不填（用 goals.text） */
    idea: z.string().trim().max(20_000).optional(),
    /** #101 案件種類：standard（預設，一般）／optimize（優化案件） */
    kind: z.enum(CASE_KINDS, { error: `kind 只能是 ${CASE_KINDS.join('、')}` }).optional(),
    /** #101 優化案件的目標：白話的目標＋可以勾的範圍 */
    goals: z
      .object({
        text: z.string().trim().max(20_000).optional(),
        scopes: z
          .array(
            z.enum(OPTIMIZE_GOAL_SCOPES, {
              error: `scopes 只能是 ${OPTIMIZE_GOAL_SCOPES.join('、')}`,
            }),
          )
          .max(4)
          .optional(),
      })
      .strict()
      .optional(),
    /** 假 agent 劇本（fake 模式）；不填就用公司設定資料夾的 fake-scenario.json，沒有就全部「過」 */
    fake: fakeCaseScriptSchema.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const idea = (v.idea ?? '').trim()
    const goal = (v.goals?.text ?? '').trim()
    if (v.kind === 'optimize') {
      if (idea === '' && goal === '')
        ctx.addIssue({ code: 'custom', path: ['goals', 'text'], message: '優化目標不能是空的' })
    } else {
      if (idea === '')
        ctx.addIssue({ code: 'custom', path: ['idea'], message: '想法或工作不能是空的' })
      if (v.goals !== undefined)
        ctx.addIssue({
          code: 'custom',
          path: ['goals'],
          message: 'goals 只有優化案件（kind=optimize）才能填',
        })
    }
  })
export type CreateCaseRequest = z.input<typeof createCaseRequestSchema>

export const answerQuestionRequestSchema = z
  .object({
    answer: z.string().trim().max(20_000).optional(),
    /** 選問題的選項（escalation、mismatch 問題才有） */
    choice: z.enum(QUESTION_CHOICE_IDS).optional(),
    /** choice=reassign 時指定改派給誰（不填用選項裡的） */
    agentId: idSchema.optional(),
  })
  .strict()
  .refine(
    (b) =>
      (b.answer !== undefined && b.answer.length > 0) ||
      (b.choice !== undefined && b.choice !== 'instruct'),
    { error: '回答不能是空的', path: ['answer'] },
  )
export type AnswerQuestionRequest = z.input<typeof answerQuestionRequestSchema>
/** 使用者中途改需求 */
export const changeRequestCreateSchema = z
  .object({
    change: z.string().trim().min(1, { error: '要寫想改什麼' }).max(20_000),
    reason: z.string().trim().max(4000).optional(),
  })
  .strict()
export const decideChangeRequestSchema = z
  .object({ comment: z.string().trim().max(20_000).optional() })
  .strict()
export const approvePlanRequestSchema = z
  .object({ optionId: idSchema.optional(), comment: z.string().max(20_000).optional() })
  .strict()
export const returnRequestSchema = z
  .object({ comment: z.string().trim().min(1, { error: '要寫哪裡要改' }).max(20_000) })
  .strict()

export interface CaseResponse {
  case: FlowCase
}
export interface RequirementVersionsResponse {
  current: number | null
  versions: RequirementVersion[]
  changeRequests: ChangeRequest[]
}
export interface CaseListResponse {
  cases: CaseSummary[]
}
export interface QuestionListResponse {
  questions: CaseQuestion[]
}
/** #88 進度落後的工作項目（專案經理通知過使用者的） */
export interface LateWorkItem {
  companyId: string
  companyName: string
  caseId: string
  caseTitle: string
  workItemId: string
  title: string
  role: string | null
  dueAt: string
  notifiedAt: string
}

/** 待你處理清單：所有公司的問題與確認關卡（#88 另外附進度落後的工作項目，只是通知、不用回答） */
export interface InboxResponse {
  questions: Array<CaseQuestion & { companyName: string; caseTitle: string }>
  gates: Array<CaseGate & { companyName: string; caseTitle: string }>
  late?: LateWorkItem[]
}
