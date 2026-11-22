import { z } from 'zod'
import { idSchema } from './common.ts'

/**
 * 各交付格式的結構化內容（#65「10 個部門」）。
 *
 * 交付（deliverable）共同的欄位（decision、做了什麼／還缺什麼／要注意什麼、sections…）
 * 在 handoff.ts；這裡是每種交付格式（departments.json 的 deliverableFormats id）
 * 另外要交的 `details`，讓下一關與平台可以直接檢查，不用從文字猜。
 *
 * 規則：
 * - 認得的格式 id（下面 FORMAT_DETAIL_SCHEMAS）：decision=pass 時一定要有 details 且格式正確；
 *   reject／question 時可以不給，但給了就要正確。驗證報告與審查意見例外：退件也一定要有（退件的證據）
 * - 不認得的格式 id（之後用設定檔新增的部門）：details 可以是任何物件或 null，只檢查共同欄位
 *   （新增部門只要改設定加工作說明，不用改程式；要嚴格格式時才在這裡加一個 schema）
 */

const short = z.string().max(4000)
const long = z.string().max(20_000)
const nonEmpty = (max = 4000) => z.string().trim().min(1).max(max)
const list = <T extends z.ZodType>(item: T, max = 100) => z.array(item).max(max)
/**
 * 可以不寫的說明欄（沒有就是空字串）：不寫、寫 null 都當成空字串。
 * 實跑（2026-11-23）：命令列小工具沒有測試資料、沒有連接埠，agent 把這種欄位寫成 null，
 * 整份交付被格式退回、多跑一件工作——「沒有」寫成 null 是合理的寫法，不該退
 */
const optionalText = (max = 4000) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => v ?? '')
/** YYYY-MM-DD */
const day = z.iso.date()
const httpUrl = z.url({ protocol: /^https?$/, error: '要是 http(s) 網址' })

/* ───────── 基準（接手現有專案，#101） ───────── */

/** 沒過的測試名稱清單（測試檔＋測試名稱，照測試工具印出來的寫） */
const failingTestsSchema = list(nonEmpty(500), 500).default([])

/** 比對測試名稱用：去掉頭尾空白、連續空白變一個、不分大小寫 */
export function normalizeTestName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase()
}

/** 平台檢查交付時知道的基準（沒有基準 = 不是接手現有專案，照原本的規則） */
export interface BaselineContext {
  /** 基準時測試跑不跑得起來（跑不起來 = 這個案件沒辦法用測試驗證，測試沒過不算在案件上） */
  testsRunnable: boolean
  /** 基準時就已經失敗的測試 */
  failingTests: readonly string[]
}

/** 這次沒過的測試裡，哪些是基準沒有的（= 這個案件造成的） */
export function newFailures(
  failingTests: readonly string[],
  baseline: Pick<BaselineContext, 'failingTests'>,
): string[] {
  const known = new Set(baseline.failingTests.map(normalizeTestName))
  return failingTests.filter((t) => !known.has(normalizeTestName(t)))
}

/**
 * 測試算不算過：全過當然算；有基準時，基準就跑不起來、或「沒過的每一個都在基準的失敗清單裡」也算
 * （原本就壞的不算在這個案件上）。沒過又沒列出是哪些測試 → 不算過（看不出是不是新的）
 */
export function testsAcceptable(
  run: { passed: boolean; failingTests?: readonly string[] },
  baseline: BaselineContext | 'unknown' | null | undefined,
): boolean {
  if (run.passed) return true
  if (!baseline) return false
  // 不知道有沒有基準（runner、事件格式檢查）：有列出沒過的測試就先放行，平台收到後再照真的基準檢查一次
  if (baseline === 'unknown') return (run.failingTests ?? []).length > 0
  if (!baseline.testsRunnable) return true
  const failing = run.failingTests ?? []
  return failing.length > 0 && newFailures(failing, baseline).length === 0
}

/**
 * 測試結果在交付檢查裡算哪一種：ok = 算過；bad = 沒過；undecided = 沒過、有列出是哪些測試，
 * 但檢查的人不知道基準（runner、事件格式檢查）——過或不過都先收，平台收到後照真的基準再檢查一次
 */
function testsState(
  run: { passed: boolean; failingTests?: readonly string[] },
  baseline: BaselineContext | 'unknown' | null | undefined,
): 'ok' | 'bad' | 'undecided' {
  if (run.passed) return 'ok'
  if (baseline === 'unknown') return (run.failingTests ?? []).length > 0 ? 'undecided' : 'bad'
  return testsAcceptable(run, baseline) ? 'ok' : 'bad'
}

/** 測試沒過時給交付的人看的說明（有基準才有） */
function baselineTestProblem(
  run: { passed: boolean; failingTests?: readonly string[] },
  baseline: BaselineContext | 'unknown' | null | undefined,
): string | null {
  if (run.passed || !baseline || baseline === 'unknown' || !baseline.testsRunnable) return null
  const failing = run.failingTests ?? []
  if (failing.length === 0) {
    return '測試沒過時要在 failingTests 列出沒過的測試名稱（平台要跟基準比，看哪些是原本就失敗的）'
  }
  const fresh = newFailures(failing, baseline)
  return fresh.length > 0
    ? `這些測試在基準是過的、現在沒過（算這個案件造成的）：${fresh.slice(0, 20).join('、')}`
    : null
}

export const BASELINE_COMMAND_KINDS = ['install', 'test', 'build', 'lint', 'other'] as const
export const BASELINE_RESULTS = ['pass', 'fail', 'not-runnable', 'not-present'] as const
export type BaselineResult = (typeof BASELINE_RESULTS)[number]
export const BASELINE_RESULT_NAMES: Record<BaselineResult, string> = {
  pass: '通過',
  fail: '失敗',
  'not-runnable': '這個環境跑不起來',
  'not-present': '專案沒有這個指令',
}

export const baselineCommandSchema = z
  .object({
    kind: z.enum(BASELINE_COMMAND_KINDS),
    /** 實際跑的指令（專案沒有這個指令時寫空字串） */
    command: z.string().max(500).default(''),
    result: z.enum(BASELINE_RESULTS),
    /** 跑了幾秒（沒跑寫 0） */
    durationSeconds: z.number().min(0).max(86_400).default(0),
    /** 結果摘要（幾個過、幾個失敗；跑不起來寫原因） */
    summary: short.default(''),
    /** 這個指令裡失敗的測試名稱（測試指令失敗時要寫） */
    failingTests: failingTestsSchema,
  })
  .strict()
export type BaselineCommand = z.infer<typeof baselineCommandSchema>

/** 基準報告（baseline-report）：開發開始前，在 main 上跑專案既有的安裝、測試、建置、檢查 */
export const baselineDetailsSchema = z
  .object({
    /** 報告檔（verification/ 開頭） */
    reportPath: nonEmpty(500),
    /** 每個指令的結果；install 與 test 一定要有一筆 */
    commands: list(baselineCommandSchema, 30).min(1, { error: '要寫每個指令的結果' }),
    /** 這個環境沒辦法驗證的東西（要 Python、資料庫伺服器、私有套件庫…）：什麼、為什麼 */
    notVerifiable: list(
      z.object({ what: nonEmpty(500), reason: nonEmpty(2000) }).strict(),
      50,
    ).default([]),
    /** 專案用什麼（語言、框架、測試工具）——給後面的人看的一句話 */
    stack: short.default(''),
  })
  .strict()
export type BaselineDetails = z.infer<typeof baselineDetailsSchema>

/** 基準報告整理成平台之後比對用的資料 */
export function summarizeBaseline(d: BaselineDetails): {
  testsRunnable: boolean
  failingTests: string[]
  notVerifiable: string[]
} {
  const install = d.commands.filter((c) => c.kind === 'install')
  const tests = d.commands.filter((c) => c.kind === 'test')
  const installBroken = install.some((c) => c.result === 'not-runnable' || c.result === 'fail')
  const testsRunnable =
    !installBroken && tests.some((c) => c.result === 'pass' || c.result === 'fail')
  const seen = new Set<string>()
  const failingTests: string[] = []
  for (const c of d.commands) {
    for (const t of c.failingTests) {
      const k = normalizeTestName(t)
      if (seen.has(k)) continue
      seen.add(k)
      failingTests.push(t)
    }
  }
  const notVerifiable = [
    ...d.commands
      .filter((c) => c.result === 'not-runnable')
      .map((c) => `${c.kind}${c.command ? `（${c.command}）` : ''}：${c.summary || '跑不起來'}`),
    ...d.notVerifiable.map((x) => `${x.what}：${x.reason}`),
  ]
  return { testsRunnable, failingTests, notVerifiable }
}

