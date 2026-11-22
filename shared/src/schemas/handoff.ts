import { z } from 'zod'
import { idSchema } from './common.ts'
import {
  FORMAT_DETAIL_EXAMPLES,
  OPTIMIZATION_SCOPES,
  WORK_ITEM_PRIORITIES,
  checkDeliverableDetails,
  isKnownFormat,
  optimizationRequestSchema,
} from './deliverableDetails.ts'
import type { FormatDetails, KnownFormatId } from './deliverableDetails.ts'

/**
 * 交付與交接格式（#64 流程引擎）。
 *
 * agent 記憶不互通，部門之間只能靠交付內容接手；所以每份交付固定有
 * 「做了什麼／還缺什麼／要注意什麼」三段，加上該部門交付格式（departments.json 的
 * deliverableFormats）規定的段落。
 *
 * - Deliverable：agent 做完一件工作交出的結構化結果（runner 用 `deliverable` 事件回報）
 * - Handoff（見 flowCase.ts）：平台把交付變成一份交接單，寫明從誰到誰、哪個案件、哪個工作項目
 */

/** 交付的結論：pass = 過／做完交下一關；reject = 退件；question = 有問題要問使用者 */
export const HANDOFF_DECISIONS = ['pass', 'reject', 'question'] as const
export type HandoffDecision = (typeof HANDOFF_DECISIONS)[number]

/**
 * 交付裡可以順便提出的請求（不經過專案經理，部門之間直接找）：
 * - query：查詢單（例如需求 → 需求資料蒐集、規劃 → 技術資料蒐集），對方做完交回
 * - discuss：來回討論（例如規劃 ⇄ 設計），對方做完交回
 * - notify：通知（例如需求要有畫面 → 通知設計），不等回覆
 * - skill：技能需求單，任何部門都能找有 reachableFromAnyDepartment 的部門（技能部門）
 * query／discuss／notify 必須是流程圖上這個節點有的邊；skill 不畫在圖上。
 */
export const REQUEST_KINDS = ['query', 'discuss', 'notify', 'skill'] as const
export type RequestKind = (typeof REQUEST_KINDS)[number]

const shortText = z.string().max(4000)
const longText = z.string().max(20_000)

export const deliverableSectionSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    body: longText,
  })
  .strict()
export type DeliverableSection = z.infer<typeof deliverableSectionSchema>

export const handoffRequestSchema = z
  .object({
    kind: z.enum(REQUEST_KINDS),
    /** 找哪個部門 */
    to: idSchema,
    /** 部門裡指定哪個 agent（不填就照流程圖節點，或部門第一個有空的） */
    agent: idSchema.optional(),
    /** 要問什麼、為什麼問 */
    ask: shortText.min(1),
  })
  .strict()
export type HandoffRequest = z.infer<typeof handoffRequestSchema>

/** 規劃書的方案（每份規劃書 2～3 個，剛好一個標「建議」） */
export const planOptionSchema = z
  .object({
    id: idSchema,
    title: z.string().trim().min(1).max(200),
    summary: shortText,
    recommended: z.boolean(),
  })
  .strict()
export type PlanOption = z.infer<typeof planOptionSchema>

/**
 * 規劃書／排程的工作項目（之後由專案經理變成工作單）。
 * #88 排程規劃師另外要填：role（交給哪種工程師）、dependsOn（依賴哪些工作項目，合併進 main 才開工）、
 * priority（必要／重要／加分）、estimateMinutes（估計幾分鐘，agent 的時間）、dueAfterMinutes（預計開工後第幾分鐘完成，
 * 追進度用）。舊的 estimateHours／dueAfterHours 照樣讀（舊案件、舊設定）。
 * scaffold：這一項是專案骨架（公司工作區還沒有專案時一定要有一個）；covers：這一項完成哪些驗收條件（ac-N）
 */
