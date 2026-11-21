import { z } from 'zod'
import { idSchema } from './common.ts'
import {
  AGENT_MODES,
  FAKE_OUTCOMES,
  SESSION_OUTCOMES,
  TOOL_KINDS,
  agentEventSchema,
  claudeJobOptionsSchema,
  fakeActionSchema,
  fakeScriptSchema,
} from './agentEvent.ts'
import { fakeResultSpecSchema } from './handoff.ts'
import { flowPlatformEventSchemas } from './flowCase.ts'
import { criticalAlertSchema } from './nightMode.ts'
import { companyRecordSchema } from '../api.ts'

/**
 * 平台這一層的 agent 狀態、工作（run）、排隊與額度（#63）。
 * 事件（agentEvent.ts）是 runner 回報的；這裡是平台根據事件與排隊規則算出來的狀態。
 */

/**
 * agent 狀態（畫面的角色動作依此決定）：
 * - idle：閒置（閒晃、玩貓）
 * - queued：有工作但名額滿了，在排隊（坐在座位等，頭上顯示第幾位）
 * - running：正在呼叫 AI 做事（回座位忙碌），唯一佔名額的狀態
 * - waiting_user：在等使用者回答（冒驚嘆號），不佔名額
 * - waiting_handoff：在等別的部門交付（坐在椅子上轉圈圈），不佔名額；由流程引擎（#64）設定
 * - paused：被暫停（額度不足或公司暫停），不佔名額，等使用者恢復
 */
export const AGENT_STATES = [
  'idle',
  'queued',
  'running',
  'waiting_user',
  'waiting_handoff',
  'paused',
] as const
export type AgentState = (typeof AGENT_STATES)[number]

/** 暫停原因：quota = 額度不足（剩 20% 以下）；company = 公司被暫停 */
export const PAUSE_REASONS = ['quota', 'company'] as const
export type PauseReason = (typeof PAUSE_REASONS)[number]

/**
 * 一件工作（work item）的狀態：
 * queued → running → succeeded／failed／cancelled／waiting_user；
 * 執行中被暫停 → paused（之後恢復會從頭開新對話，回到 queued）
 */
export const RUN_STATUSES = [
  'queued',
  'running',
  'paused',
  'waiting_user',
  'succeeded',
  'failed',
  'cancelled',
] as const
export type RunStatus = (typeof RUN_STATUSES)[number]
export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ['queued', 'running', 'paused']

export const agentKeySchema = z
  .object({
    companyId: idSchema,
    departmentId: idSchema,
    agentId: idSchema,
  })
  .strict()
export type AgentKey = z.infer<typeof agentKeySchema>

export const toolActivitySchema = z
  .object({
    tool: z.string(),
    kind: z.enum(TOOL_KINDS),
    detail: z.string().nullable(),
  })
  .strict()
export type ToolActivity = z.infer<typeof toolActivitySchema>

export const agentUsageSchema = z
  .object({
    inputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
    costUsd: z.number().min(0),
  })
  .strict()
export type AgentUsage = z.infer<typeof agentUsageSchema>

export const agentRunSchema = z
  .object({
    id: z.string().min(1),
    companyId: idSchema,
    departmentId: idSchema,
    agentId: idSchema,
    prompt: z.string(),
    mode: z.enum(AGENT_MODES),
    fake: fakeScriptSchema.nullable(),
    /** claude 模式：部門工作說明、工具權限、交付格式（#65，派工時從公司設定組好；fake 是 null） */
    claude: claudeJobOptionsSchema.nullable().default(null),
    /**
     * 工作目錄（相對公司工作區，例如 `.worktrees/wi-1`）：開發工作項目各自一個 git worktree（#70 第二次試跑）。
     * null = 公司工作區本身（主線 main 的工作樹）
     */
    workdir: z.string().nullable().default(null),
    status: z.enum(RUN_STATUSES),
    /** 排隊序號（先來先跑；越小越早） */
    seq: z.number().int().min(1),
    /** 第幾次執行（被暫停後恢復會再跑一次，每次都是新對話） */
    attempt: z.number().int().min(0),
    pausedReason: z.enum(PAUSE_REASONS).nullable(),
    createdAt: z.iso.datetime(),
    startedAt: z.iso.datetime().nullable(),
    finishedAt: z.iso.datetime().nullable(),
    outcome: z.enum(SESSION_OUTCOMES).nullable(),
    summary: z.string().nullable(),
    question: z.string().nullable(),
    error: z.string().nullable(),
    usage: agentUsageSchema,
    /** 這次工作收到的事件數（完整事件在 companies/<id>/runs/<runId>.ndjson） */
    eventCount: z.number().int().min(0),
  })
  .strict()