/** 基準摘要（給工作內容、完成報告、PR 內文用的幾行字） */
export function describeBaseline(b: {
  commands: ReadonlyArray<
    Pick<BaselineCommand, 'kind' | 'command' | 'result' | 'durationSeconds' | 'summary'>
  >
  failingTests: readonly string[]
  notVerifiable: readonly string[]
}): string {
  const lines = b.commands.map(
    (c) =>
      `- ${c.kind}${c.command ? ` \`${c.command}\`` : ''}：${BASELINE_RESULT_NAMES[c.result]}${c.durationSeconds > 0 ? `（${Math.round(c.durationSeconds)} 秒）` : ''}${c.summary ? `——${c.summary}` : ''}`,
  )
  lines.push(
    b.failingTests.length > 0
      ? `- 基準就已經失敗的測試（${b.failingTests.length} 個，不算在這個案件上）：${b.failingTests.slice(0, 30).join('、')}${b.failingTests.length > 30 ? '…' : ''}`
      : '- 基準沒有失敗的測試',
  )
  if (b.notVerifiable.length > 0) {
    lines.push(`- 這個環境沒辦法驗證的：${b.notVerifiable.slice(0, 20).join('；')}`)
  }
  return lines.join('\n')
}

/* ───────── 專案經理：工作單與進度回報（work-order） ───────── */

export const workOrderSchema = z
  .object({
    /** 交給哪個部門 */
    to: idSchema,
    /** 對應規劃書的工作項目 id（沒有就 null；agent 寫成空字串也當成沒有，第二次角色實跑） */
    workItemId: z.preprocess((v) => (v === '' ? null : v), idSchema.nullable()),
    /** 做什麼 */
    task: nonEmpty(),
    /** 什麼時候算做完 */
    doneWhen: nonEmpty(),
  })
  .strict()

export const workOrderDetailsSchema = z
  .object({
    /** 給各部門的工作單（開案、分派時才有；追進度、影響評估時可以是空的） */
    workOrders: list(workOrderSchema, 50).default([]),
    /** 進度：誰在忙、在等、卡住 */
    progress: z
      .object({
        busy: list(short, 50).default([]),
        waiting: list(short, 50).default([]),
        stuck: list(short, 50).default([]),
      })
      .strict()
      .default({ busy: [], waiting: [], stuck: [] }),
    /** 給使用者的進度回報或完成報告（白話繁體中文） */
    reportToUser: long,
  })
  .strict()

/* ───────── 需求：需求文件（requirements-doc） ───────── */

export const pendingItemSchema = z
  .object({
    /** 要問使用者的題目 */
    question: nonEmpty(),
    /** 影響大小：先問影響最大的，小細節照常見做法填 */
    impact: z.enum(['high', 'low']),
    /** 暫定做法（等使用者回答前先照常見做法往下走） */
    assumption: nonEmpty(),
  })
  .strict()

export const requirementsDetailsSchema = z
  .object({
    /** 要做什麼 */
    goal: nonEmpty(),
    /** 給誰用 */
    audience: nonEmpty(),
    /** 不做什麼 */
    outOfScope: list(nonEmpty()).min(1, { error: '要寫「不做什麼」（至少一項）' }),
    /** 怎樣算做好（之後驗證部門逐項測） */
    acceptance: list(nonEmpty()).min(1, { error: '要寫「怎樣算做好」（至少一項）' }),
    /** 已確認清單 */
    confirmed: list(nonEmpty()).default([]),
    /** 待確認清單（每題附暫定做法）；交給規劃部門時要是空的 */
    pending: list(pendingItemSchema).default([]),
    /** 使用者回「都可以」時需求部門代選的做法（挑較簡單的，寫明是需求部門選的） */
    chosenForUser: list(
      z.object({ topic: nonEmpty(), choice: nonEmpty(), reason: nonEmpty() }).strict(),
    ).default([]),
    /**
     * 可以量的目標（效能、資料量、打包大小、測試涵蓋…寫出數字與怎麼量）。沒有就是空的；
     * 優化案件一定要有（#101）。平台用它決定要不要排整體優化
     */
    measurableTargets: list(nonEmpty(), 50).default([]),
    /** 這一版改了什麼（哪天、為什麼） */
    version: z.object({ date: day, reason: nonEmpty() }).strict(),
    /** 這個案件要不要畫面 */
    needsUi: z.boolean(),
  })
  .strict()

/* ───────── 資料蒐集：比較報告（research-report） ───────── */

/** 新鮮度：官方且一年內／非官方或一年以上／查不到日期 */
export const FRESHNESS_LABELS = ['official-recent', 'unofficial-or-old', 'no-date'] as const
export type FreshnessLabel = (typeof FRESHNESS_LABELS)[number]
export const FRESHNESS_NAMES: Record<FreshnessLabel, string> = {
  'official-recent': '官方且一年內',
  'unofficial-or-old': '非官方或一年以上',
  'no-date': '查不到日期',
}

/** 引用其他公司舊報告的有效期限（天）：技術報告 30 天、產品比較 90 天（已確認） */
export const REUSED_REPORT_MAX_AGE_DAYS = { tech: 30, product: 90 } as const

export const researchItemSchema = z
  .object({
    id: idSchema,
    /** 這一項說法 */
    claim: nonEmpty(),
    sourceUrl: httpUrl,
    sourceTitle: nonEmpty(500),
    /** 是不是官方來源（官方文件、版本紀錄、套件庫）；部落格與問答只當輔助 */
    official: z.boolean(),
    /** 來源的發布／更新日期；查不到就 null */
    publishedAt: day.nullable(),
    /** 查詢日期 */
    checkedAt: day,
    freshness: z.enum(FRESHNESS_LABELS),
    /** 重要說法：至少兩個來源互相印證 */
    important: z.boolean().default(false),
    /** 互相印證的其他來源 */
    corroboratingUrls: list(httpUrl, 10).default([]),
  })
  .strict()
export type ResearchItem = z.infer<typeof researchItemSchema>

export const researchDetailsSchema = z
  .object({
    /** requirement = 需求資料蒐集（產品比較）；tech = 技術資料蒐集（技術比較） */
    queryKind: z.enum(['requirement', 'tech']),
    /** 查詢單上的每個問題：有答案（附來源）或寫明「查不到」 */
    questions: list(
      z
        .object({
          question: nonEmpty(),
          status: z.enum(['answered', 'not-found']),
          answer: nonEmpty(),
          /** 支持這個答案的 items id */
          itemIds: list(idSchema, 20).default([]),
        })
        .strict(),
      50,
    ).min(1, { error: '查詢單至少要有一個問題' }),
    items: list(researchItemSchema, 100).default([]),
    /** 比較：優缺點、別人哪裡做得比較好、建議要不要採用 */
    comparisons: list(
      z
        .object({
          subject: nonEmpty(500),
          pros: list(nonEmpty()).default([]),
          cons: list(nonEmpty()).default([]),
          betterAt: short.default(''),
          recommendation: z.enum(['adopt', 'consider', 'skip']),
          itemIds: list(idSchema, 20).min(1, { error: '比較要附來源（itemIds）' }),
        })
        .strict(),
      50,
    ).default([]),
    /** 費用與授權（技術查詢一定要有） */
    costAndLicense: list(
      z
        .object({
          subject: nonEmpty(500),
          cost: nonEmpty(),
          license: nonEmpty(500),
          itemIds: list(idSchema, 20).min(1),
        })
        .strict(),
      50,
    ).default([]),
    /** 來源互相矛盾的地方（寫出來，不自己挑） */
    conflicts: list(nonEmpty()).default([]),
    /** 引用了其他公司的舊報告（只能讀不能改） */
    reusedReports: list(
      z
        .object({
          companyId: idSchema,
          /** 報告位置（檔案路徑或交接單 id） */
          ref: nonEmpty(500),
          kind: z.enum(['tech', 'product']),
          /** 那份報告的查詢日期 */
          reportDate: day,
          /** 這次引用的日期 */
          usedAt: day,
          /** 超過有效期限時有沒有重新查證 */
          rechecked: z.boolean(),
        })
        .strict(),
      20,
    ).default([]),
  })
  .strict()

const DAY_MS = 86_400_000
function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS)
}

/** 依來源與日期算出應該標的新鮮度（一年 = 365 天，以查詢日期為準） */
export function expectedFreshness(
  item: Pick<ResearchItem, 'official' | 'publishedAt' | 'checkedAt'>,
): FreshnessLabel {
  if (item.publishedAt === null) return 'no-date'
  const age = daysBetween(item.publishedAt, item.checkedAt)
  return item.official && age >= 0 && age <= 365 ? 'official-recent' : 'unofficial-or-old'
}

/* ───────── 規劃：規劃書（plan） ───────── */

export const planDetailsSchema = z
  .object({
    /** 架構：分成哪幾塊、用什麼技術、資料存哪裡 */
    architecture: nonEmpty(20_000),
    techChoices: list(z.object({ choice: nonEmpty(), reason: nonEmpty() }).strict(), 50).min(1),
    risks: list(nonEmpty()).default([]),
    /** 檢查過的層面（安全、費用、效能、維護、出錯時怎麼辦）；每項寫結論 */
    coverage: z
      .object({
        security: nonEmpty(),
        cost: nonEmpty(),
        performance: nonEmpty(),
        maintenance: nonEmpty(),
        failure: nonEmpty(),
      })
      .strict(),
    estimate: z
      .object({
        hours: z.number().min(0).max(100_000),
        cost: z.number().min(0).max(100_000_000),
        currency: z.string().trim().min(1).max(10).default('TWD'),
      })
      .strict(),
    /** 工作項目的先後順序（workItems 的 id） */
    order: list(idSchema, 50).default([]),
  })
  .strict()

/* ───────── 規劃（#88）：架構文件（architecture-doc，架構師） ───────── */

/** 工作項目的優先程度：must = 必要；important = 重要；nice = 加分 */
export const WORK_ITEM_PRIORITIES = ['must', 'important', 'nice'] as const
export type WorkItemPriority = (typeof WORK_ITEM_PRIORITIES)[number]
export const WORK_ITEM_PRIORITY_NAMES: Record<WorkItemPriority, string> = {
  must: '必要',
  important: '重要',
  nice: '加分',
}

const coverageSchema = z
  .object({
    security: nonEmpty(),
    cost: nonEmpty(),
    performance: nonEmpty(),
    maintenance: nonEmpty(),
    failure: nonEmpty(),
  })
  .strict()

/**
 * 專案的指令：怎麼安裝、測試、建置、啟動，連接埠怎麼決定。
 * 架構文件先定；做專案骨架與之後改到指令的工作項目在程式改動說明更新（commandsChanged）。
 * 平台把目前的版本附在工程師、驗證、整體驗收與最終文件的工作內容裡
 *
 * 規則（工作說明、這份格式、用到指令的地方都照這一條）：`test` 一定要是指令；
 * `install`、`build`、`start` 專案真的沒有這一步就寫 null（用到的地方會寫「沒有這一步，跳過」）
 */
export const projectCommandsSchema = z
  .object({
    /** 不用裝任何東西的專案就 null；這一欄要寫出來（不能省略、不能是空字串），沒寫等於忘了寫 */
    install: nonEmpty(500).nullable(),
    /** 一定要是指令：驗證、整體驗收都靠它，不能是 null */
    test: nonEmpty(500),
    /** 沒有建置步驟就 null */
    build: z.string().trim().max(500).nullable().default(null),
    /** 沒有要啟動的服務（例如函式庫、命令列工具）就 null */
    start: z.string().trim().max(500).nullable().default(null),
    /** 連接埠怎麼決定（例如「讀環境變數 PORT，沒有就 3000」）；沒有連接埠就空字串（寫 null 也當成空字串） */
    port: optionalText(500),
  })
  .strict()
export type ProjectCommands = z.infer<typeof projectCommandsSchema>

/** 這次改動改了哪些指令（只寫有改的） */
export const projectCommandsPatchSchema = z
  .object({
    /** null = 專案沒有（不再有）安裝步驟 */
    install: nonEmpty(500).nullable().optional(),
    test: nonEmpty(500).optional(),
    build: z.string().trim().max(500).nullable().optional(),
    start: z.string().trim().max(500).nullable().optional(),
    /** null = 專案沒有連接埠（跟空字串一樣） */
    port: z.string().trim().max(500).nullable().optional(),
  })
  .strict()
export type ProjectCommandsPatch = z.infer<typeof projectCommandsPatchSchema>

/**
 * 把改動說明裡改過的指令套到目前的指令上
 * （base 沒有時 install、test 兩欄都要有才成立；install 可以是 null = 不用安裝）
 */
export function applyCommandsPatch(
  base: ProjectCommands | null,
  patch: ProjectCommandsPatch | null | undefined,
): ProjectCommands | null {
  if (!patch) return base
  const merged = { ...(base ?? {}), ...patch }
  const r = projectCommandsSchema.safeParse(merged)
  return r.success ? r.data : base
}

export const architectureDetailsSchema = z
  .object({
    /** 架構文件寫在哪（公司工作區，一定在 docs/architecture/ 下） */
    docPath: nonEmpty(500),
    /** 系統架構：分成哪幾塊、怎麼連、資料怎麼流 */
    overview: nonEmpty(20_000),
    techChoices: list(z.object({ choice: nonEmpty(), reason: nonEmpty() }).strict(), 50).min(1),
    /** 模組切分 */
    modules: list(
      z.object({ id: idSchema, name: nonEmpty(200), responsibility: nonEmpty() }).strict(),
      50,
    ).min(1, { error: '要寫模組怎麼切' }),
    /** 資料模型大綱 */
    dataModel: list(
      z
        .object({
          entity: nonEmpty(200),
          fields: list(nonEmpty(200), 100).min(1),
          notes: short.default(''),
        })
        .strict(),
      100,
    ).default([]),
    /** 介面與 API */
    interfaces: list(
      z
        .object({
          name: nonEmpty(300),
          kind: z.enum(['api', 'event', 'cli', 'ui', 'internal']),
          description: nonEmpty(),
          /** kind=api 一定要寫：HTTP 方法、路徑、輸入、輸出、錯誤（狀態碼與什麼時候發生） */
          method: z.string().trim().max(20).optional(),
          path: z.string().trim().max(500).optional(),
          input: z.string().trim().max(4000).optional(),
          output: z.string().trim().max(4000).optional(),
          errors: list(nonEmpty(500), 50).optional(),
          /** kind=cli 一定要寫：用法、結束代碼 */
          usage: z.string().trim().max(2000).optional(),
          /** 一項一個結束代碼；只寫成一段文字時當成只有一項（實跑 2026-11-23：寫成字串被格式退回） */
          exitCodes: z
            .preprocess((v) => (typeof v === 'string' ? [v] : v), list(nonEmpty(500), 50))
            .optional(),
        })
        .strict(),
      200,
    ).default([]),
    risks: list(z.object({ risk: nonEmpty(), mitigation: nonEmpty() }).strict(), 50).default([]),
    /** 檢查過的層面（安全、費用、效能、維護、出錯時怎麼辦） */
    coverage: coverageSchema,
    /** 這個案件要不要畫面（要的話排程會有設計工作項目、畫面驗證員會參與） */
    needsUi: z.boolean(),
    /** 專案的指令：安裝、測試、建置、啟動、連接埠怎麼決定（舊的架構文件沒有 = null） */
    commands: projectCommandsSchema.nullable().default(null),
    /** 目錄配置：最上層有哪些資料夾、各放什麼 */
    layout: list(z.object({ path: nonEmpty(300), purpose: nonEmpty() }).strict(), 100).default([]),
    /** 每一項驗收條件（平台給的編號 ac-N）由哪些模組完成 */
    criteriaModules: list(
      z.object({ criterion: idSchema, modules: list(idSchema, 50).min(1) }).strict(),
      300,
    ).default([]),
    /** 非功能目標（效能、資料量、裝置…）與怎麼量 */
    nonFunctional: list(z.object({ target: nonEmpty(), measure: nonEmpty() }).strict(), 50).default(
      [],
    ),
    /** 測試策略：哪一層測什麼、用什麼工具 */
    testStrategy: short.default(''),
    /** 有給使用者選的方案（options）時：建議哪一個（要跟 options 裡 recommended 的一致） */
    recommendedOptionId: idSchema.nullable().default(null),
  })
  .strict()

/* ───────── 規劃（#88）：排程與工作項目（schedule，排程規劃師） ───────── */

export const scheduleDetailsSchema = z
  .object({
    /** 排程文件寫在哪（公司工作區，一定在 docs/plans/ 下） */
    docPath: nonEmpty(500),
    /** 功能清單：分必要／重要／加分，依優先程度排（必要在最前面） */
    features: list(
      z
        .object({
          id: idSchema,
          name: nonEmpty(200),
          priority: z.enum(WORK_ITEM_PRIORITIES),
          /** 這個功能由哪些工作項目完成 */
          workItemIds: list(idSchema, 50).min(1),
        })
        .strict(),
      100,
    ).min(1, { error: '要列出功能與優先程度' }),
    /** 時間軸：工作項目的先後順序（每個工作項目剛好一次，依賴的要排在前面） */
    order: list(idSchema, 50).min(1),
    /** 全部加起來估計幾分鐘（agent 的時間） */
    totalEstimateMinutes: z.number().min(0).max(6_000_000).optional(),
    /** 舊欄位（小時）：新的排程用 totalEstimateMinutes */
    totalEstimateHours: z.number().min(0).max(100_000).optional(),
  })
  .strict()

/* ───────── 設計：設計稿與設計說明（design-spec） ───────── */

export const designDetailsSchema = z
  .object({
    /** 可以點的網頁原型（公司工作區裡的路徑，例如 prototype/index.html） */
    prototypePath: nonEmpty(500),
    /** 使用流程：從哪進、怎麼操作、看到什麼 */
    userFlow: list(nonEmpty(), 50).min(1),
    screens: list(
      z
        .object({
          id: idSchema,
          name: nonEmpty(200),
          /** 這個畫面設計了哪些狀態（一般、載入中、錯誤、空資料…） */
          states: list(z.enum(['normal', 'loading', 'error', 'empty']), 4).min(1),
          /** 手機與電腦兩種尺寸都要有 */
          viewports: list(z.enum(['desktop', 'mobile']), 2),
        })
        .strict(),
      100,
    ).min(1),
    interactions: list(nonEmpty(), 100).default([]),
    styleGuide: z.object({ colors: nonEmpty(), fonts: nonEmpty(), buttons: nonEmpty() }).strict(),
  })
  .strict()

/* ───────── 技能：技能（skill） ───────── */

export const skillDetailsSchema = z
  .object({
    skillId: idSchema,
    /** 技能名稱（給人看；沒寫就用 skillId） */
    name: z.string().trim().min(1).max(200).optional(),
    /** internal = 自己寫的；external = 從外面找來的（要使用者點頭） */
    origin: z.enum(['internal', 'external']),
    /** 外來技能的來源網址 */
    sourceUrl: httpUrl.nullable().default(null),
    /** 授權（外來技能要寫；查不到寫 null，使用者點頭時會看到「授權不明」） */
    license: z.string().trim().min(1).max(200).nullable().default(null),
    version: nonEmpty(50),
    updatedAt: day,
    whenToUse: nonEmpty(),
    steps: list(nonEmpty(), 100).min(1),
    cautions: list(nonEmpty(), 50).default([]),
    review: z.enum(['pending', 'passed', 'failed']),
    verification: z.enum(['pending', 'passed', 'failed']),
    /** 外來技能才需要使用者點頭；自己寫的是 not-needed */
    userApproval: z.enum(['not-needed', 'pending', 'approved', 'rejected']),
    /** 已放進技能庫 */
    inLibrary: z.boolean(),
  })
  .strict()

/* ───────── 開發：程式改動說明（change-note） ───────── */

export const changeNoteDetailsSchema = z
  .object({
    /** 這項工作的分支（不能是 main／master） */
    branch: nonEmpty(200),
    commits: list(nonEmpty(200), 100).default([]),
    changedFiles: list(nonEmpty(500), 500).default([]),
    tests: z
      .object({
        command: nonEmpty(500),
        passed: z.boolean(),
        summary: short,
      })
      .strict(),
    notDone: list(nonEmpty(), 50).default([]),
    /** 這次改動之後怎麼把程式跑起來（啟動指令、要的連接埠與環境變數、怎麼放測試資料） */
    howToRun: z
      .object({
        start: nonEmpty(500),
        /** 沒有要設的環境變數、沒有測試資料：不寫、空字串、null 都可以 */
        env: optionalText(),
        seed: optionalText(),
      })
      .strict()
      .nullable()
      .default(null),
    /** 這次改動改了專案的哪些指令（安裝、測試、建置、啟動、連接埠）；做專案骨架的工作項目一定要寫 */
    commandsChanged: projectCommandsPatchSchema.nullable().default(null),
  })
  .strict()

/* ───────── 開發（#92）：優化工程師（optimization-report） ───────── */

/** 優化的範圍：performance = 效能（查詢、打包大小、載入時間）；refactor = 重構（重複、結構）；dependencies = 拿掉不需要的套件 */
export const OPTIMIZATION_SCOPES = ['performance', 'refactor', 'dependencies'] as const
export type OptimizationScope = (typeof OPTIMIZATION_SCOPES)[number]
export const OPTIMIZATION_SCOPE_NAMES: Record<OptimizationScope, string> = {
  performance: '效能',
  refactor: '重構',
  dependencies: '拿掉不需要的套件',
}

/**
 * 驗證或審查提出的優化需求（#92）：平台照這個開一個工作項目給優化工程師（同樣的目標只開一次）。
 * hard = 這是硬性的完成條件（例如需求寫「清單 1 秒內載入」）：那就不是另外開優化，而是這一項驗證不過、
 * 退回原本做的人（驗證報告不能交 pass）
 */
export const optimizationRequestSchema = z
  .object({
    /** 要達到的目標（例如「清單頁載入 1 秒內」「拿掉重複的日期格式化程式」） */
    target: nonEmpty(500),
    /** 證據：量到多少、怎麼量的、哪裡重複 */
    evidence: nonEmpty(),
    scope: z.enum(OPTIMIZATION_SCOPES),
    /** 跟畫面有關（打包大小、載入時間…）：優化做完由畫面驗證員驗證（案件有畫面時） */
    ui: z.boolean().default(false),
    hard: z.boolean().default(false),
  })
  .strict()
export type OptimizationRequest = z.infer<typeof optimizationRequestSchema>

/** 優化前後的一項數據（一定要寫怎麼量的） */
export const optimizationMetricSchema = z
  .object({
    /** 量什麼（例如「測試時間」「打包大小」「清單 API 的查詢次數」） */
    name: nonEmpty(200),
    /** 單位（ms、KB、次…） */
    unit: nonEmpty(50),
    before: z.number().finite(),
    after: z.number().finite(),
    /** 越小越好（lower）或越大越好（higher） */
    betterWhen: z.enum(['lower', 'higher']),
    /** 怎麼量的（指令、量幾次、取平均或中位數…），別人照著做要量得出來 */
    method: nonEmpty(),
  })
  .strict()
export type OptimizationMetric = z.infer<typeof optimizationMetricSchema>

export const optimizationDetailsSchema = z
  .object({
    /** 這項工作的分支（不能是 main／master） */
    branch: nonEmpty(200),
    commits: list(nonEmpty(200), 100).default([]),
    changedFiles: list(nonEmpty(500), 500).default([]),
    /** 這次優化的目標 */
    target: nonEmpty(500),
    scope: list(z.enum(OPTIMIZATION_SCOPES), 3).min(1, { error: '要寫優化範圍' }),
    /**
     * 優化前後的數據（一定要有，平台沒看到就退回）：測試時間、打包大小、查詢次數、載入時間…
     * 沒有寫在這裡的「變快了」不算數
     */
    metrics: list(optimizationMetricSchema, 50).default([]),
    /** 既有的測試全部要過（不能改變行為）：指令、是否全過、摘要 */
    tests: z
      .object({
        command: nonEmpty(500),
        passed: z.boolean(),
        summary: short,
        /** 沒過的測試名稱（有基準時：基準就已經失敗的不算，其他的都算這次優化造成的） */
        failingTests: failingTestsSchema,
      })
      .strict(),
    /** 有沒有改變行為（一定要是 false：優化不能改功能） */
    behaviourChanged: z.boolean(),
    /** 拿掉的套件（scope 有 dependencies 時寫） */
    removedDependencies: list(nonEmpty(200), 100).default([]),
    notDone: list(nonEmpty(), 50).default([]),
  })
  .strict()
export type OptimizationDetails = z.infer<typeof optimizationDetailsSchema>

/** 優化數據的問題（平台檢查，有問題就退回優化工程師）：沒有數據、數據不完整 */
export function checkOptimizationMetrics(details: unknown): string[] {
  const parsed = optimizationDetailsSchema.safeParse(details)
  if (!parsed.success) {
    return [
      `優化報告（details）格式不對：${parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join('.') || '（整份）'}：${i.message}`)
        .join('；')}`,
    ]
  }
  if (parsed.data.metrics.length === 0) {
    return [
      '優化報告沒有附優化前後的數據（details.metrics：量什麼、單位、優化前、優化後、怎麼量的），平台不收',
    ]
  }
  return []
}