export const workItemSpecSchema = z
  .object({
    id: idSchema,
    title: z.string().trim().min(1).max(200),
    /** 怎樣算做完 */
    doneWhen: shortText,
    role: idSchema.optional(),
    dependsOn: z.array(idSchema).max(50).optional(),
    priority: z.enum(WORK_ITEM_PRIORITIES).optional(),
    estimateHours: z.number().positive().max(10_000).optional(),
    dueAfterHours: z.number().positive().max(100_000).optional(),
    estimateMinutes: z.number().positive().max(600_000).optional(),
    dueAfterMinutes: z.number().positive().max(6_000_000).optional(),
    scaffold: z.boolean().optional(),
    covers: z.array(idSchema).max(300).optional(),
    /**
     * #101 優化案件：這一項**會改變行為**時寫改了什麼（優化案件裡 db／backend／frontend 的工作項目一定要寫；
     * 不改變行為的交給 optimization 或 test）
     */
    behaviourChange: z.string().trim().max(2000).optional(),
    /**
     * #92：role 是 optimization（優化工程師）時的目標：要達到什麼、範圍（效能／重構／拿掉套件）、
     * 跟畫面有沒有關係（有的話由畫面驗證員驗證）。不寫就用 title 當目標、範圍效能
     */
    optimization: z
      .object({
        target: z.string().trim().min(1).max(500),
        scope: z.enum(OPTIMIZATION_SCOPES).default('performance'),
        ui: z.boolean().default(false),
      })
      .strict()
      .optional(),
  })
  .strict()
export type WorkItemSpec = z.infer<typeof workItemSpecSchema>

/**
 * 專案經理對「需求中途改了」的影響評估：哪些已做的要重做、多花多少時間與費用。
 * 使用者看了這份評估點頭才改。
 */
export const impactAssessmentSchema = z
  .object({
    /** 白話摘要 */
    summary: shortText,
    /** 受影響、要重做的工作項目 id（圖 2）；圖 1 是空的（回到規劃重做） */
    affectedWorkItemIds: z.array(idSchema).max(50).default([]),
    /** 要重做的事（步驟或工作項目，白話） */
    redo: z.array(shortText).max(50).default([]),
    /** 估計多花幾小時 */
    extraHours: z.number().min(0).max(100_000),
    /** 估計多花多少錢 */
    extraCost: z.number().min(0).max(100_000_000),
    currency: z.string().trim().min(1).max(10).default('TWD'),
  })
  .strict()
export type ImpactAssessment = z.infer<typeof impactAssessmentSchema>

/** 文件部門發現「文件與實際對不上」的回報（一份交付可以有好幾筆） */
export const mismatchReportSchema = z
  .object({
    /** 哪份文件（例如「操作說明 第 3 節」） */
    document: z.string().trim().min(1).max(500),
    /** 文件上寫的 */
    says: shortText.min(1),
    /** 實際的情況 */
    reality: shortText.min(1),
    /** 證據（工作紀錄 run id、檔案路徑、交接單 id 等） */
    evidence: z.string().max(1000).default(''),
  })
  .strict()
export type MismatchReport = z.infer<typeof mismatchReportSchema>

/**
 * 專案經理對「文件與實際對不上」的判斷：
 * doc-wrong = 文件寫錯了（文件部門改文件）；impl-wrong = 做出來的不對（開工作項目給開發）；
 * unclear = 判斷不了（問使用者）
 */
export const MISMATCH_CLASSIFICATIONS = ['doc-wrong', 'impl-wrong', 'unclear'] as const
export type MismatchClassification = (typeof MISMATCH_CLASSIFICATIONS)[number]

