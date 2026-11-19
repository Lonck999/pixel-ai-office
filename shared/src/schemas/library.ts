import { z } from 'zod'
import { idSchema } from './common.ts'

/**
 * 大樓層級（不屬於任何一家公司）的資料與「紀錄」類資料（#69）：
 * - 共用技能庫：技能、版本、審查／驗證／使用者點頭紀錄
 * - 共用研究報告索引：資料蒐集部交出的報告，其他公司的資料蒐集 agent 只能讀
 * - 文件：文件部門每次交出的交接文件＋白話摘要（每個案件）
 * - 工作紀錄查詢、用量與費用（估算）、平台設定（紀錄保留天數、價格表）
 *
 * 說明文件：docs/09_技能庫文件紀錄說明.md
 */

const iso = z.iso.datetime()
const day = z.iso.date()

/* ───────── 共用技能庫 ───────── */

/**
 * 技能版本的狀態：
 * draft = 技能部門剛交出（草稿）；reviewing = 審查部門檢查中；verifying = 驗證部門實際用一次；
 * awaiting_approval = 外來技能審查與驗證都過了，等使用者點頭；
 * published = 已放進技能庫（掛進每家公司容器的 /opt/skills，唯讀）；
 * rejected = 審查／驗證不過、或使用者不同意；superseded = 被新版本取代
 */
export const SKILL_STATUSES = [
  'draft',
  'reviewing',
  'verifying',
  'awaiting_approval',
  'published',
  'rejected',
  'superseded',
] as const
export type SkillStatus = (typeof SKILL_STATUSES)[number]

export const SKILL_STATUS_NAMES: Record<SkillStatus, string> = {
  draft: '草稿',
  reviewing: '審查中',
  verifying: '驗證中',
  awaiting_approval: '等你點頭',
  published: '已放進技能庫',
  rejected: '沒通過',
  superseded: '已被新版取代',
}

export const SKILL_ORIGINS = ['internal', 'external'] as const
export type SkillOrigin = (typeof SKILL_ORIGINS)[number]

export const skillActorSchema = z
  .object({
    kind: z.enum(['department', 'user', 'platform']),
    companyId: idSchema.nullable(),
    departmentId: idSchema.nullable(),
    agentId: idSchema.nullable(),
  })
  .strict()
export type SkillActor = z.infer<typeof skillActorSchema>

/** 一次審查／驗證／使用者決定 */
export const skillApprovalSchema = z
  .object({
    stage: z.enum(['review', 'verification', 'user']),
    decision: z.enum(['pass', 'reject']),
    by: skillActorSchema,
    at: iso,
    comment: z.string().max(4000).default(''),
    caseId: z.string().max(100).nullable().default(null),
    handoffId: z.string().max(100).nullable().default(null),
    runId: z.string().max(100).nullable().default(null),
  })
  .strict()
export type SkillApproval = z.infer<typeof skillApprovalSchema>

export const skillVersionSchema = z
  .object({
    /** 版本號（技能部門交的 version；同一技能重複時平台自動加尾碼） */
    version: z.string().min(1).max(60),
    status: z.enum(SKILL_STATUSES),
    /** SKILL.md 全文（平台依交付的 details 產生） */
    contentMd: z.string().max(200_000),
    /** 技能部門交付的 details（skill 格式） */
    details: z.record(z.string(), z.unknown()),
    createdAt: iso,
    /** 誰做的：哪家公司、哪個部門、哪個案件、誰提出需求 */
    createdBy: z
      .object({
        companyId: idSchema,
        caseId: z.string().max(100).nullable(),
        departmentId: idSchema,
        agentId: idSchema.nullable(),
        runId: z.string().max(100).nullable(),
        handoffId: z.string().max(100).nullable(),
        requestedBy: idSchema.nullable(),
      })
      .strict(),
    approvals: z.array(skillApprovalSchema).default([]),
    rejectedReason: z.string().max(4000).nullable().default(null),
    publishedAt: iso.nullable().default(null),
    /** 外來技能等使用者點頭的確認關卡 id（案件裡的 gate） */
    gateId: z.string().max(100).nullable().default(null),
  })
  .strict()
export type SkillVersion = z.infer<typeof skillVersionSchema>

export const skillRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: idSchema,
    name: z.string().min(1).max(200),
    origin: z.enum(SKILL_ORIGINS),
    sourceUrl: z.string().max(2000).nullable(),
    license: z.string().max(200).nullable(),
    whenToUse: z.string().max(4000),
    /** 最新版本的狀態 */
    status: z.enum(SKILL_STATUSES),
    /** 現在放在技能庫裡（容器看得到）的版本；沒有就是 null */
    publishedVersion: z.string().max(60).nullable(),
    latestVersion: z.string().max(60),
    versions: z.array(skillVersionSchema).min(1),
    createdAt: iso,
    updatedAt: iso,
  })
  .strict()
export type SkillRecord = z.infer<typeof skillRecordSchema>