/** 比較優化前後：哪幾項變好、哪幾項變差；improved = 至少一項變好、而且沒有任何一項變差 */
export function compareOptimizationMetrics(metrics: ReadonlyArray<OptimizationMetric>): {
  improved: boolean
  better: string[]
  worse: string[]
  same: string[]
} {
  const better: string[] = []
  const worse: string[] = []
  const same: string[] = []
  for (const m of metrics) {
    const delta = m.betterWhen === 'lower' ? m.before - m.after : m.after - m.before
    if (delta > 0) better.push(m.name)
    else if (delta < 0) worse.push(m.name)
    else same.push(m.name)
  }
  return { improved: better.length > 0 && worse.length === 0, better, worse, same }
}

/** 一項數據寫成白話：「測試時間 12000 → 8000 ms（npm test 跑 3 次取中位數）」 */
export function describeOptimizationMetric(m: OptimizationMetric): string {
  return `${m.name} ${m.before} → ${m.after} ${m.unit}（${m.betterWhen === 'lower' ? '越小越好' : '越大越好'}；量法：${m.method}）`
}

/** 優化需求的去重 key：範圍＋目標（去掉空白、標點、大小寫） */
export function optimizationKey(scope: OptimizationScope, target: string): string {
  return `${scope}|${target
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .slice(0, 200)}`
}