/** agent 交出的結構化交付 */
export const deliverableSchema = z
  .object({
    decision: z.enum(HANDOFF_DECISIONS),
    /** 用哪種交付格式（departments.json 的 deliverableFormats id） */
    formatId: idSchema,
    /** 做了什麼 */
    done: longText,
    /** 還缺什麼 */
    missing: longText,
    /** 要注意什麼 */
    notes: longText,
    /** 交付格式規定的其他段落 */
    sections: z.array(deliverableSectionSchema).max(50).default([]),
    /** decision=reject 時：退件原因（缺了什麼、哪裡不對） */
    rejectReason: shortText.nullable().default(null),
    /** decision=question 時：要問使用者的問題（一次只問一題） */
    question: shortText.nullable().default(null),
    requests: z.array(handoffRequestSchema).max(10).default([]),
    /** 需求部門判斷這個案件要不要畫面（要的話設計部門參與） */
    needsUi: z.boolean().nullable().default(null),
    /** 規劃書的方案（交給使用者確認關卡時必填 2～3 個） */
    options: z.array(planOptionSchema).max(5).default([]),
    /** 規劃書的工作項目清單 */
    workItems: z.array(workItemSpecSchema).max(50).default([]),
    /** 專案經理做需求變更的影響評估時填 */
    impact: impactAssessmentSchema.nullable().default(null),
    /** 文件部門發現文件與實際對不上時填 */
    mismatches: z.array(mismatchReportSchema).max(20).default([]),
    /** 專案經理判斷「文件與實際對不上」時填 */
    classification: z.enum(MISMATCH_CLASSIFICATIONS).nullable().default(null),
    /**
     * 交付格式的結構化內容（#65，格式見 deliverableDetails.ts 的 FORMAT_DETAIL_SCHEMAS）。
     * 認得的格式 decision=pass 一定要有；不認得的格式（設定檔新增的部門）可以是任何物件或 null
     */
    details: z.record(z.string(), z.unknown()).nullable().default(null),
  })
  .strict()
  .superRefine((d, ctx) => {
    for (const issue of checkDeliverableDetails(d)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message })
    }
  })
export type Deliverable = z.infer<typeof deliverableSchema>

/** 規劃書要給使用者確認時的檢查：2～3 個方案、剛好一個建議、至少一個工作項目；回傳錯誤說明或 null */
export function checkPlanForGate(d: Pick<Deliverable, 'options' | 'workItems'>): string | null {
  if (d.options.length < 2 || d.options.length > 3) {
    return `規劃書要給 2～3 個方案（現在 ${d.options.length} 個）`
  }
  const rec = d.options.filter((o) => o.recommended).length
  if (rec !== 1) return `規劃書要剛好標出一個建議方案（現在 ${rec} 個）`
  if (new Set(d.options.map((o) => o.id)).size !== d.options.length) return '方案 id 重複'
  if (d.workItems.length === 0) return '規劃書要有工作項目清單'
  return null
}

/**
 * 架構文件要給使用者核准時的檢查（#88）：方案可以不給；給了就要 2～3 個、剛好一個建議、id 不重複。
 * 工作項目由排程規劃師之後再排，這裡不要求。回傳錯誤說明或 null
 */
export function checkArchitectureForGate(
  d: Pick<Deliverable, 'options' | 'details' | 'formatId'>,
): string | null {
  if (!d.details) return '架構文件要有 details（系統架構、技術選擇、模組、資料模型、介面、風險）'
  if (d.options.length === 0) return null
  if (d.options.length < 2 || d.options.length > 3) {
    return `架構文件附的方案要 2～3 個（現在 ${d.options.length} 個；不需要選就不要附）`
  }
  const rec = d.options.filter((o) => o.recommended).length
  if (rec !== 1) return `架構文件的方案要剛好標出一個建議（現在 ${rec} 個）`
  if (new Set(d.options.map((o) => o.id)).size !== d.options.length) return '方案 id 重複'
  return null
}

/* ───────── 假 agent 的交付劇本（fake 模式） ───────── */

/** 假劇本：技能部門交出的技能（#69） */
export const fakeSkillSpecSchema = z
  .object({
    id: idSchema,
    name: z.string().trim().min(1).max(200).optional(),
    origin: z.enum(['internal', 'external']).default('internal'),
    sourceUrl: z.url({ protocol: /^https?$/ }).optional(),
    license: z.string().trim().min(1).max(200).optional(),
    version: z.string().trim().min(1).max(50).optional(),
    whenToUse: z.string().trim().min(1).max(4000).optional(),
    steps: z.array(z.string().trim().min(1).max(4000)).min(1).max(50).optional(),
    cautions: z.array(z.string().trim().min(1).max(4000)).max(50).optional(),
  })
  .strict()
export type FakeSkillSpec = z.infer<typeof fakeSkillSpecSchema>