export type AgentRun = z.infer<typeof agentRunSchema>

/** 一個 agent 現在的狀態（畫面用） */
export const agentStatusSchema = z
  .object({
    companyId: idSchema,
    departmentId: idSchema,
    agentId: idSchema,
    /** 顯示名稱（從公司設定讀） */
    departmentName: z.string(),
    agentName: z.string(),
    /** 部門的工具權限設定 id、工作說明檔、claude 模式可用的工具（#65，除錯頁顯示） */
    toolProfile: z.string().nullable().default(null),
    promptFile: z.string().nullable().default(null),
    sdkTools: z.array(z.string()).default([]),
    state: z.enum(AGENT_STATES),
    /** queued 時排第幾位（1 起算），其他狀態 null */
    queuePosition: z.number().int().min(1).nullable(),
    /** 目前（或最後一次）的工作 */
    runId: z.string().nullable(),
    /** running 時正在用的工具 */
    activity: toolActivitySchema.nullable(),
    /** waiting_user 時的問題 */
    question: z.string().nullable(),
    /** waiting_handoff 時在等誰（部門 id） */
    waitingFor: z.string().nullable(),
    pausedReason: z.enum(PAUSE_REASONS).nullable(),
    lastOutcome: z.enum(SESSION_OUTCOMES).nullable(),
    updatedAt: z.iso.datetime(),
  })
  .strict()
export type AgentStatus = z.infer<typeof agentStatusSchema>

/* ───────── 額度 ───────── */

/**
 * Claude SDK rate_limit_event 的 status（SDK 0.3.327 `SDKRateLimitInfo.status`）：
 * allowed = 正常；allowed_warning = 快到上限的警告；rejected = 已達上限（硬上限，馬上暫停）
 */
export const QUOTA_LIMIT_STATUSES = ['allowed', 'allowed_warning', 'rejected'] as const
export type QuotaLimitStatus = (typeof QUOTA_LIMIT_STATUSES)[number]

/** 額度來源：fake = 假的（開發用）；claude-events = 從 claude 模式工作的 rate_limit 事件來 */
export const QUOTA_SOURCES = ['fake', 'claude-events'] as const

export const quotaWindowSchema = z
  .object({
    /** 剩下幾 %（0～100） */
    remainingPercent: z.number().min(0).max(100),
    /** 何時重置（ISO）；不知道就是 null */
    resetsAt: z.iso.datetime().nullable(),
    /** SDK 回報的狀態（真的額度才有；假額度沒有） */
    status: z.enum(QUOTA_LIMIT_STATUSES).nullable().optional(),
    /** 這個額度最後一次更新的時間（真的額度才有） */
    updatedAt: z.iso.datetime().nullable().optional(),
  })
  .strict()
export type QuotaWindow = z.infer<typeof quotaWindowSchema>

/** 5 小時、每週以外 SDK 回報的額度（例如 seven_day_opus、seven_day_sonnet、overage） */
export const quotaExtraWindowSchema = z
  .object({
    /** SDK 的 rateLimitType；SDK 沒說是哪個額度時是 unspecified */
    id: z.string().max(60),
    /** 剩下幾 %；SDK 沒給使用比例就是 null */
    remainingPercent: z.number().min(0).max(100).nullable(),
    resetsAt: z.iso.datetime().nullable(),
    status: z.enum(QUOTA_LIMIT_STATUSES).nullable(),
    updatedAt: z.iso.datetime(),
  })
  .strict()
export type QuotaExtraWindow = z.infer<typeof quotaExtraWindowSchema>

export const quotaSnapshotSchema = z
  .object({
    /** 額度從哪裡來：fake／claude-events（見 QUOTA_SOURCES） */
    source: z.string(),
    fiveHour: quotaWindowSchema.nullable(),
    weekly: quotaWindowSchema.nullable(),
    /** 其他額度（真的額度才有）；只顯示，% 不拿來暫停，但 status=rejected 會暫停 */
    others: z.array(quotaExtraWindowSchema).optional(),
    /** 最後一次收到額度資料的時間；claude-events 還沒有任何資料時是 null */
    lastEventAt: z.iso.datetime().nullable().optional(),
    updatedAt: z.iso.datetime(),
  })
  .strict()