export interface SkillSummary {
  id: string
  name: string
  origin: SkillOrigin
  sourceUrl: string | null
  license: string | null
  whenToUse: string
  status: SkillStatus
  publishedVersion: string | null
  latestVersion: string
  versionCount: number
  createdBy: SkillVersion['createdBy']
  /** 容器裡的路徑（已放進技能庫才有） */
  containerPath: string | null
  updatedAt: string
}

export function summarizeSkill(s: SkillRecord, mountTarget = '/opt/skills'): SkillSummary {
  const first = s.versions[0]!
  return {
    id: s.id,
    name: s.name,
    origin: s.origin,
    sourceUrl: s.sourceUrl,
    license: s.license,
    whenToUse: s.whenToUse,
    status: s.status,
    publishedVersion: s.publishedVersion,
    latestVersion: s.latestVersion,
    versionCount: s.versions.length,
    createdBy: first.createdBy,
    containerPath: s.publishedVersion ? `${mountTarget}/${s.id}/SKILL.md` : null,
    updatedAt: s.updatedAt,
  }
}

export const skillDecisionRequestSchema = z
  .object({
    /** 不填 = 等你點頭的那一版 */
    version: z.string().min(1).max(60).optional(),
    comment: z.string().trim().max(4000).optional(),
  })
  .strict()

export interface SkillListResponse {
  skills: SkillSummary[]
  mount: { target: string; readonly: true; enabled: boolean }
}
export interface SkillResponse {
  skill: SkillRecord
  summary: SkillSummary
}

/* ───────── 共用研究報告索引 ───────── */

/** tech = 技術報告（30 天有效）；product = 產品比較（90 天有效） */
export const REPORT_KINDS = ['tech', 'product'] as const
export type ReportKind = (typeof REPORT_KINDS)[number]

export const researchIndexEntrySchema = z
  .object({
    /** 索引 id；交付裡引用寫 `research:<id>` */
    id: z.string().min(1).max(100),
    companyId: idSchema,
    companyName: z.string().max(200),
    caseId: z.string().max(100),
    caseTitle: z.string().max(200),
    handoffId: z.string().max(100).nullable(),
    runId: z.string().max(100).nullable(),
    departmentId: idSchema,
    agentId: idSchema.nullable(),
    kind: z.enum(REPORT_KINDS),
    /** 查詢單問了什麼 */
    title: z.string().max(4000),
    /** 報告日期（各項查詢日期中最新的一天） */
    reportDate: day,
    createdAt: iso,
    questions: z
      .array(
        z
          .object({
            question: z.string().max(4000),
            status: z.enum(['answered', 'not-found']),
            answer: z.string().max(4000),
          })
          .strict(),
      )
      .max(50),
    /** 交付的 details（research-report 格式，唯讀副本） */
    details: z.record(z.string(), z.unknown()),
    /** 誰引用過（哪家公司、哪個案件、什麼時候） */
    reusedBy: z
      .array(
        z
          .object({
            companyId: idSchema,
            caseId: z.string().max(100),
            handoffId: z.string().max(100).nullable(),
            at: iso,
            rechecked: z.boolean(),
          })
          .strict(),
      )
      .default([]),
  })
  .strict()
export type ResearchIndexEntry = z.infer<typeof researchIndexEntrySchema>

export interface ResearchReportView extends Omit<ResearchIndexEntry, 'details'> {
  /** 有效期限（天）：技術 30、產品 90 */
  maxAgeDays: number
  /** 到期日（reportDate + maxAgeDays） */
  expiresAt: string
  /** 今天（伺服器時間）是否已經過期：過期了引用前要重新查證 */
  expired: boolean
  /** 交付裡引用用的參照 */
  ref: string
  details?: Record<string, unknown>
}
export interface ResearchListResponse {
  reports: ResearchReportView[]
}

/* ───────── 文件部門的文件 ───────── */

export const documentRecordSchema = z
  .object({
    id: z.string().min(1).max(100),
    companyId: idSchema,
    caseId: z.string().max(100),
    caseTitle: z.string().max(200),
    /** 這個案件的第幾版（每次文件部門交出就加一） */
    version: z.number().int().min(1),
    handoffId: z.string().max(100),
    runId: z.string().max(100).nullable(),
    departmentId: idSchema,
    agentId: idSchema.nullable(),
    createdAt: iso,
    /** 交接文件（給 agent，格式固定）：現在做到哪、下一步、注意事項、決定紀錄 */
    agentDoc: z
      .object({
        path: z.string().max(500),
        status: z.string().max(4000),
        next: z.array(z.string().max(4000)),
        cautions: z.array(z.string().max(4000)),
        decisions: z.array(
          z
            .object({
              date: z.string().max(20),
              who: z.string().max(200),
              what: z.string().max(4000),
              why: z.string().max(4000),
            })
            .strict(),
        ),
      })
      .strict(),
    /** 白話摘要（給使用者） */
    userSummary: z.string().max(4000),
    updatedFiles: z.array(z.string().max(500)),
    /** 這次文件更新根據的交付（副本交接單 id） */
    sourceHandoffIds: z.array(z.string().max(100)),
    /** Markdown 原文（交接文件、白話摘要） */
    handoverMd: z.string().max(200_000),
    summaryMd: z.string().max(20_000),
    /** 寫進公司工作區的檔案（相對工作區） */
    workspaceFiles: z.array(z.string().max(500)),
  })
  .strict()
