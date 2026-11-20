import { z } from 'zod'
import { idSchema } from './common.ts'
import { CASE_STATUSES } from './flowCase.ts'

/**
 * 成品匯出（看板 #93，docs/14_成品匯出說明.md）：把公司工作區 main 現在的內容打包成
 * zip（`git archive`）與 git bundle（含歷史），存在主機 <資料目錄>/companies/<公司 id>/exports/<案件 id>/<匯出 id>/。
 */

/** 匯出 id = 建立時間（UTC，到毫秒），例如 20261120T093015123Z；當資料夾名稱用 */
export const EXPORT_ID_PATTERN = /^\d{8}T\d{9}Z$/

export const EXPORT_KINDS = ['zip', 'bundle'] as const
export type ExportKind = (typeof EXPORT_KINDS)[number]

/** manual = 使用者按「匯出成品」；auto-close = 案件結案時平台自動做的 */
export const EXPORT_TRIGGERS = ['manual', 'auto-close'] as const
export type ExportTrigger = (typeof EXPORT_TRIGGERS)[number]

/** 每次匯出最多留幾份（舊的自動刪掉） */
export const EXPORT_KEEP_LATEST = 5

/** 機密掃描的規則名稱 */
export const SECRET_RULES = [
  'claude-token',
  'telegram-bot-token',
  'private-key',
  'secret-assignment',
  'env-file',
  'credential-file',
] as const
export type SecretRule = (typeof SECRET_RULES)[number]

const sha = z.string().regex(/^[0-9a-f]{40,64}$/)

export const exportArtifactSchema = z
  .object({
    /** 匯出資料夾裡的檔名（source.zip／repo.bundle） */
    file: z.string().min(1).max(100),
    /** 下載時給瀏覽器的檔名 */
    downloadName: z.string().min(1).max(260),
    /** 位元組 */
    size: z.number().int().min(0),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict()
export type ExportArtifact = z.infer<typeof exportArtifactSchema>

/** 匯出資料夾裡的 manifest.json */
export const exportManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    /** 匯出 id（= 資料夾名稱） */
    id: z.string().regex(EXPORT_ID_PATTERN),
    companyId: idSchema,
    caseId: z.string().min(1).max(100),
    caseTitle: z.string().max(500),
    /** 匯出當下案件的狀態 */
    caseStatus: z.enum(CASE_STATUSES),
    branch: z.literal('main'),
    /** main 當時的 commit */
    commit: sha,
    createdAt: z.iso.datetime(),
    trigger: z.enum(EXPORT_TRIGGERS),
    /** true = 案件還沒結案（也不是停在等你點頭結案），匯出的不是最後成果 */
    partial: z.boolean(),
    /** 還沒合併進 main 的工作分支（work/<工作項目 id>） */
    unmergedBranches: z.array(z.string().max(300)),
    /** main 那個 commit 有幾個檔案（zip 裡的檔案數） */
    fileCount: z.number().int().min(0),
    /** main 的歷史有幾個 commit（bundle 裡的 commit 數） */
    commitCount: z.number().int().min(0),
    artifacts: z.object({ zip: exportArtifactSchema, bundle: exportArtifactSchema }).strict(),
    /** 匯出前做過的機密掃描（通過才會有這份 manifest） */
    secretScan: z
      .object({ clean: z.literal(true), rules: z.array(z.string()), scannedCommits: z.number() })
      .strict(),
  })
  .strict()
export type ExportManifest = z.infer<typeof exportManifestSchema>

/** 機密掃描找到的地方：只有路徑與規則名稱，絕不含比對到的內容 */
export interface SecretFinding {
  path: string
  rule: SecretRule
  /** tree = main 現在的內容（zip 會包進去）；history = 只在以前的 commit（bundle 會包進去） */
  where: 'tree' | 'history'
  /** history：哪個 commit（前 12 碼） */
  commit: string | null
}

/** 最近一次沒做成的匯出（例如自動匯出被機密掃描擋下） */
export const exportFailureSchema = z
  .object({
    at: z.iso.datetime(),
    trigger: z.enum(EXPORT_TRIGGERS),
    code: z.string().max(100),
    message: z.string().max(2000),
    findings: z
      .array(
        z
          .object({
            path: z.string().max(1000),
            rule: z.enum(SECRET_RULES),
            where: z.enum(['tree', 'history']),
            commit: z.string().nullable(),
          })
          .strict(),
      )
      .max(500),
  })
  .strict()
export type ExportFailure = z.infer<typeof exportFailureSchema>

/** POST /api/cases/:caseId/export */
export interface ExportResponse {
  export: ExportManifest
}

/** GET /api/cases/:caseId/exports（新的在前） */
export interface ExportListResponse {
  caseId: string
  companyId: string
  caseStatus: (typeof CASE_STATUSES)[number]
  /** 現在匯出的話是不是「還沒完成的版本」 */
  partialNow: boolean
  keepLatest: number
  exports: ExportManifest[]
  /** 最近一次失敗（之後有成功的匯出就清掉） */
  lastFailure: ExportFailure | null
}

/** 409 EXPORT_BLOCKED_SECRETS 的 details */
export interface ExportBlockedDetails {
  findings: SecretFinding[]
  /** 找到的比 findings 多（只列前幾筆） */
  truncated: boolean
}