/* ───────── 驗證：驗證報告（verification-report） ───────── */

export const verificationDetailsSchema = z
  .object({
    /** 每項完成條件（需求的「怎樣算做好」、工作單的完成條件）測了什麼、結果 */
    criteria: list(
      z
        .object({
          id: idSchema,
          criterion: nonEmpty(),
          source: z.enum(['requirements', 'work-order', 'design', 'skill']),
          tested: nonEmpty(),
          result: z.enum(['pass', 'fail']),
          evidence: short.default(''),
          /** 截圖檔路徑（公司工作區裡） */
          screenshots: list(nonEmpty(500), 20).default([]),
          /** 不過時：重現步驟 */
          reproSteps: list(nonEmpty(), 30).default([]),
        })
        .strict(),
      200,
    ).min(1, { error: '每項完成條件都要有測過的紀錄' }),
    /** 畫面與互動跟設計稿比對（專案有畫面才有）：每個畫面 × 手機／電腦 */
    uiChecks: list(
      z
        .object({
          screen: nonEmpty(200),
          viewport: z.enum(['desktop', 'mobile']),
          matchesPrototype: z.boolean(),
          screenshot: nonEmpty(500),
          differences: short.default(''),
        })
        .strict(),
      200,
    ).default([]),
    /** 重跑開發寫的自動測試 */
    automatedTests: z
      .object({
        command: nonEmpty(500),
        passed: z.boolean(),
        /** 沒過的測試名稱（接手現有專案時平台拿來跟基準比：基準就已經失敗的不算在這個案件上） */
        failingTests: failingTestsSchema,
      })
      .strict(),
    /**
     * #92：量到效能／品質目標沒達到時，請平台開優化工作項目給優化工程師（不擋這一項合併）；
     * 目標是硬性的完成條件（hard=true）就照舊：這一項不過、decision=reject
     */
    optimizationRequests: list(optimizationRequestSchema, 10).default([]),
  })
  .strict()

/* ───────── 驗證：整體驗收報告（acceptance-report，#94） ───────── */

/** 每項驗收條件的結果：過／不過／沒辦法驗（例如要真的金流、要真人判斷好不好看） */
export const ACCEPTANCE_RESULTS = ['pass', 'fail', 'not-verifiable'] as const
export type AcceptanceResult = (typeof ACCEPTANCE_RESULTS)[number]
export const ACCEPTANCE_RESULT_NAMES: Record<AcceptanceResult, string> = {
  pass: '通過',
  fail: '不過',
  'not-verifiable': '無法驗證',
}

export const acceptanceCriterionSchema = z
  .object({
    /** 平台給的驗收條件編號（ac-1、ac-2…）：每一個都要出現剛好一次 */
    id: idSchema,
    /** 驗收條件原文（需求文件「怎樣算做好」的那一項） */
    text: nonEmpty(),
    result: z.enum(ACCEPTANCE_RESULTS),
    /** 證據：測試名稱與結果、指令輸出、截圖路徑；不過時寫看到什麼 */
    evidence: short.default(''),
    /** 怎麼驗的（跑了什麼、操作了什麼）；無法驗證時寫為什麼沒辦法驗 */
    howVerified: nonEmpty(),
    /** 不過時一定要寫：交給哪個工作項目角色修（例如 backend、frontend、db） */
    fixRole: idSchema.nullable().default(null),
    /** 不過時：要修什麼（給修的人看） */
    fixHint: short.default(''),
  })
  .strict()

export const acceptanceDetailsSchema = z
  .object({
    /** 需求文件每一項驗收條件逐項的結果 */
    criteria: list(acceptanceCriterionSchema, 300).min(1, {
      error: '每一項驗收條件都要有結果',
    }),
    /** 在 main 上跑的完整測試（指令與結果） */
    fullTest: z
      .object({
        command: nonEmpty(500),
        passed: z.boolean(),
        summary: short.default(''),
        /** 沒過的測試名稱（有基準時平台拿來比：基準就已經失敗的不算這個案件造成的） */
        failingTests: failingTestsSchema,
        /** 測試沒過、而且不是上面哪一項驗收條件造成的：交給哪個角色修 */
        fixRole: idSchema.nullable().default(null),
      })
      .strict(),
    /** 建置（有建置步驟才填） */
    build: z
      .object({ command: nonEmpty(500), passed: z.boolean(), summary: short.default('') })
      .strict()
      .nullable()
      .default(null),
    /** 整體結論：有任何一項不過（或測試、建置沒過）就是 fail */
    verdict: z.enum(['pass', 'fail']),
  })
  .strict()
export type AcceptanceDetails = z.infer<typeof acceptanceDetailsSchema>

/**
 * 平台檢查整體驗收報告有沒有照需求文件逐項驗（#94）：平台給的每個驗收條件編號都要出現剛好一次、
 * 不能多出不認得的編號、不過的項目寫的角色（fixRole）要是公司裡有人負責的角色。回傳問題清單（空 = 沒問題）
 */
export function checkAcceptanceCoverage(
  details: Pick<AcceptanceDetails, 'criteria' | 'fullTest'>,
  expected: ReadonlyArray<{ id: string }>,
  knownRoles: ReadonlySet<string>,
): string[] {
  const out: string[] = []
  const count = new Map<string, number>()
  for (const c of details.criteria) count.set(c.id, (count.get(c.id) ?? 0) + 1)
  const want = new Set(expected.map((e) => e.id))
  const missing = expected.filter((e) => !count.has(e.id)).map((e) => e.id)
  if (missing.length > 0) out.push(`少了驗收條件 ${missing.join('、')}（每一項都要有結果）`)
  const dup = [...count].filter(([, n]) => n > 1).map(([id]) => id)
  if (dup.length > 0) out.push(`驗收條件 ${dup.join('、')} 出現不只一次（每一項只能有一個結果）`)
  const extra = [...count.keys()].filter((id) => !want.has(id))
  if (extra.length > 0) {
    out.push(`多了平台沒有給的驗收條件編號 ${extra.join('、')}（只能用平台列的編號）`)
  }
  const roles = [...knownRoles].join('、')
  for (const c of details.criteria) {
    if (c.result === 'fail' && c.fixRole && !knownRoles.has(c.fixRole)) {
      out.push(`驗收條件 ${c.id} 的 fixRole「${c.fixRole}」沒有 agent 負責（可用：${roles}）`)
    }
  }
  if (details.fullTest.fixRole && !knownRoles.has(details.fullTest.fixRole)) {
    out.push(`fullTest.fixRole「${details.fullTest.fixRole}」沒有 agent 負責（可用：${roles}）`)
  }
  return out
}

/* ───────── 審查：審查意見（review-notes） ───────── */

export const REVIEW_SEVERITIES = ['must-fix', 'suggest'] as const
export const reviewDetailsSchema = z
  .object({
    comments: list(
      z
        .object({
          file: nonEmpty(500),
          line: z.number().int().min(1).nullable().default(null),
          problem: nonEmpty(),
          suggestion: nonEmpty(),
          /** must-fix = 一定要改；suggest = 建議改 */
          severity: z.enum(REVIEW_SEVERITIES),
        })
        .strict(),
      200,
    ).default([]),
    /** 看過的改動檔案（每個都要看） */
    filesReviewed: list(nonEmpty(500), 500).min(1, { error: '要列出看過的改動檔案' }),
    merge: z
      .object({
        merged: z.boolean(),
        /** 合併後的 commit */
        commit: z.string().max(100).nullable().default(null),
        /** 合併前確認過的關卡（驗證、審查；之後加資安） */
        gatesPassed: list(nonEmpty(100), 10).default([]),
      })
      .strict(),
    /** #92：看到重複、寫法很慢、不需要的套件：請平台開優化工作項目（不擋這一項合併；hard 不能是 true） */
    optimizationRequests: list(optimizationRequestSchema, 10).default([]),
  })
  .strict()

/* ───────── 文件：交接文件（handover-doc） ───────── */

export const handoverDetailsSchema = z
  .object({
    /** 給 agent 看的交接文件（格式固定、資訊完整） */
    agentDoc: z
      .object({
        path: nonEmpty(500),
        /** 現在做到哪 */
        status: nonEmpty(),
        next: list(nonEmpty(), 50).min(1),
        cautions: list(nonEmpty(), 50).default([]),
        decisions: list(
          z.object({ date: day, who: nonEmpty(200), what: nonEmpty(), why: nonEmpty() }).strict(),
          100,
        ).default([]),
      })
      .strict(),
    /** 給使用者的白話繁體中文摘要 */
    userSummary: nonEmpty(4000),
    /** 這次更新的文件（只能在 docs/ 下） */
    updatedFiles: list(nonEmpty(500), 100).default([]),
  })
  .strict()

/* ───────── 對照表與檢查 ───────── */