export type QuotaSnapshot = z.infer<typeof quotaSnapshotSchema>

/** 暫停原因改過之前的樣子（例如先因 % 暫停、之後收到 rejected 改成已達上限） */
export const quotaPauseHistoryEntrySchema = z
  .object({
    /** 這個原因從什麼時候開始 */
    at: z.iso.datetime(),
    reason: z.string(),
    windows: z.array(z.enum(['fiveHour', 'weekly'])),
    hardLimit: z.array(z.string().max(60)),
  })
  .strict()
export type QuotaPauseHistoryEntry = z.infer<typeof quotaPauseHistoryEntrySchema>

export const quotaPauseSchema = z
  .object({
    reason: z.string(),
    /** 哪個額度觸發：fiveHour／weekly（剩 ≤ 暫停線或已達上限） */
    windows: z.array(z.enum(['fiveHour', 'weekly'])),
    /** 已達上限（status=rejected）的額度 id（fiveHour、weekly 或 SDK 的 rateLimitType）；沒有就是空的 */
    hardLimit: z.array(z.string().max(60)).optional(),
    /** 開始暫停的時間（原因改了也不變） */
    at: z.iso.datetime(),
    /** 暫停原因最後一次改的時間（沒改過就沒有） */
    updatedAt: z.iso.datetime().optional(),
    snapshot: quotaSnapshotSchema,
    /** 暫停時被中斷的工作 */
    interruptedRunIds: z.array(z.string()),
    /** 之前的暫停原因（舊的在前）；暫停中又收到已達上限時，原本的原因留在這裡 */
    history: z.array(quotaPauseHistoryEntrySchema).optional(),
  })
  .strict()
export type QuotaPause = z.infer<typeof quotaPauseSchema>

/** 已達上限的額度各自何時重置（ISO；不知道是 null），依 pause.hardLimit 的順序 */
export function quotaPauseResets(
  pause: Pick<QuotaPause, 'hardLimit' | 'snapshot'>,
): Array<{ id: string; resetsAt: string | null }> {
  return (pause.hardLimit ?? []).map((id) => {
    const snap = pause.snapshot
    const w =
      id === 'fiveHour' || id === 'weekly' ? snap[id] : (snap.others ?? []).find((o) => o.id === id)
    return { id, resetsAt: w?.resetsAt ?? null }
  })
}

/** 額度時間的顯示時區（台灣時間） */
export const QUOTA_TIME_ZONE = 'Asia/Taipei'

const zoneFormats = new Map<string, Intl.DateTimeFormat>()

function zoneFormat(timeZone: string): Intl.DateTimeFormat | null {
  let f = zoneFormats.get(timeZone)
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone,
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
    } catch {
      return null
    }
    zoneFormats.set(timeZone, f)
  }
  return f
}

/** ISO → 指定時區的「M/D HH:mm」；不合法或沒有回 null（時區名稱不對時用台灣時間） */
export function formatTimeInZone(iso: string | null | undefined, timeZone: string): string | null {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  const f = zoneFormat(timeZone) ?? zoneFormat(QUOTA_TIME_ZONE)
  if (!f) return null
  const parts = Object.fromEntries(f.formatToParts(d).map((p) => [p.type, p.value]))
  return `${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`
}

/** ISO → 台灣時間「M/D HH:mm」；不合法或沒有回 null */
export function formatTaipeiTime(iso: string | null | undefined): string | null {
  return formatTimeInZone(iso, QUOTA_TIME_ZONE)
}

/** 時區的顯示名稱：Asia/Taipei 寫「台灣時間」，其他直接寫時區名稱（例如「Asia/Tokyo 時間」） */
export function timeZoneLabel(timeZone: string): string {
  return timeZone === QUOTA_TIME_ZONE ? '台灣時間' : `${timeZone} 時間`
}

/**
 * 「每週額度 11/19 18:00（台灣時間）」這種重置時間說明；都不知道回 null。
 * timeZone 不給 = 台灣時間（夜間自動模式的暫停原因用 PAO_NIGHT_TZ）
 */
export function quotaResetsText(
  pause: Pick<QuotaPause, 'hardLimit' | 'snapshot'>,
  timeZone: string = QUOTA_TIME_ZONE,
): string | null {
  const parts = quotaPauseResets(pause).map((r) => {
    const t = formatTimeInZone(r.resetsAt, timeZone)
    return `${quotaWindowLabel(r.id)} ${t ? `${t}（${timeZoneLabel(timeZone)}）` : '不知道'}`
  })
  if (
    parts.length === 0 ||
    quotaPauseResets(pause).every((r) => !formatTimeInZone(r.resetsAt, timeZone))
  )
    return null
  return parts.join('、')
}