/** 假劇本：資料蒐集部直接指定的 reusedReports（格式同 research-report 的 reusedReports） */
export const fakeReusedReportSchema = z
  .object({
    companyId: idSchema,
    ref: z.string().trim().min(1).max(500),
    kind: z.enum(['tech', 'product']),
    reportDate: z.iso.date(),
    usedAt: z.iso.date(),
    rechecked: z.boolean(),
  })
  .strict()

/**
 * 平台送給假 agent 的「這次要交出什麼」：流程引擎依案件的假劇本決定 decision 等，
 * 假 agent 照部門的交付格式產生一份像樣的交付（composeFakeDeliverable）。
 */
export const fakeResultSpecSchema = z
  .object({
    decision: z.enum(HANDOFF_DECISIONS),
    departmentName: z.string().min(1).max(100),
    formatId: idSchema,
    formatName: z.string().min(1).max(100),
    /** 交付格式的段落標題（從 departments.json 帶過來） */
    sections: z.array(z.string().min(1).max(200)).max(50),
    rejectReason: shortText.optional(),
    question: shortText.optional(),
    requests: z.array(handoffRequestSchema).max(10).optional(),
    needsUi: z.boolean().optional(),
    /** 規劃書要給幾個方案（0 = 不給） */
    options: z.number().int().min(0).max(5).optional(),
    /** 交付裡要列的工作項目 */
    workItems: z.array(workItemSpecSchema).max(50).optional(),
    /** 這次處理的工作項目名稱（給內容用） */
    workItemTitle: z.string().max(200).optional(),
    /** 這次工作的補充說明（例如需求變更的內容），會寫進交付的各段落 */
    context: z.string().max(4000).optional(),
    /** 影響評估（專案經理處理需求變更時） */
    impact: impactAssessmentSchema.optional(),
    /** 文件與實際對不上的回報（文件部門） */
    mismatches: z.array(mismatchReportSchema).max(20).optional(),
    /** 對「文件與實際對不上」的判斷（專案經理） */
    classification: z.enum(MISMATCH_CLASSIFICATIONS).optional(),
    /** agent 的職能標籤（資料蒐集部用來分需求／技術比較） */
    agentSkill: idSchema.optional(),
    /** 技能部門交出的技能（#69） */
    skill: fakeSkillSpecSchema.optional(),
    /** 資料蒐集部引用的其他公司報告（#69；平台從共用研究索引填） */
    reusedReports: z.array(fakeReusedReportSchema).max(20).optional(),
    /** #92 驗證／審查這次提出的優化需求 */
    optimizationRequests: z.array(optimizationRequestSchema).max(10).optional(),
    /** #92 優化工程師的數據：ok = 有改善（預設）；missing = 沒附數據；not-improved = 沒有改善 */
    optimizationMetrics: z.enum(['ok', 'missing', 'not-improved']).optional(),
    /** #92 優化目標（優化工程師的報告用） */
    optimizationTarget: z.string().max(500).optional(),
    /** 這次做的是專案骨架：程式改動說明要附專案的指令（commandsChanged） */
    scaffold: z.boolean().optional(),
    /** 假劇本：專案骨架故意不附指令（測平台會不會退回重交） */
    omitCommands: z.boolean().optional(),
    /** #105 假劇本：不用安裝的專案——架構文件與專案骨架的指令 install 寫 null */
    noInstall: z.boolean().optional(),
    /** #101 假劇本：需求文件與架構文件都不寫可以量的目標（測整體優化會不會略過） */
    noTargets: z.boolean().optional(),
    /** #101 基準報告：基準就失敗的測試、專案是不是裝不起來 */
    baseline: z
      .object({
        failingTests: z.array(z.string().min(1).max(500)).max(100).default([]),
        notRunnable: z.boolean().default(false),
      })
      .strict()
      .optional(),
    /** #101 這次跑測試沒過的測試（驗證、整體驗收、優化工程師的報告） */
    failingTests: z.array(z.string().min(1).max(500)).max(100).optional(),
    /** #101 沒過的測試裡有基準沒有的（= 算這個案件造成的；平台算好給假 agent） */
    testsBlamed: z.boolean().optional(),
    /**
     * #94 整體驗收：平台給的驗收條件（編號＋原文）與假劇本要的結果
     * （fail = 哪幾項不過、交給哪個角色；notVerifiable = 哪幾項無法驗證；omit = 故意漏掉哪幾項）
     */
    acceptance: z
      .object({
        criteria: z.array(z.object({ id: idSchema, text: z.string().max(4000) }).strict()).max(300),
        fail: z
          .array(
            z
              .object({
                id: idSchema,
                role: idSchema.optional(),
                reason: z.string().max(2000).optional(),
              })
              .strict(),
          )
          .max(300)
          .default([]),
        notVerifiable: z.array(idSchema).max(300).default([]),
        omit: z.array(idSchema).max(300).default([]),
      })
      .strict()
      .optional(),
  })
  .strict()