/** 格式 id → details 的 schema（不在表裡的格式只檢查共同欄位） */
export const FORMAT_DETAIL_SCHEMAS = {
  'work-order': workOrderDetailsSchema,
  'requirements-doc': requirementsDetailsSchema,
  'research-report': researchDetailsSchema,
  plan: planDetailsSchema,
  'architecture-doc': architectureDetailsSchema,
  schedule: scheduleDetailsSchema,
  'design-spec': designDetailsSchema,
  skill: skillDetailsSchema,
  'change-note': changeNoteDetailsSchema,
  'optimization-report': optimizationDetailsSchema,
  'verification-report': verificationDetailsSchema,
  'acceptance-report': acceptanceDetailsSchema,
  'baseline-report': baselineDetailsSchema,
  'review-notes': reviewDetailsSchema,
  'handover-doc': handoverDetailsSchema,
} as const satisfies Record<string, z.ZodType>
export type KnownFormatId = keyof typeof FORMAT_DETAIL_SCHEMAS
export type FormatDetails<F extends KnownFormatId> = z.infer<(typeof FORMAT_DETAIL_SCHEMAS)[F]>

export function isKnownFormat(id: string): id is KnownFormatId {
  return Object.hasOwn(FORMAT_DETAIL_SCHEMAS, id)
}

/**
 * 列出一個 schema 裡「只能填固定幾個值」的欄位（路徑 → 可用的值），給 agent 的交付說明用。
 * 整合試跑（#70）發現：範例只示範一個值，agent 會自己編別的值（例如驗證報告的 source 寫 "workitem"），
 * 平台檢查擋下後要整件重做。路徑寫法：`criteria[].source`。
 */
export function describeEnumFields(schema: z.ZodType): Array<{ path: string; values: string[] }> {
  const out: Array<{ path: string; values: string[] }> = []
  let json: unknown
  try {
    json = z.toJSONSchema(schema, { unrepresentable: 'any', io: 'input' })
  } catch {
    return out
  }
  const seen = new Set<string>()
  const walk = (node: unknown, path: string): void => {
    if (!node || typeof node !== 'object') return
    const n = node as Record<string, unknown>
    const values = Array.isArray(n.enum)
      ? n.enum.filter((v): v is string => typeof v === 'string')
      : typeof n.const === 'string'
        ? [n.const]
        : []
    if (values.length > 0 && path && !seen.has(path)) {
      seen.add(path)
      out.push({ path, values })
    }
    if (n.properties && typeof n.properties === 'object') {
      for (const [k, v] of Object.entries(n.properties as Record<string, unknown>)) {
        walk(v, path ? `${path}.${k}` : k)
      }
    }
    if (n.items) walk(n.items, `${path}[]`)
    for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
      const list = n[key]
      if (Array.isArray(list)) for (const v of list) walk(v, path)
    }
  }
  walk(json, '')
  return out
}

/** 退件也一定要有 details 的格式（退件的證據） */
const DETAILS_REQUIRED_ON_REJECT = new Set<string>([
  'verification-report',
  'acceptance-report',
  'review-notes',
])

export interface DetailIssue {
  path: Array<string | number>
  message: string
}

interface DeliverableLike {
  decision: 'pass' | 'reject' | 'question'
  formatId: string
  details?: unknown
  options?: ReadonlyArray<{ id?: string; recommended: boolean }>
  workItems?: ReadonlyArray<ScheduleItemLike>
}

/** 排程檢查用的工作項目欄位（handoff.ts 的 workItemSpecSchema） */
export interface ScheduleItemLike {
  id: string
  role?: string | undefined
  dependsOn?: readonly string[] | undefined
  priority?: WorkItemPriority | undefined
  estimateHours?: number | undefined
  dueAfterHours?: number | undefined
  estimateMinutes?: number | undefined
  dueAfterMinutes?: number | undefined
  scaffold?: boolean | undefined
  covers?: readonly string[] | undefined
}

/** 一個工作項目最少估幾分鐘（一次 agent 工作加上驗證與審查） */
export const MIN_ESTIMATE_MINUTES = 5

/** 估計時間（分鐘）：新欄位優先，舊的小時欄位換算 */
export function estimateMinutesOf(w: ScheduleItemLike): number | undefined {
  if (w.estimateMinutes !== undefined) return w.estimateMinutes
  return w.estimateHours !== undefined ? w.estimateHours * 60 : undefined
}

/** 預計開工後第幾分鐘完成：新欄位優先，舊的小時欄位換算 */
export function dueAfterMinutesOf(w: ScheduleItemLike): number | undefined {
  if (w.dueAfterMinutes !== undefined) return w.dueAfterMinutes
  return w.dueAfterHours !== undefined ? w.dueAfterHours * 60 : undefined
}

/**
 * 專案骨架的檢查（平台在派工前做）：公司工作區還沒有專案時，排程要剛好一個 scaffold: true 的工作項目，
 * 其他要用到專案的工作項目（needsProject 回 true 的：開發、測試、優化）都要直接或間接依賴它。
 * 已經有專案時不用排（排了最多一個）。回傳問題清單（空 = 沒問題）
 */
export function checkScheduleScaffold(
  items: ReadonlyArray<ScheduleItemLike>,
  opts: { required: boolean; needsProject: (w: ScheduleItemLike) => boolean },
): string[] {
  const out: string[] = []
  const scaffolds = items.filter((w) => w.scaffold === true)
  if (scaffolds.length > 1) {
    out.push(
      `專案骨架的工作項目（scaffold: true）只能有一個，現在有 ${scaffolds.length} 個：${scaffolds.map((w) => w.id).join('、')}`,
    )
    return out
  }
  if (!opts.required) return out
  const sc = scaffolds[0]
  if (!sc) {
    out.push(
      '公司工作區還沒有專案：排程要有剛好一個 scaffold: true 的工作項目（專案骨架：套件設定與安裝／測試／建置／啟動指令、測試工具、資料夾配置、.gitignore、README），其他開發、測試、優化的工作項目都要依賴它',
    )
    return out
  }
  if (!opts.needsProject(sc)) {
    out.push(
      `專案骨架「${sc.id}」要交給寫程式的角色（例如 backend），不能是「${sc.role ?? '（沒寫）'}」`,
    )
  }
  const byId = new Map(items.map((w) => [w.id, w]))
  const reaches = (id: string, seen = new Set<string>()): boolean => {
    if (id === sc.id) return true
    if (seen.has(id)) return false
    seen.add(id)
    return (byId.get(id)?.dependsOn ?? []).some((d) => reaches(d, seen))
  }
  const missing = items.filter((w) => w.id !== sc.id && opts.needsProject(w) && !reaches(w.id))
  if (missing.length > 0) {
    out.push(
      `這些工作項目沒有（直接或間接）依賴專案骨架「${sc.id}」：${missing.map((w) => w.id).join('、')}（沒有骨架它們沒辦法安裝、測試）`,
    )
  }
  return out
}

/**
 * 驗收條件有沒有都排到工作（平台在派工前做）：covers 只能寫平台列的編號（ac-N）；
 * 每一項驗收條件至少要有一個「不會被略過」的工作項目涵蓋。回傳問題清單（空 = 沒問題）
 */
export function checkScheduleCoverage(
  items: ReadonlyArray<ScheduleItemLike>,
  criteria: ReadonlyArray<{ id: string }>,
  skipped: (w: ScheduleItemLike) => boolean = () => false,
): string[] {
  const out: string[] = []
  const known = new Set(criteria.map((c) => c.id))
  for (const w of items) {
    const unknown = (w.covers ?? []).filter((id) => !known.has(id))
    if (unknown.length > 0) {
      out.push(
        `工作項目「${w.id}」的 covers 有平台沒有給的驗收條件編號：${unknown.join('、')}（只能用 ${[...known].join('、') || '（沒有）'}）`,
      )
    }
  }
  const covered = new Set(items.filter((w) => !skipped(w)).flatMap((w) => w.covers ?? []))
  const missing = criteria.filter((c) => !covered.has(c.id)).map((c) => c.id)
  if (missing.length > 0) {
    out.push(
      `驗收條件 ${missing.join('、')} 沒有任何工作項目涵蓋（每一項都要寫在至少一個工作項目的 covers；會被略過的設計、畫面驗證工作項目不算）`,
    )
  }
  return out
}

/**
 * 找工作項目依賴裡的循環（例如 wi-1 → wi-2 → wi-1）；回傳循環的路徑，沒有回 null。
 * 不存在的 id 不算（另外檢查）。
 */
export function findDependencyCycle(items: ReadonlyArray<ScheduleItemLike>): string[] | null {
  const deps = new Map(items.map((w) => [w.id, w.dependsOn ?? []]))
  const state = new Map<string, 1 | 2>()
  const stack: string[] = []
  const visit = (id: string): string[] | null => {
    const s = state.get(id)
    if (s === 2) return null
    if (s === 1) return [...stack.slice(stack.indexOf(id)), id]
    state.set(id, 1)
    stack.push(id)
    for (const d of deps.get(id) ?? []) {
      if (!deps.has(d)) continue
      const found = visit(d)
      if (found) return found
    }
    stack.pop()
    state.set(id, 2)
    return null
  }
  for (const w of items) {
    const found = visit(w.id)
    if (found) return found
  }
  return null
}

/**
 * 排程的工作項目跟公司設定對不對（#88，平台在派工前檢查）：role 要是公司裡有 agent 負責的角色。
 * 回傳問題清單（空 = 沒問題）。
 */
export function checkScheduleRoles(
  items: ReadonlyArray<ScheduleItemLike>,
  knownRoles: ReadonlySet<string>,
): string[] {
  const out: string[] = []
  for (const w of items) {
    if (!w.role) out.push(`工作項目「${w.id}」沒有寫 role（交給哪種工程師）`)
    else if (!knownRoles.has(w.role)) {
      out.push(
        `工作項目「${w.id}」的 role「${w.role}」沒有 agent 負責（可用：${[...knownRoles].join('、')}）`,
      )
    }
  }
  return out
}

/**
 * 檢查交付的 details：格式、以及跟 decision 有關的規則（例如驗證不能有不過的項目還交 pass、
 * 審查有「一定要改」就不能 pass）。回傳問題清單（空 = 沒問題）。
 */