/** SDK rateLimitType → 平台的額度 id（five_hour → fiveHour、seven_day → weekly，其他照舊） */
export function quotaWindowIdOf(rateLimitType: string | null | undefined): string {
  if (rateLimitType === 'five_hour') return 'fiveHour'
  if (rateLimitType === 'seven_day') return 'weekly'
  if (!rateLimitType) return 'unspecified'
  return rateLimitType
}

const QUOTA_WINDOW_LABELS: Record<string, string> = {
  fiveHour: '5 小時額度',
  weekly: '每週額度',
  seven_day_opus: '每週 Opus 額度',
  seven_day_sonnet: '每週 Sonnet 額度',
  seven_day_overage_included: '每週額度（含額外用量）',
  overage: '額外用量',
  unspecified: '未標明的額度',
}

/** 額度 id 的中文名稱（不認得的照原樣） */
export function quotaWindowLabel(id: string): string {
  return QUOTA_WINDOW_LABELS[id] ?? `額度 ${id}`
}

export interface QuotaStatus {
  /** 平台用哪個額度來源（fake／claude-events） */
  provider?: string
  snapshot: QuotaSnapshot | null
  /** 剩下幾 % 以下就暫停（例如 20） */
  pauseAtPercent: number
  /** 不是 null 表示目前因額度暫停中（要使用者按恢復） */
  paused: QuotaPause | null
  /**
   * true = 現在用夜間規則（docs/12）：5 小時額度不設暫停線，用完（rejected 或剩 0%）才停；
   * 每週額度照樣 pauseAtPercent。沒有這個欄位 = 白天規則
   */
  nightRules?: boolean
}

/* ───────── 平台事件（SSE 送給畫面） ───────── */

/**
 * company.updated 的 change：created = 開新公司、paused／resumed = 暫停／恢復、priority = 改優先、
 * config-upgraded／config-rolled-back = 部門分工升級／還原（#89，辦公室畫面收到要重抓座位）
 */
export const COMPANY_CHANGES = [
  'created',
  'paused',
  'resumed',
  'priority',
  'config-upgraded',
  'config-rolled-back',
  // #103：換了容器的環境（重建容器）
  'environment',
] as const
export type CompanyChange = (typeof COMPANY_CHANGES)[number]

export const platformEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('agent.status'), agent: agentStatusSchema }).strict(),
  z.object({ type: z.literal('run.updated'), run: agentRunSchema }).strict(),
  z
    .object({
      type: z.literal('run.event'),
      runId: z.string(),
      companyId: idSchema,
      departmentId: idSchema,
      agentId: idSchema,
      event: agentEventSchema,
    })
    .strict(),
  z.object({ type: z.literal('quota.updated'), snapshot: quotaSnapshotSchema }).strict(),
  /** 額度剩 20% 以下，全部暫停（之後 Telegram 通知也聽這個） */
  z.object({ type: z.literal('quota.paused'), pause: quotaPauseSchema }).strict(),
  z.object({ type: z.literal('quota.resumed'), at: z.iso.datetime() }).strict(),
  z
    .object({
      type: z.literal('slots.updated'),
      used: z.number().int().min(0),
      max: z.number().int().min(1),
      queued: z.number().int().min(0),
    })
    .strict(),
  /**
   * 公司改變（開公司、暫停、恢復、改優先）：帶完整的公司資料，畫面直接換掉那一筆。
   * 不管是哪個分頁、API 或其他入口改的都會發（CompanyService 統一發）
   */
  z
    .object({
      type: z.literal('company.updated'),
      change: z.enum(COMPANY_CHANGES),
      company: companyRecordSchema,
    })
    .strict(),
  /** 公司被結束（封存）：畫面拿掉這一層；company 是封存後的資料（status = archived） */
  z.object({ type: z.literal('company.archived'), company: companyRecordSchema }).strict(),
  /**
   * 夜間自動模式（docs/12）：換時段（白天↔夜間）、排好／取消自動恢復、晨報產生時發；
   * 畫面收到就重讀 GET /api/night-mode（仍保留 30 秒輪詢當備援）
   */
  z
    .object({
      type: z.literal('night_mode.updated'),
      mode: z.enum(['day', 'night']),
      scheduledResumeAt: z.iso.datetime().nullable(),
      at: z.iso.datetime(),
    })
    .strict(),
  /** 重大失敗（容器掛了、一直失敗、runner 一直當掉、存不了檔）：網頁顯示橫幅 */
  z.object({ type: z.literal('alert.critical'), alert: criticalAlertSchema }).strict(),
  // 流程引擎（#64）：案件、交接單、問題、確認關卡、每日提醒
  ...flowPlatformEventSchemas,
])
export type PlatformEvent = z.infer<typeof platformEventSchema>
export type PlatformEventType = PlatformEvent['type']