export type FakeResultSpec = z.infer<typeof fakeResultSpecSchema>

const REQUIRED = new Set(['做了什麼', '還缺什麼', '要注意什麼'])

/** 假 agent 照劇本產生一份交付（內容是示範文字，但格式與真的一樣） */
export function composeFakeDeliverable(spec: FakeResultSpec, now: Date = new Date()): Deliverable {
  const who = spec.departmentName
  const item = spec.workItemTitle ? `（工作項目：${spec.workItemTitle}）` : ''
  const options: PlanOption[] = Array.from({ length: spec.options ?? 0 }, (_, i) => ({
    id: `option-${i + 1}`,
    title: ['方案 A：最簡單先做', '方案 B：平衡', '方案 C：完整但較貴'][i] ?? `方案 ${i + 1}`,
    summary:
      [
        '用現成套件、單機存檔，最快完成，之後要擴充需要改架構。',
        '前後端分開、資料存資料庫，時間與費用中等，之後好擴充。',
        '完整架構加上監控與自動部署，最穩但時間與費用最高。',
      ][i] ?? '（假 agent 產生的方案說明）',
    // 第二個方案是建議（只有一個方案時就是它）
    recommended: (spec.options ?? 0) === 1 ? true : i === 1,
  }))
  const decisionText =
    spec.decision === 'reject'
      ? `退件：${spec.rejectReason ?? '有缺'}`
      : spec.decision === 'question'
        ? `需要使用者回答：${spec.question ?? ''}`
        : '完成，交下一關'
  const sections: DeliverableSection[] = spec.sections
    .filter((s) => !REQUIRED.has(s))
    .map((title) => ({
      title,
      body:
        title.includes('方案') && options.length > 0
          ? options
              .map((o) => `- ${o.title}${o.recommended ? '（建議）' : ''}：${o.summary}`)
              .join('\n')
          : title.includes('工作項目') && spec.workItems && spec.workItems.length > 0
            ? spec.workItems.map((w, i) => `${i + 1}. ${w.title}`).join('\n')
            : `${who}的「${title}」（假 agent 範例內容）${item}${spec.context ? `；${spec.context}` : ''}`,
    }))
  const extraNotes = [
    spec.impact
      ? `影響評估：${spec.impact.summary}（多 ${spec.impact.extraHours} 小時、${spec.impact.extraCost} ${spec.impact.currency}）`
      : null,
    spec.mismatches && spec.mismatches.length > 0
      ? `發現 ${spec.mismatches.length} 處文件與實際對不上`
      : null,
    spec.classification ? `判斷：${spec.classification}` : null,
  ].filter((x): x is string => x !== null)
  return {
    decision: spec.decision,
    formatId: spec.formatId,
    done: `${who}依「${spec.formatName}」完成這一關${item}：${decisionText}${extraNotes.length > 0 ? `。${extraNotes.join('；')}` : ''}`,
    missing:
      spec.decision === 'reject'
        ? (spec.rejectReason ?? '有缺，請補上')
        : spec.decision === 'question'
          ? '等使用者回答後再補完'
          : '沒有',
    notes: '這是假 agent（fake 模式）產生的示範內容，沒有呼叫 AI',
    sections,
    rejectReason: spec.decision === 'reject' ? (spec.rejectReason ?? '有缺，請補上') : null,
    question: spec.decision === 'question' ? (spec.question ?? '請回答一題') : null,
    requests: spec.requests ?? [],
    needsUi: spec.needsUi ?? null,
    options,
    workItems: spec.workItems ?? [],
    impact: spec.impact ?? null,
    mismatches: spec.mismatches ?? [],
    classification: spec.classification ?? null,
    details: composeFakeDetails(spec, options, now),
  }
}