export function checkDeliverableDetails(
  d: DeliverableLike,
  /**
   * baseline：平台知道的基準。不給 = 不知道（runner 與事件格式檢查：測試沒過但有列出 failingTests 的先放行）；
   * null = 這個案件沒有基準（測試沒過就是沒過）；有給 = 沒過的測試都在基準的失敗清單裡才放行
   */
  ctx: { baseline?: BaselineContext | 'unknown' | null } = {},
): DetailIssue[] {
  const baseline = ctx.baseline === undefined ? 'unknown' : ctx.baseline
  const issues: DetailIssue[] = []
  const add = (path: Array<string | number>, message: string) =>
    issues.push({ path: ['details', ...path], message })
  if (!isKnownFormat(d.formatId)) return issues
  const required =
    d.decision === 'pass' || (d.decision === 'reject' && DETAILS_REQUIRED_ON_REJECT.has(d.formatId))
  if (d.details === undefined || d.details === null) {
    if (required) add([], `交付格式「${d.formatId}」要有 details（結構化內容）`)
    return issues
  }
  const parsed = FORMAT_DETAIL_SCHEMAS[d.formatId].safeParse(d.details)
  if (!parsed.success) {
    for (const i of parsed.error.issues) add(i.path as Array<string | number>, i.message)
    return issues
  }
  const v = parsed.data
  switch (d.formatId) {
    case 'requirements-doc': {
      const r = v as FormatDetails<'requirements-doc'>
      if (d.decision === 'pass' && r.pending.length > 0) {
        add(['pending'], '交給規劃部門時「待確認」要是空的（還有題目就 decision=question）')
      }
      break
    }
    case 'research-report': {
      const r = v as FormatDetails<'research-report'>
      const ids = new Set(r.items.map((x) => x.id))
      r.items.forEach((it, i) => {
        const want = expectedFreshness(it)
        if (it.freshness !== want) {
          add(['items', i, 'freshness'], `新鮮度應該是「${FRESHNESS_NAMES[want]}」（${want}）`)
        }
        if (it.important && it.corroboratingUrls.length === 0) {
          add(['items', i, 'corroboratingUrls'], '重要說法至少要兩個來源互相印證')
        }
      })
      r.questions.forEach((q, i) => {
        if (q.status === 'answered' && q.itemIds.length === 0) {
          add(['questions', i, 'itemIds'], '有答案的問題要附來源（itemIds）')
        }
        if (q.status === 'not-found' && !q.answer.includes('查不到')) {
          add(['questions', i, 'answer'], '查不到的問題，answer 要寫明「查不到」')
        }
        q.itemIds.forEach((id, j) => {
          if (!ids.has(id)) add(['questions', i, 'itemIds', j], `沒有 id 為「${id}」的來源項目`)
        })
      })
      for (const [key, rows] of [
        ['comparisons', r.comparisons],
        ['costAndLicense', r.costAndLicense],
      ] as const) {
        rows.forEach((row, i) =>
          row.itemIds.forEach((id, j) => {
            if (!ids.has(id)) add([key, i, 'itemIds', j], `沒有 id 為「${id}」的來源項目`)
          }),
        )
      }
      if (r.queryKind === 'tech' && d.decision === 'pass' && r.costAndLicense.length === 0) {
        add(['costAndLicense'], '技術比較報告要寫費用與授權')
      }
      r.reusedReports.forEach((rep, i) => {
        const max = REUSED_REPORT_MAX_AGE_DAYS[rep.kind]
        if (daysBetween(rep.reportDate, rep.usedAt) > max && !rep.rechecked) {
          add(
            ['reusedReports', i, 'rechecked'],
            `引用的${rep.kind === 'tech' ? '技術報告' : '產品比較'}超過 ${max} 天，要重新查證`,
          )
        }
      })
      break
    }
    case 'plan': {
      const p = v as FormatDetails<'plan'>
      const wi = new Set((d.workItems ?? []).map((w) => w.id))
      p.order.forEach((id, i) => {
        if (!wi.has(id)) add(['order', i], `先後順序裡的「${id}」不在工作項目清單`)
      })
      // 2～3 個方案、剛好一個建議：交給使用者確認關卡時由 checkPlanForGate 檢查
      // （規劃部門回覆設計部門的討論時不一定附方案）
      break
    }
    case 'architecture-doc': {
      const a = v as FormatDetails<'architecture-doc'>
      if (!/^docs\/architecture\/.+/.test(a.docPath.trim()))
        add(['docPath'], '架構文件要寫在 docs/architecture/ 下')
      if (a.recommendedOptionId !== null) {
        const rec = (d.options ?? []).find((o) => o.recommended)
        if (!rec || rec.id !== a.recommendedOptionId)
          add(['recommendedOptionId'], '建議的方案要跟 options 裡標 recommended 的同一個')
      }
      if (d.decision === 'pass') {
        if (a.commands === null)
          add(
            ['commands'],
            '要寫專案的指令 commands（test 一定要是指令；install、build、start 專案沒有這一步就寫 null；以及 port 怎麼決定）',
          )
        if (a.layout.length === 0)
          add(['layout'], '要寫目錄配置 layout（最上層有哪些資料夾、各放什麼）')
        a.interfaces.forEach((it, i) => {
          const need = (k: 'method' | 'path' | 'input' | 'output' | 'usage', what: string) => {
            if (!it[k] || it[k].trim() === '')
              add(['interfaces', i, k], `介面「${it.name}」（${it.kind}）要寫${what}（${k}）`)
          }
          if (it.kind === 'api') {
            need('method', 'HTTP 方法')
            need('path', '路徑')
            need('input', '輸入')
            need('output', '輸出')
            if (!it.errors || it.errors.length === 0)
              add(
                ['interfaces', i, 'errors'],
                `介面「${it.name}」（api）要寫錯誤情況（errors：狀態碼與什麼時候發生）`,
              )
          }
          if (it.kind === 'cli') {
            need('usage', '用法')
            if (!it.exitCodes || it.exitCodes.length === 0)
              add(
                ['interfaces', i, 'exitCodes'],
                `介面「${it.name}」（cli）要寫結束代碼（exitCodes）`,
              )
          }
        })
      }
      break
    }
    case 'schedule': {
      const s = v as FormatDetails<'schedule'>
      if (!/^docs\/plans\/.+/.test(s.docPath.trim()))
        add(['docPath'], '排程文件要寫在 docs/plans/ 下')
      const items = d.workItems ?? []
      if (d.decision === 'pass' && items.length === 0) {
        issues.push({ path: ['workItems'], message: '排程要有工作項目' })
        break
      }
      const ids = new Set(items.map((w) => w.id))
      const due = new Map(items.map((w) => [w.id, dueAfterMinutesOf(w)]))
      if (
        d.decision === 'pass' &&
        s.totalEstimateMinutes === undefined &&
        s.totalEstimateHours === undefined
      )
        add(['totalEstimateMinutes'], '要寫全部加起來估計幾分鐘（totalEstimateMinutes）')
      items.forEach((w, i) => {
        const at = (k: string) => ({ path: ['workItems', i, k], message: '' })
        if (!w.role) issues.push({ ...at('role'), message: `工作項目「${w.id}」要寫 role` })
        if (!w.priority)
          issues.push({ ...at('priority'), message: `工作項目「${w.id}」要寫 priority` })
        const est = estimateMinutesOf(w)
        const dueAt = dueAfterMinutesOf(w)
        if (est === undefined)
          issues.push({
            ...at('estimateMinutes'),
            message: `工作項目「${w.id}」要寫估計時間（estimateMinutes，分鐘）`,
          })
        if (dueAt === undefined)
          issues.push({
            ...at('dueAfterMinutes'),
            message: `工作項目「${w.id}」要寫預計完成時間（dueAfterMinutes，開工後第幾分鐘）`,
          })
        if (w.estimateMinutes !== undefined && w.estimateMinutes < MIN_ESTIMATE_MINUTES)
          issues.push({
            ...at('estimateMinutes'),
            message: `工作項目「${w.id}」的估計時間至少 ${MIN_ESTIMATE_MINUTES} 分鐘（一次工作加上驗證與審查）`,
          })
        if (est !== undefined && dueAt !== undefined && dueAt < est) {
          issues.push({ ...at('dueAfterMinutes'), message: '預計完成時間不能早於估計時間' })
        }
        ;(w.dependsOn ?? []).forEach((dep, j) => {
          const p = { path: ['workItems', i, 'dependsOn', j] }
          if (dep === w.id) issues.push({ ...p, message: `工作項目「${w.id}」不能依賴自己` })
          else if (!ids.has(dep))
            issues.push({ ...p, message: `工作項目「${w.id}」依賴的「${dep}」不在工作項目清單` })
          else {
            const depDue = due.get(dep)
            const mine = dueAfterMinutesOf(w)
            if (depDue !== undefined && mine !== undefined && mine < depDue)
              issues.push({
                ...p,
                message: `工作項目「${w.id}」的預計完成時間早於它依賴的「${dep}」`,
              })
          }
        })
      })
      const cycle = findDependencyCycle(items)
      if (cycle) {
        issues.push({ path: ['workItems'], message: `工作項目的依賴有循環：${cycle.join(' → ')}` })
      }
      const rank = (p: WorkItemPriority) => WORK_ITEM_PRIORITIES.indexOf(p)
      s.features.forEach((f, i) => {
        f.workItemIds.forEach((id, j) => {
          if (!ids.has(id)) add(['features', i, 'workItemIds', j], `「${id}」不在工作項目清單`)
        })
        const prev = s.features[i - 1]
        if (prev && rank(prev.priority) > rank(f.priority))
          add(['features', i, 'priority'], '功能要依優先程度排（必要 → 重要 → 加分）')
      })
      const inFeature = new Set(s.features.flatMap((f) => f.workItemIds))
      for (const w of items) {
        if (!inFeature.has(w.id))
          add(['features'], `工作項目「${w.id}」不屬於任何功能（每個工作項目都要對到功能）`)
      }
      const pos = new Map<string, number>()
      s.order.forEach((id, i) => {
        if (!ids.has(id)) add(['order', i], `時間軸裡的「${id}」不在工作項目清單`)
        else if (pos.has(id)) add(['order', i], `時間軸裡「${id}」出現兩次`)
        else pos.set(id, i)
      })
      for (const w of items) {
        const p = pos.get(w.id)
        if (p === undefined) {
          add(['order'], `時間軸少了工作項目「${w.id}」`)
          continue
        }
        for (const dep of w.dependsOn ?? []) {
          const q = pos.get(dep)
          if (q !== undefined && q > p)
            add(['order'], `時間軸裡「${w.id}」排在它依賴的「${dep}」前面`)
        }
      }
      break
    }
    case 'design-spec': {
      const ds = v as FormatDetails<'design-spec'>
      ds.screens.forEach((s, i) => {
        for (const vp of ['desktop', 'mobile'] as const) {
          if (!s.viewports.includes(vp))
            add(
              ['screens', i, 'viewports'],
              `畫面「${s.name}」少了${vp === 'desktop' ? '電腦' : '手機'}尺寸`,
            )
        }
      })
      break
    }
    case 'skill': {
      const s = v as FormatDetails<'skill'>
      if (s.origin === 'external' && s.sourceUrl === null)
        add(['sourceUrl'], '外來技能要寫來源網址')
      if (s.origin === 'internal' && s.userApproval !== 'not-needed') {
        add(['userApproval'], '自己寫的技能不用使用者點頭（not-needed）')
      }
      if (s.origin === 'external' && s.userApproval === 'not-needed') {
        add(['userApproval'], '外來技能要使用者點頭才能放進技能庫')
      }
      if (s.inLibrary) {
        if (s.review !== 'passed' || s.verification !== 'passed') {
          add(['inLibrary'], '技能要通過審查與驗證才能放進技能庫')
        }
        if (s.origin === 'external' && s.userApproval !== 'approved') {
          add(['inLibrary'], '外來技能要使用者點頭（approved）才能放進技能庫')
        }
      }
      break
    }
    case 'change-note': {
      const c = v as FormatDetails<'change-note'>
      if (/^(main|master)$/i.test(c.branch.trim()))
        add(['branch'], '開發要在自己的分支上做，不能是 main／master')
      if (d.decision === 'pass' && !c.tests.passed)
        add(['tests', 'passed'], '自己的測試要全過才能交給驗證部門')
      break
    }
    case 'optimization-report': {
      const o = v as FormatDetails<'optimization-report'>
      if (/^(main|master)$/i.test(o.branch.trim()))
        add(['branch'], '優化要在自己的分支上做，不能是 main／master')
      if (d.decision === 'pass' && !testsAcceptable(o.tests, baseline))
        add(
          ['tests', 'passed'],
          baselineTestProblem(o.tests, baseline) ??
            '既有的測試要全過才能交給驗證部門（優化不能改變行為）',
        )
      if (d.decision === 'pass' && o.behaviourChanged)
        add(['behaviourChanged'], '優化不能改變行為；要改功能請退件寫原因')
      break
    }
    case 'verification-report': {
      const r = v as FormatDetails<'verification-report'>
      const failed = r.criteria.filter((c) => c.result === 'fail')
      const uiFailed = r.uiChecks.filter((u) => !u.matchesPrototype)
      r.optimizationRequests.forEach((q, i) => {
        if (q.hard && d.decision === 'pass')
          add(
            ['optimizationRequests', i, 'hard'],
            '硬性的完成條件沒達到就不能交 pass：把那一項寫成不過、decision=reject（退回原本做的人）',
          )
      })
      r.criteria.forEach((c, i) => {
        if (c.result === 'fail' && c.reproSteps.length === 0)
          add(['criteria', i, 'reproSteps'], '不過的項目要寫重現步驟')
      })
      const tests = testsState(r.automatedTests, baseline)
      if (d.decision === 'pass' && (failed.length > 0 || uiFailed.length > 0 || tests === 'bad')) {
        add(
          [],
          baselineTestProblem(r.automatedTests, baseline) ??
            '有不過的項目（或自動測試沒過）就不能交 pass；不能降低標準讓它過',
        )
      }
      if (
        d.decision === 'reject' &&
        failed.length === 0 &&
        uiFailed.length === 0 &&
        tests === 'ok'
      ) {
        add(
          [],
          r.automatedTests.passed
            ? '退件要指出哪一項不過'
            : '沒過的測試在基準就已經失敗（或基準時測試就跑不起來），不能算在這個工作項目上：其他都過就交 pass，並在 notes 寫明哪些是原本就失敗的',
        )
      }
      break
    }
    case 'acceptance-report': {
      const r = v as FormatDetails<'acceptance-report'>
      const seen = new Set<string>()
      r.criteria.forEach((c, i) => {
        if (seen.has(c.id))
          add(['criteria', i, 'id'], `驗收條件「${c.id}」重複了（每一項只能出現一次）`)
        seen.add(c.id)
        if (c.result === 'fail' && !c.fixRole)
          add(['criteria', i, 'fixRole'], '不過的項目要寫交給哪個角色修（fixRole）')
        if (c.result === 'fail' && c.evidence.trim() === '')
          add(['criteria', i, 'evidence'], '不過的項目要寫證據（看到什麼）')
      })
      const failed = r.criteria.filter((c) => c.result === 'fail').length
      const tests = testsState(r.fullTest, baseline)
      const buildBroken = r.build !== null && !r.build.passed
      const testProblem = baselineTestProblem(r.fullTest, baseline)
      if (testProblem && tests === 'bad' && r.fullTest.failingTests.length === 0)
        add(['fullTest', 'failingTests'], testProblem)
      // 測試沒過、又沒有哪一項驗收條件不過：要寫交給誰修（不知道基準時，只在報告自己說不過的時候要求）
      if (
        failed === 0 &&
        !r.fullTest.fixRole &&
        (tests === 'bad' || (tests === 'undecided' && r.verdict === 'fail' && !buildBroken))
      )
        add(
          ['fullTest', 'fixRole'],
          '完整測試沒過、又沒有哪一項驗收條件不過時，要寫交給哪個角色修（fullTest.fixRole）',
        )
      const shouldFail = failed > 0 || buildBroken || tests === 'bad'
      const shouldPass = failed === 0 && !buildBroken && tests === 'ok'
      if (shouldFail && r.verdict !== 'fail')
        add(
          ['verdict'],
          testProblem ??
            '有不過的項目（或完整測試、建置沒過），verdict 要是 fail；不能降低標準讓它過',
        )
      if (shouldPass && r.verdict !== 'pass')
        add(
          ['verdict'],
          r.fullTest.passed
            ? '每一項都沒有不過、測試也過了，verdict 要是 pass（無法驗證的項目不算不過）'
            : '每一項都沒有不過，沒過的測試在基準就已經失敗（不算這個案件造成的）：verdict 要是 pass',
        )
      if (d.decision === 'pass' && r.verdict !== 'pass')
        add([], '整體驗收沒過就不能交 pass：decision 要是 reject')
      if (d.decision === 'reject' && r.verdict !== 'fail')
        add([], '整體驗收通過就交 pass；退件（reject）要有不過的項目')
      break
    }
    case 'baseline-report': {
      const r = v as FormatDetails<'baseline-report'>
      if (!/^verification\//.test(r.reportPath.replace(/\\/g, '/')))
        add(['reportPath'], '基準報告要寫在 verification/ 底下')
      for (const kind of ['install', 'test'] as const) {
        if (!r.commands.some((c) => c.kind === kind))
          add(
            ['commands'],
            `要有一筆 kind=${kind} 的結果（專案沒有這個指令就寫 result=not-present）`,
          )
      }
      r.commands.forEach((c, i) => {
        if ((c.result === 'pass' || c.result === 'fail') && c.command.trim() === '')
          add(['commands', i, 'command'], '跑過的指令要寫出實際的指令')
        if (c.result === 'not-runnable' && c.summary.trim() === '')
          add(['commands', i, 'summary'], '跑不起來要寫原因（缺什麼）')
        if (c.kind === 'test' && c.result === 'fail' && c.failingTests.length === 0)
          add(
            ['commands', i, 'failingTests'],
            '測試失敗要列出失敗的測試名稱（之後平台用它分辨哪些是原本就失敗的）',
          )
        if (c.result !== 'fail' && c.failingTests.length > 0)
          add(['commands', i, 'failingTests'], '沒有失敗的指令不能列失敗的測試')
      })
      if (r.commands.some((c) => c.result === 'not-runnable') && r.notVerifiable.length === 0)
        add(
          ['notVerifiable'],
          '有跑不起來的指令時，要在 notVerifiable 寫清楚哪些東西沒辦法驗證、為什麼',
        )
      break
    }
    case 'review-notes': {
      const r = v as FormatDetails<'review-notes'>
      const mustFix = r.comments.filter((c) => c.severity === 'must-fix').length
      if (d.decision === 'pass' && mustFix > 0)
        add(['comments'], `有 ${mustFix} 條「一定要改」就要退回開發`)
      if (d.decision === 'reject' && mustFix === 0)
        add(['comments'], '退回開發要至少一條「一定要改」')
      if (r.merge.merged && d.decision !== 'pass') add(['merge', 'merged'], '沒通過不能合併')
      r.optimizationRequests.forEach((q, i) => {
        if (q.hard)
          add(
            ['optimizationRequests', i, 'hard'],
            '審查提出的優化需求不擋合併（hard 要是 false）；一定要改的請寫成 must-fix 意見',
          )
      })
      break
    }
    default:
      break
  }
  return issues
}

/** 讀出已驗證的 details（套上預設值）；格式不認得或不對就回 null */
export function parseDetails<F extends KnownFormatId>(
  formatId: F,
  details: unknown,
): FormatDetails<F> | null {
  const r = FORMAT_DETAIL_SCHEMAS[formatId].safeParse(details)
  return r.success ? (r.data as FormatDetails<F>) : null
}

/* ───────── 給 agent 看的格式說明（寫進工作說明） ───────── */

/** 每個格式 details 的 JSON 範例（工作說明裡給 agent 照著填；測試會確認範例本身通過檢查） */
export const FORMAT_DETAIL_EXAMPLES: Record<KnownFormatId, unknown> = {
  'work-order': {
    workOrders: [
      {
        to: 'development',
        workItemId: 'wi-1',
        task: '做登入頁',
        doneWhen: '能用帳號密碼登入，測試全過',
      },
    ],
    progress: { busy: ['開發：wi-1'], waiting: [], stuck: [] },
    reportToUser: '規劃已確認，開始分派第 1 項工作。',
  },
  'requirements-doc': {
    goal: '做一個記帳網頁',
    audience: '自己一個人用',
    outOfScope: ['不做多人共用'],
    acceptance: [
      '可以新增一筆支出並在清單看到',
      '清單依日期排序，最新的在最上面',
      '重新整理頁面後資料還在',
    ],
    confirmed: ['只要電腦版與手機版網頁'],
    measurableTargets: ['清單 100 筆資料 1 秒內顯示（測試裡放 100 筆，量 API 回應時間）'],
    pending: [],
    chosenForUser: [
      { topic: '資料存哪', choice: '存在瀏覽器', reason: '使用者回「都可以」，需求部門選較簡單的' },
    ],
    version: { date: '2026-11-18', reason: '第一版' },
    needsUi: true,
  },
  'research-report': {
    queryKind: 'tech',
    questions: [
      {
        question: '有沒有現成的圖表套件？',
        status: 'answered',
        answer: '有，例如 Chart.js',
        itemIds: ['src-1'],
      },
      { question: '授權費用多少？', status: 'not-found', answer: '查不到官方價格頁', itemIds: [] },
    ],
    items: [
      {
        id: 'src-1',
        claim: 'Chart.js 4.x 是 MIT 授權',
        sourceUrl: 'https://github.com/chartjs/Chart.js/blob/master/LICENSE.md',
        sourceTitle: 'Chart.js LICENSE',
        official: true,
        publishedAt: '2026-06-01',
        checkedAt: '2026-11-18',
        freshness: 'official-recent',
        important: false,
        corroboratingUrls: [],
      },
    ],
    comparisons: [
      {
        subject: 'Chart.js',
        pros: ['文件完整'],
        cons: ['大量資料較慢'],
        betterAt: '上手快',
        recommendation: 'adopt',
        itemIds: ['src-1'],
      },
    ],
    costAndLicense: [{ subject: 'Chart.js', cost: '免費', license: 'MIT', itemIds: ['src-1'] }],
    conflicts: [],
    reusedReports: [],
  },
  plan: {
    architecture: '前端 Vue 單頁、後端 Node.js、資料存 SQLite',
    techChoices: [{ choice: 'SQLite', reason: '單人使用、免架設' }],
    risks: ['資料只存一台電腦，要備份'],
    coverage: {
      security: '只聽本機，不對外',
      cost: '無雲端費用',
      performance: '單人使用足夠',
      maintenance: '套件版本固定',
      failure: '存檔失敗時顯示錯誤並保留輸入',
    },
    estimate: { hours: 16, cost: 0, currency: 'TWD' },
    order: ['wi-1'],
  },
  'architecture-doc': {
    docPath: 'docs/architecture/記帳網頁.md',
    overview: '單頁網頁（Vue）呼叫 Node.js API，資料存 SQLite；前後端同一個容器、只聽本機',
    techChoices: [{ choice: 'SQLite', reason: '單人使用、免架設' }],
    modules: [
      { id: 'api', name: '後端 API', responsibility: '記帳資料的新增、查詢、刪除與輸入檢查' },
      { id: 'web', name: '前端畫面', responsibility: '清單頁與新增表單' },
    ],
    dataModel: [{ entity: 'Expense', fields: ['id', 'amount', 'note', 'spentAt'], notes: '' }],
    interfaces: [
      {
        name: '列出支出',
        kind: 'api',
        description: '列出支出，依日期新到舊',
        method: 'GET',
        path: '/api/expenses',
        input: '查詢參數 limit（1～200，預設 50）',
        output: '200：{ "items": [{ "id", "amount", "note", "spentAt" }] }',
        errors: ['400：limit 不是 1～200 的整數'],
      },
      {
        name: '新增支出',
        kind: 'api',
        description: '新增一筆，金額要大於 0',
        method: 'POST',
        path: '/api/expenses',
        input: 'JSON：{ "amount": 正整數, "note": 字串（最多 200 字）, "spentAt": "YYYY-MM-DD" }',
        output: '201：新增的那一筆',
        errors: ['400：金額不是正整數或日期格式不對', '500：存檔失敗'],
      },
    ],
    risks: [{ risk: '資料只存一台電腦', mitigation: '提供匯出 CSV 備份' }],
    coverage: {
      security: '只聽本機，不對外',
      cost: '無雲端費用',
      performance: '單人使用足夠',
      maintenance: '套件版本固定',
      failure: '存檔失敗時顯示錯誤並保留輸入',
    },
    needsUi: true,
    recommendedOptionId: null,
    commands: {
      install: 'npm ci',
      test: 'npm test',
      build: 'npm run build',
      start: 'npm start',
      port: '讀環境變數 PORT，沒有就 3000',
    },
    layout: [
      { path: 'server/', purpose: '後端 API 與資料存取' },
      { path: 'web/', purpose: '前端畫面' },
      { path: 'tests/', purpose: '整合測試' },
    ],
    criteriaModules: [
      { criterion: 'ac-1', modules: ['api', 'web'] },
      { criterion: 'ac-2', modules: ['api'] },
      { criterion: 'ac-3', modules: ['api'] },
    ],
    nonFunctional: [
      { target: '清單 1 秒內顯示（100 筆）', measure: '測試裡放 100 筆，量 API 回應時間' },
    ],
    testStrategy: '商業邏輯與 API 用 node:test 的單元與整合測試；畫面由畫面驗證員用瀏覽器實際操作',
  },
  schedule: {
    docPath: 'docs/plans/記帳網頁-排程.md',
    features: [
      {
        id: 'f-record',
        name: '記一筆支出並在清單看到',
        priority: 'must',
        workItemIds: ['wi-1', 'wi-2', 'wi-3'],
      },
    ],
    order: ['wi-1', 'wi-2', 'wi-3'],
    totalEstimateMinutes: 55,
  },
  'design-spec': {
    prototypePath: 'prototype/index.html',
    userFlow: ['打開首頁', '按「新增」', '填金額後儲存', '回到清單看到新的一筆'],
    screens: [
      {
        id: 'list',
        name: '清單頁',
        states: ['normal', 'loading', 'error', 'empty'],
        viewports: ['desktop', 'mobile'],
      },
    ],
    interactions: ['按「新增」打開表單；儲存中按鈕變灰'],
    styleGuide: {
      colors: '主色 #2f6fed',
      fonts: 'Noto Sans TC 16px',
      buttons: '圓角 6px，主要按鈕藍底白字',
    },
  },
  skill: {
    skillId: 'pixel-animation',
    name: '像素角色走路動畫',
    origin: 'internal',
    sourceUrl: null,
    license: null,
    version: '1.0.0',
    updatedAt: '2026-11-18',
    whenToUse: '要做像素角色走路動畫時',
    steps: ['準備 4 格精靈圖', '用 requestAnimationFrame 換格'],
    cautions: ['圖片要關掉平滑縮放'],
    review: 'passed',
    verification: 'passed',
    userApproval: 'not-needed',
    inLibrary: true,
  },
  'change-note': {
    branch: 'work/wi-1-login',
    commits: ['功能：登入頁'],
    changedFiles: ['src/login.ts', 'src/__tests__/login.test.ts'],
    tests: { command: 'npm test', passed: true, summary: '12 個測試全過' },
    notDone: [],
    howToRun: {
      start: 'npm start',
      env: 'PORT（平台給的連接埠）；其他設定見 .env.example',
      seed: 'npm run seed',
    },
    commandsChanged: null,
  },
  'optimization-report': {
    branch: 'work/wi-4',
    commits: ['重構：清單 API 改成一次查詢（拿掉 N+1）'],
    changedFiles: ['src/api/expenses.ts', 'src/api/__tests__/expenses.test.ts'],
    target: '清單 API 回應 200 ms 內',
    scope: ['performance'],
    metrics: [
      {
        name: '清單 API 回應時間',
        unit: 'ms',
        before: 840,
        after: 120,
        betterWhen: 'lower',
        method: '種子資料 1000 筆，curl 打 GET /api/expenses 20 次取中位數',
      },
      {
        name: '清單 API 的查詢次數',
        unit: '次',
        before: 101,
        after: 1,
        betterWhen: 'lower',
        method: '開 SQL 紀錄（DEBUG=sql）數一次請求的查詢',
      },
    ],
    tests: {
      command: 'npm test',
      passed: true,
      summary: '既有 48 個測試全過（優化前後一樣）',
      failingTests: [],
    },
    behaviourChanged: false,
    removedDependencies: [],
    notDone: [],
  },
  'verification-report': {
    criteria: [
      {
        id: 'c-1',
        criterion: '可以新增一筆支出並在清單看到',
        source: 'requirements',
        tested: '在電腦與手機尺寸各新增一筆',
        result: 'pass',
        evidence: '清單多一筆，金額正確',
        screenshots: ['verification/screens/list-desktop.png'],
        reproSteps: [],
      },
    ],
    uiChecks: [
      {
        screen: '清單頁',
        viewport: 'desktop',
        matchesPrototype: true,
        screenshot: 'verification/screens/list-desktop.png',
        differences: '',
      },
      {
        screen: '清單頁',
        viewport: 'mobile',
        matchesPrototype: true,
        screenshot: 'verification/screens/list-mobile.png',
        differences: '',
      },
    ],
    automatedTests: { command: 'npm test', passed: true, failingTests: [] },
    optimizationRequests: [],
  },
  'baseline-report': {
    reportPath: 'verification/baseline.md',
    stack: 'Node.js 24、Express、測試用 node:test',
    commands: [
      {
        kind: 'install',
        command: 'npm ci',
        result: 'pass',
        durationSeconds: 21,
        summary: '裝了 143 個套件',
        failingTests: [],
      },
      {
        kind: 'test',
        command: 'npm test',
        result: 'fail',
        durationSeconds: 8,
        summary: '42 個測試：40 過、2 失敗',
        failingTests: [
          'test/report.test.js > 月報表四捨五入',
          'test/export.test.js > 匯出 CSV 的編碼',
        ],
      },
      {
        kind: 'build',
        command: '',
        result: 'not-present',
        durationSeconds: 0,
        summary: 'package.json 沒有 build',
        failingTests: [],
      },
      {
        kind: 'lint',
        command: 'npm run lint',
        result: 'pass',
        durationSeconds: 4,
        summary: '沒有錯誤',
        failingTests: [],
      },
    ],
    notVerifiable: [
      { what: '寄信功能的整合測試', reason: '要連真的 SMTP 伺服器，容器裡沒有（測試自己跳過了）' },
    ],
  },
  'acceptance-report': {
    criteria: [
      {
        id: 'ac-1',
        text: '可以新增一筆支出並在清單看到',
        result: 'pass',
        evidence: 'tests/expense.test.ts「新增後清單多一筆」通過；瀏覽器實際新增一筆，清單多一筆',
        howVerified: '在 main 跑 npm test，再啟動程式實際操作一次',
        fixRole: null,
        fixHint: '',
      },
      {
        id: 'ac-2',
        text: '金額可以用信用卡付款',
        result: 'not-verifiable',
        evidence: '',
        howVerified: '需要真的金流帳號，測試環境沒有，沒辦法驗',
        fixRole: null,
        fixHint: '',
      },
    ],
    fullTest: {
      command: 'npm test',
      passed: true,
      summary: '52 個測試全過',
      failingTests: [],
      fixRole: null,
    },
    build: { command: 'npm run build', passed: true, summary: '建置成功' },
    verdict: 'pass',
  },
  'review-notes': {
    comments: [
      {
        file: 'src/login.ts',
        line: 42,
        problem: '錯誤訊息直接顯示例外內容',
        suggestion: '改成固定的中文訊息',
        severity: 'suggest',
      },
    ],
    filesReviewed: ['src/login.ts', 'src/__tests__/login.test.ts'],
    merge: { merged: true, commit: 'abc1234', gatesPassed: ['verification', 'review'] },
    optimizationRequests: [],
  },
  'handover-doc': {
    agentDoc: {
      path: 'docs/交接.md',
      status: '規劃書已確認，開發正在做 wi-1',
      next: ['驗證部門測 wi-1'],
      cautions: ['資料只存一台電腦'],
      decisions: [{ date: '2026-11-18', who: '使用者', what: '選方案 B', why: '平衡時間與擴充性' }],
    },
    userSummary: '規劃已經確認，現在開始寫第一項功能（登入頁）。',
    updatedFiles: ['docs/交接.md', 'docs/進度紀錄.md'],
  },
}

/**
 * 排程（schedule）交付的 workItems 範例（#88）：跟 details 範例對得上（features、order 用的 id），
 * 工作說明裡給排程規劃師照著填；測試會確認範例本身通過檢查
 */
export const SCHEDULE_WORK_ITEMS_EXAMPLE = [
  {
    id: 'wi-1',
    title: '專案骨架',
    doneWhen: 'npm ci、npm test、npm run build、npm start 都能跑（測試至少一個、會過）',
    role: 'backend',
    dependsOn: [],
    priority: 'must',
    estimateMinutes: 10,
    dueAfterMinutes: 15,
    scaffold: true,
    covers: [],
  },
  {
    id: 'wi-2',
    title: '支出資料表與 API',
    doneWhen: '新增與查詢 API 可用、單元測試通過',
    role: 'backend',
    dependsOn: ['wi-1'],
    priority: 'must',
    estimateMinutes: 15,
    dueAfterMinutes: 35,
    covers: ['ac-1', 'ac-2', 'ac-3'],
  },
  {
    id: 'wi-3',
    title: '清單頁與新增表單',
    doneWhen: '畫面可以新增一筆並在清單看到，手機與電腦都正常',
    role: 'frontend',
    dependsOn: ['wi-2'],
    priority: 'must',
    estimateMinutes: 15,
    dueAfterMinutes: 55,
    covers: ['ac-1'],
  },
] as const
