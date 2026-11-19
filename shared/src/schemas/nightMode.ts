import { z } from 'zod'

/**
 * 夜間自動模式（docs/12_夜間自動模式說明.md）：
 * 每天 23:00～09:00（台灣時間，可設定）不需要使用者決定的工作照常跑；
 * 5 小時額度晚上不設 20% 暫停線（跑到上限才停），每週額度照樣 20%；
 * 5 小時額度用完時在重置時間＋60 秒自動恢復（在夜間結束前才會）；
 * 要問使用者的通知先排著，09:00 送一份晨報。
 */

const iso = z.iso.datetime()

/** 晚上排著、沒有馬上送 Telegram 的通知 */
export const NIGHT_QUEUED_KINDS = [
  'question',
  'gate',
  'reminder',
  'quota-paused',
  'quota-resumed',
] as const
export type NightQueuedKind = (typeof NIGHT_QUEUED_KINDS)[number]

export const nightQueuedNotificationSchema = z
  .object({
    at: iso,
    kind: z.enum(NIGHT_QUEUED_KINDS),
    companyId: z.string().nullable(),
    caseId: z.string().nullable(),
    itemId: z.string().nullable(),
    text: z.string().max(4000),
  })
  .strict()
export type NightQueuedNotification = z.infer<typeof nightQueuedNotificationSchema>

/** 排好的自動恢復 */
export const nightScheduledResumeSchema = z
  .object({
    /** 什麼時候恢復 */
    at: iso,
    /** 對應哪一次暫停（暫停的 at） */
    pauseAt: iso,
    /** resetsAt = 照 5 小時額度的重置時間＋60 秒；unknown = 不知道重置時間，過一陣子試著恢復 */
    basis: z.enum(['resetsAt', 'unknown', 'retry', 'night-start']),
    /** 5 小時額度的重置時間（不知道是 null） */
    resetsAt: iso.nullable(),
    createdAt: iso,
  })
  .strict()
export type NightScheduledResume = z.infer<typeof nightScheduledResumeSchema>

/** 這次暫停為什麼不自動恢復 */
export const nightNoAutoResumeSchema = z
  .object({
    pauseAt: iso,
    reason: z.string().max(500),
    at: iso,
  })
  .strict()
export type NightNoAutoResume = z.infer<typeof nightNoAutoResumeSchema>

export const nightEventSchema = z
  .object({
    at: iso,
    kind: z.enum([
      'night-start',
      'paused',
      'auto-resume-scheduled',
      'no-auto-resume',
      'auto-resumed',
      'auto-resume-failed',
      'resumed-by-user',
      'auto-resume-cancelled',
      'night-end',
    ]),
    text: z.string().max(1000),
  })
  .strict()
export type NightEvent = z.infer<typeof nightEventSchema>

export const nightUsageSchema = z
  .object({
    inputTokens: z.number().min(0),
    outputTokens: z.number().min(0),
    costUsd: z.number().min(0),
  })
  .strict()
export type NightUsage = z.infer<typeof nightUsageSchema>

export const morningReportCaseSchema = z
  .object({
    caseId: z.string(),
    title: z.string(),
    status: z.string(),
    /** 晚上結案 */
    closed: z.boolean(),
    /** 晚上做完的工作項目 */
    workItemsDone: z.array(z.string()),
    /** 晚上的交接單數 */
    handoffs: z.number().int().min(0),
    /** 晚上最後幾筆進度（舊的在前） */
    recent: z.array(z.string()),
  })
  .strict()

export const morningReportCompanySchema = z
  .object({
    companyId: z.string(),
    companyName: z.string(),
    runs: z.number().int().min(0),
    succeeded: z.number().int().min(0),
    failed: z.number().int().min(0),
    usage: nightUsageSchema,
    cases: z.array(morningReportCaseSchema),
  })
  .strict()

export const morningReportWaitingSchema = z
  .object({
    kind: z.enum(['question', 'gate']),
    id: z.string(),
    companyId: z.string(),
    companyName: z.string(),
    caseId: z.string(),
    caseTitle: z.string(),
    text: z.string(),
    url: z.string(),
  })
  .strict()

export const morningReportSchema = z
  .object({
    id: z.string(),
    night: z.object({ start: iso, end: iso }).strict(),
    createdAt: iso,
    runs: z
      .object({
        total: z.number().int().min(0),
        succeeded: z.number().int().min(0),
        failed: z.number().int().min(0),
        cancelled: z.number().int().min(0),
        waitingUser: z.number().int().min(0),
        stillRunning: z.number().int().min(0),
      })
      .strict(),
    usage: nightUsageSchema,
    companies: z.array(morningReportCompanySchema),
    events: z.array(nightEventSchema),
    waiting: z.array(morningReportWaitingSchema),
    queued: z.array(nightQueuedNotificationSchema),
    errors: z.array(
      z
        .object({
          at: iso.nullable(),
          companyId: z.string(),
          runId: z.string(),
          message: z.string(),
        })
        .strict(),
    ),
    /** 晨報全文（Telegram 與網頁都用這份） */
    text: z.string(),
    telegram: z
      .object({
        /** sent = 已送；disabled = Telegram 沒開；failed = 送不出去 */
        status: z.enum(['sent', 'disabled', 'failed']),
        error: z.string().nullable(),
      })
      .strict(),
  })
  .strict()
export type MorningReport = z.infer<typeof morningReportSchema>

export type NightModeName = 'day' | 'night'

export interface NightModeStatus {
  enabled: boolean
  /** 現在用哪一套規則：day = 白天；night = 夜間自動 */
  mode: NightModeName
  timeZone: string
  start: string
  end: string
  now: string
  /** 下一次 23:00／09:00 是什麼時候（ISO） */
  nextStart: string | null
  nextEnd: string | null
  /** 現在這個夜間（夜間中才有） */
  currentNight: { start: string; end: string } | null
  scheduledResume: NightScheduledResume | null
  noAutoResume: NightNoAutoResume | null
  /** 晚上排著、09:00 一起送的通知數 */
  queuedCount: number
  /** 最近一份晨報的摘要（沒有是 null） */
  lastReport: { id: string; createdAt: string; nightStart: string; nightEnd: string } | null
  /** 開發用時鐘有沒有開（只有開發環境能開） */
  devClock: boolean
}

export interface NightModeStatusResponse {
  nightMode: NightModeStatus
}

export interface MorningReportListResponse {
  reports: MorningReport[]
}

/** 開發用：把平台時鐘設到某個時間（只有 PAO_DEV_CLOCK=true 才有這個 API） */
export const setDevClockRequestSchema = z
  .object({
    now: iso,
  })
  .strict()
export type SetDevClockRequest = z.infer<typeof setDevClockRequestSchema>