/**
 * 假 agent 的 details：從格式範例出發，依劇本改成跟 decision 一致的內容
 * （驗證退件就有一項不過、審查退件就有一條「一定要改」等），保證通過 checkDeliverableDetails。
 */
export function composeFakeDetails(
  spec: FakeResultSpec,
  options: PlanOption[] = [],
  now: Date = new Date(),
): Record<string, unknown> | null {
  if (!isKnownFormat(spec.formatId)) return null
  const id: KnownFormatId = spec.formatId
  const today = now.toISOString().slice(0, 10)
  const item = spec.workItemTitle ?? '這一關的工作'
  const reject = spec.decision === 'reject'
  const ex = <F extends KnownFormatId>(f: F) =>
    structuredClone(FORMAT_DETAIL_EXAMPLES[f]) as FormatDetails<F>
  switch (id) {
    case 'work-order': {
      const d = ex('work-order')
      d.workOrders = (spec.workItems ?? []).map((w) => ({
        to: 'development',
        workItemId: w.id,
        task: w.title,
        doneWhen: w.doneWhen || '依規劃書',
      }))
      d.reportToUser = `（假 agent）${spec.departmentName}：${item}`
      return d
    }
    case 'requirements-doc': {
      const d = ex('requirements-doc')
      d.version = { date: today, reason: spec.context ?? '假 agent 產生的需求文件' }
      d.needsUi = spec.needsUi ?? false
      d.measurableTargets = spec.noTargets ? [] : ['清單 100 筆資料 1 秒內顯示']
      d.pending =
        spec.decision === 'question'
          ? [
              {
                question: spec.question ?? '請回答一題',
                impact: 'high',
                assumption: '先照常見做法（暫定）',
              },
            ]
          : []
      return d
    }
    case 'research-report': {
      const d = ex('research-report')
      const tech = (spec.agentSkill ?? '').includes('tech')
      d.queryKind = tech ? 'tech' : 'requirement'
      for (const it of d.items) {
        it.checkedAt = today
        it.publishedAt = today
      }
      if (!tech) d.costAndLicense = []
      if (spec.reusedReports) d.reusedReports = spec.reusedReports
      return d
    }
    case 'plan': {
      const d = ex('plan')
      d.order = (spec.workItems ?? []).map((w) => w.id)
      if (options.length > 0)
        d.architecture = `${d.architecture}（建議：${options.find((o) => o.recommended)?.title ?? options[0]!.title}）`
      return d
    }
    case 'architecture-doc': {
      const d = ex('architecture-doc')
      d.needsUi = spec.needsUi ?? false
      d.recommendedOptionId = options.find((o) => o.recommended)?.id ?? null
      if (spec.noTargets) d.nonFunctional = []
      if (spec.noInstall && d.commands)
        d.commands = { ...d.commands, install: null, test: 'node --test', build: null }
      if (spec.context) d.overview = `${d.overview}（${spec.context}）`
      return d
    }
    case 'schedule': {
      const d = ex('schedule')
      const items = spec.workItems ?? []
      if (items.length === 0) return d
      const byPriority = WORK_ITEM_PRIORITIES.map((p) => ({
        p,
        ids: items.filter((w) => (w.priority ?? 'must') === p).map((w) => w.id),
      })).filter((g) => g.ids.length > 0)
      d.features = byPriority.map((g) => ({
        id: `f-${g.p}`,
        name: `（假 agent）${g.p === 'must' ? '必要' : g.p === 'important' ? '重要' : '加分'}功能`,
        priority: g.p,
        workItemIds: g.ids,
      }))
      // 時間軸：依賴的排前面（同層照原本順序）
      const order: string[] = []
      const left = [...items]
      while (left.length > 0) {
        const i = left.findIndex((w) => (w.dependsOn ?? []).every((x) => order.includes(x)))
        const [next] = left.splice(i < 0 ? 0 : i, 1)
        order.push(next!.id)
      }
      d.order = order
      d.totalEstimateMinutes = items.reduce(
        (s, w) => s + (w.estimateMinutes ?? (w.estimateHours ?? 0) * 60),
        0,
      )
      return d
    }
    case 'design-spec':
      return ex('design-spec')
    case 'skill': {
      // 技能部門交出的是草稿：審查、驗證、使用者點頭由平台照流程跑完才放進技能庫（#69）
      const d = ex('skill')
      const sk = spec.skill
      d.updatedAt = today
      if (sk) {
        d.skillId = sk.id
        d.name = sk.name ?? sk.id
        d.origin = sk.origin
        d.sourceUrl =
          sk.sourceUrl ?? (sk.origin === 'external' ? 'https://example.com/skills' : null)
        d.license = sk.license ?? null
        d.version = sk.version ?? '1.0.0'
        if (sk.whenToUse) d.whenToUse = sk.whenToUse
        if (sk.steps) d.steps = sk.steps
        d.cautions = sk.cautions ?? ['照來源文件標示的版本與授權使用（假 agent 範例）']
      }
      d.review = 'pending'
      d.verification = 'pending'
      d.userApproval = d.origin === 'external' ? 'pending' : 'not-needed'
      d.inLibrary = false
      return d
    }
    case 'change-note': {
      const d = ex('change-note')
      d.branch = `work/${spec.workItems?.[0]?.id ?? 'item'}`
      d.tests.passed = !reject
      if (spec.scaffold && !spec.omitCommands) {
        d.commandsChanged = spec.noInstall
          ? {
              install: null,
              test: 'node --test',
              build: null,
              start: 'npm start',
              port: '讀環境變數 PORT',
            }
          : {
              install: 'npm ci',
              test: 'npm test',
              build: 'npm run build',
              start: 'npm start',
              port: '讀環境變數 PORT',
            }
      }
      return d
    }
    case 'optimization-report': {
      const d = ex('optimization-report')
      d.branch = `work/${spec.workItems?.[0]?.id ?? 'item'}`
      if (spec.optimizationTarget) d.target = spec.optimizationTarget
      d.tests.passed = !reject
      if (spec.failingTests && spec.failingTests.length > 0) {
        d.tests.passed = false
        d.tests.failingTests = [...spec.failingTests]
        d.tests.summary = `（假 agent）${spec.failingTests.length} 個測試沒過`
      }
      if (spec.optimizationMetrics === 'missing') d.metrics = []
      else if (spec.optimizationMetrics === 'not-improved')
        d.metrics = d.metrics.map((m) => ({ ...m, after: m.before }))
      return d
    }
    case 'verification-report': {
      const d = ex('verification-report')
      if (spec.optimizationRequests) d.optimizationRequests = spec.optimizationRequests
      d.criteria[0]!.criterion = spec.workItemTitle
        ? `${spec.workItemTitle}：完成條件`
        : d.criteria[0]!.criterion
      if (spec.failingTests && spec.failingTests.length > 0) {
        d.automatedTests.passed = false
        d.automatedTests.failingTests = [...spec.failingTests]
      }
      if (reject) {
        d.criteria[0]!.result = 'fail'
        d.criteria[0]!.evidence = spec.rejectReason ?? '不過'
        d.criteria[0]!.reproSteps = [
          '打開首頁',
          '照完成條件操作',
          `看到：${spec.rejectReason ?? '結果不對'}`,
        ]
      }
      return d
    }
    case 'acceptance-report': {
      const d = ex('acceptance-report')
      const a = spec.acceptance
      if (!a) {
        // 沒有給驗收條件（直接測這個格式）：退件就讓第一項不過
        if (reject) {
          Object.assign(d.criteria[0]!, {
            result: 'fail',
            evidence: spec.rejectReason ?? '照驗收條件操作，結果不對',
            fixRole: 'backend',
            fixHint: '修好這一項',
          })
          d.verdict = 'fail'
        }
        return d
      }
      const fail = new Map(a.fail.map((f) => [f.id, f]))
      // 劇本只寫退件、沒說哪一項：第一項不過
      const first = a.criteria.find((c) => !a.omit.includes(c.id))
      if (reject && fail.size === 0 && first && !spec.testsBlamed) {
        fail.set(first.id, {
          id: first.id,
          ...(spec.rejectReason ? { reason: spec.rejectReason } : {}),
        })
      }
      d.criteria = a.criteria
        .filter((c) => !a.omit.includes(c.id))
        .map((c) => {
          const f = fail.get(c.id)
          const nv = a.notVerifiable.includes(c.id)
          return {
            id: c.id,
            text: c.text || '（驗收條件）',
            result: f ? ('fail' as const) : nv ? ('not-verifiable' as const) : ('pass' as const),
            evidence: f
              ? (f.reason ?? '照驗收條件操作，結果不對')
              : nv
                ? ''
                : '（假 agent）在 main 跑完整測試，對應的測試通過',
            howVerified: nv
              ? '（假 agent）需要真的外部服務或真人判斷，測試環境沒辦法驗'
              : '（假 agent）在 main 跑 npm test，再實際操作一次',
            fixRole: f ? (f.role ?? 'backend') : null,
            fixHint: f ? `修好「${c.text}」` : '',
          }
        })
      d.verdict = d.criteria.some((c) => c.result === 'fail') ? 'fail' : 'pass'
      if (spec.failingTests && spec.failingTests.length > 0) {
        d.fullTest.passed = false
        d.fullTest.failingTests = [...spec.failingTests]
        d.fullTest.summary = `（假 agent）${spec.failingTests.length} 個測試沒過`
        if (spec.testsBlamed) {
          d.fullTest.fixRole = 'backend'
          d.verdict = 'fail'
        }
      }
      return d
    }
    case 'baseline-report': {
      const d = ex('baseline-report')
      const b = spec.baseline ?? { failingTests: [], notRunnable: false }
      d.stack = '（假 agent）Node.js、node:test'
      d.notVerifiable = []
      d.commands = d.commands.map((c) => ({ ...c, failingTests: [] }))
      const install = d.commands.find((c) => c.kind === 'install')!
      const test = d.commands.find((c) => c.kind === 'test')!
      if (b.notRunnable) {
        Object.assign(install, {
          result: 'not-runnable',
          durationSeconds: 3,
          summary: '（假 agent）安裝要用到這個環境沒有的東西',
        })
        Object.assign(test, {
          result: 'not-runnable',
          durationSeconds: 0,
          summary: '（假 agent）裝不起來，測試跑不了',
        })
        d.commands = [install, test]
        d.notVerifiable = [
          { what: '專案既有的測試', reason: '（假 agent）這個環境裝不起來，沒辦法跑' },
        ]
      } else if (b.failingTests.length > 0) {
        Object.assign(test, {
          result: 'fail',
          summary: `（假 agent）${b.failingTests.length} 個測試失敗`,
          failingTests: [...b.failingTests],
        })
      } else {
        Object.assign(test, { result: 'pass', summary: '（假 agent）測試全過' })
      }
      return d
    }
    case 'review-notes': {
      const d = ex('review-notes')
      if (spec.optimizationRequests) d.optimizationRequests = spec.optimizationRequests
      if (reject) {
        d.comments.push({
          file: 'src/app.ts',
          line: 1,
          problem: spec.rejectReason ?? '有一定要改的問題',
          suggestion: '照意見修改後從驗證重測',
          severity: 'must-fix',
        })
        d.merge = { merged: false, commit: null, gatesPassed: ['verification'] }
      } else if (spec.decision !== 'pass') {
        d.merge = { merged: false, commit: null, gatesPassed: [] }
      }
      return d
    }
    case 'handover-doc': {
      const d = ex('handover-doc')
      for (const x of d.agentDoc.decisions) x.date = today
      d.agentDoc.status = `（假 agent 範例）${item}：收到的交付已整理進交接文件`
      d.userSummary = `（假 agent）${item}已經更新到文件。`
      return d
    }
  }
}