/* ───────── API ───────── */

/** 相對公司工作區的子目錄（例如 `.worktrees/wi-1`） */
export const workdirSchema = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/, { error: '工作目錄要是工作區裡的相對路徑' })
  .refine((p) => !p.split('/').some((seg) => seg === '..' || seg === '.'), {
    error: '工作目錄不能有 . 或 ..',
  })

export const startRunRequestSchema = z
  .object({
    prompt: z.string().trim().min(1, { error: '工作內容不能是空的' }).max(100_000),
    /** 不填就用伺服器設定的預設模式（目前預設 fake） */
    mode: z.enum(AGENT_MODES).optional(),
    /** 工作目錄（相對公司工作區）；不填 = 工作區本身。不能有 `..`、不能是絕對路徑 */
    workdir: workdirSchema.optional(),
    /**
     * 這次工作要交的交付格式（#94 整體驗收：不管誰做都交 acceptance-report）；不填 = 這個 agent 平常的格式。
     * 只影響 claude 模式的工作說明與交付檢查
     */
    formatId: idSchema.optional(),
    /** 這次工作只能寫這些路徑（#94 整體驗收在主線工作樹只能寫 verification/）；不填 = 工具權限原本的範圍 */
    restrictWritePaths: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
    fake: z
      .object({
        outcome: z.enum(FAKE_OUTCOMES).optional(),
        steps: z.number().int().min(1).max(50).optional(),
        stepMs: z.number().int().min(0).max(600_000).optional(),
        question: z.string().trim().min(1).max(4000).optional(),
        jitter: z.boolean().optional(),
        result: fakeResultSpecSchema.optional(),
        /** #95：假 agent 真的在工作目錄做的事（只能寫公司工作區裡面，runner 會擋） */
        actions: z.array(fakeActionSchema).max(50).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
export type StartRunRequest = z.infer<typeof startRunRequestSchema>

export const setFakeQuotaRequestSchema = z
  .object({
    fiveHourRemainingPercent: z.number().min(0).max(100).optional(),
    weeklyRemainingPercent: z.number().min(0).max(100).optional(),
    /** 假額度的重置時間（ISO；null = 不知道）。過了這個時間假額度回到 100%（夜間自動恢復的測試用） */
    fiveHourResetsAt: z.iso.datetime().nullable().optional(),
    weeklyResetsAt: z.iso.datetime().nullable().optional(),
  })
  .strict()
export type SetFakeQuotaRequest = z.infer<typeof setFakeQuotaRequestSchema>

/**
 * 開發用：假裝收到一個 claude 模式的 rate_limit 事件（欄位與 runner 的 rate_limit 事件相同），
 * 只有額度來源是 claude-events 時能用。用來在不呼叫 Claude 的情況下驗證暫停
 */
export const injectRateLimitRequestSchema = z
  .object({
    status: z.enum(QUOTA_LIMIT_STATUSES),
    /** SDK 的 rateLimitType（five_hour、seven_day…）；不給 = SDK 沒說 */
    window: z.string().max(50).nullable().optional(),
    /** 0～1 的使用比例 */
    utilization: z.number().min(0).max(1).nullable().optional(),
    /** 重置時間（Unix 秒） */
    resetsAt: z.number().nullable().optional(),
  })
  .strict()
export type InjectRateLimitRequest = z.infer<typeof injectRateLimitRequestSchema>

export interface SlotsInfo {
  used: number
  max: number
  queued: number
}

export interface AgentListResponse {
  agents: AgentStatus[]
  slots: SlotsInfo
  quota: QuotaStatus
  /** 伺服器預設的執行模式 */
  defaultMode: (typeof AGENT_MODES)[number]
  /** Claude 登入方式（none 表示沒有登入，只能用 fake） */
  auth: string
}

export interface RunResponse {
  run: AgentRun
}

export interface RunListResponse {
  runs: AgentRun[]
}

export interface QuotaResponse {
  quota: QuotaStatus
}