export type DocumentRecord = z.infer<typeof documentRecordSchema>

export interface DocumentView extends DocumentRecord {
  /** 伺服器轉好的安全 HTML（原始 HTML 一律跳脫、只允許 http(s)／相對連結） */
  handoverHtml: string
  summaryHtml: string
}
export interface CaseDocumentsSummary {
  caseId: string
  caseTitle: string
  versions: number
  latestAt: string
  latestSummary: string
}
export interface CompanyDocumentsResponse {
  companyId: string
  cases: CaseDocumentsSummary[]
}
export interface CaseDocumentsResponse {
  companyId: string
  caseId: string
  documents: DocumentView[]
}

/* ───────── 工作紀錄 ───────── */

export const RECORD_TYPES = ['run', 'timeline', 'handoff'] as const
export type RecordType = (typeof RECORD_TYPES)[number]

export interface WorkRecord {
  type: RecordType
  at: string
  companyId: string
  caseId: string | null
  departmentId: string | null
  /** 交接單的收件部門（其他種類是 null） */
  toDepartmentId: string | null
  agentId: string | null
  runId: string | null
  /** 一行標題（例如工作狀態、時間軸訊息、交接單種類） */
  title: string
  /** 補充（例如工作摘要、交接單做了什麼） */
  detail: string
  /** run：工作狀態；handoff：交接單種類；timeline：事件種類 */
  status: string | null
}
export interface RecordsResponse {
  total: number
  offset: number
  limit: number
  records: WorkRecord[]
  retention: { days: number | null }
}

/* ───────── 用量與費用 ───────── */

/** 每百萬 token 的價格（美元）。只用來「估算」 */
export const modelPriceSchema = z
  .object({
    input: z.number().min(0).max(10_000),
    output: z.number().min(0).max(10_000),
    cacheRead: z.number().min(0).max(10_000),
    cacheWrite: z.number().min(0).max(10_000),
  })
  .strict()
export type ModelPrice = z.infer<typeof modelPriceSchema>

/**
 * subscription = 用 Claude 訂閱（額度制，不按用量付錢）：只顯示用量，不顯示金額；
 * api = 用 API key 按用量付費：顯示估算金額
 */
export const BILLING_MODES = ['subscription', 'api'] as const
export type BillingMode = (typeof BILLING_MODES)[number]

export const platformSettingsSchema = z
  .object({
    schemaVersion: z.literal(1),
    /** 工作紀錄（runs/*.ndjson、*.log）保留幾天；null = 全部保留（預設） */
    logRetentionDays: z.number().int().min(1).max(3650).nullable().default(null),
    billingMode: z.enum(BILLING_MODES).default('subscription'),
    pricing: z
      .object({
        currency: z.literal('USD').default('USD'),
        /** 工作沒有回報模型（例如 fake 模式）時用哪一個價格 */
        defaultModel: z.string().min(1).max(100),
        /** key = 模型名稱前綴（例如 claude-sonnet 對到 claude-sonnet-4-5-…） */
        models: z.record(z.string().min(1).max(100), modelPriceSchema),
        /** 價格表的來源與日期（給人看） */
        note: z.string().max(2000).default(''),
      })
      .strict(),
  })
  .strict()
export type PlatformSettings = z.infer<typeof platformSettingsSchema>

export const platformSettingsUpdateSchema = z
  .object({
    logRetentionDays: z.number().int().min(1).max(3650).nullable().optional(),
    billingMode: z.enum(BILLING_MODES).optional(),
    pricing: platformSettingsSchema.shape.pricing.optional(),
  })
  .strict()

export const USAGE_GROUPS = ['run', 'agent', 'department', 'case', 'company', 'day'] as const
export type UsageGroup = (typeof USAGE_GROUPS)[number]

export interface UsageTotals {
  runs: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  durationMs: number
  /** runner 自己回報的費用（SDK 的 total_cost_usd；fake 是 0） */
  reportedCostUsd: number
  /** 依價格表估算的費用；訂閱模式是 null（不顯示金額） */
  estimatedCostUsd: number | null
}
export interface UsageRow extends UsageTotals {
  key: string
  label: string
  companyId: string | null
}
export interface UsageResponse {
  groupBy: UsageGroup
  billingMode: BillingMode
  /** 金額一律是估算 */
  estimated: true
  currency: 'USD'
  pricingNote: string
  rows: UsageRow[]
  totals: UsageTotals
}
