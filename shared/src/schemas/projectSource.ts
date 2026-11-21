import { z } from 'zod'
import type { SecretFinding } from './caseExport.ts'

/**
 * 接手現有專案（看板 #100，docs/18_接手現有專案說明.md）：
 * 開公司時從 GitHub 匯入一個倉庫當工作區的 main；案件做完後由平台（主機）開一個新分支推回去、開 PR。
 * 憑證只在主機上：公司工作區裡的倉庫沒有 remote、沒有任何憑證。
 */

/** GitHub 的 owner/name（owner 最長 39 字；name 只能有英數、點、底線、連字號） */
export const REPO_SLUG_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/
/** 分支名稱：平台只接受這些字（git 允許的更多，但斜線以外的特殊字一律不收） */
export const BRANCH_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/

/** 分支名稱能不能用（格式之外再擋 git 不允許的寫法） */
export function isSafeBranchName(name: string): boolean {
  return (
    BRANCH_NAME_PATTERN.test(name) &&
    !name.includes('..') &&
    !name.includes('//') &&
    !name.endsWith('/') &&
    !name.endsWith('.') &&
    !name.endsWith('.lock') &&
    !name.includes('@{')
  )
}

/**
 * 把使用者填的來源整理成 owner/name。接受 `owner/name` 與 `https://github.com/owner/name(.git)`。
 * 格式不對回錯誤原因（中文；**不含使用者填的字串**，網址裡可能夾帶憑證）。
 */
export function parseRepoInput(
  input: string,
): { ok: true; owner: string; name: string; slug: string } | { ok: false; error: string } {
  let s = input.trim()
  if (s === '') return { ok: false, error: '來源倉庫不能是空的' }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    let url: URL
    try {
      url = new URL(s)
    } catch {
      return { ok: false, error: '來源倉庫的網址格式不對' }
    }
    if (url.username !== '' || url.password !== '') {
      return {
        ok: false,
        error: '來源倉庫的網址不能帶帳號、密碼或 token（平台用主機已經登入的 git／gh）',
      }
    }
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') {
      return { ok: false, error: '來源倉庫只接受 https://github.com/<owner>/<name> 或 owner/name' }
    }
    s = url.pathname.replace(/^\/+/, '').replace(/\/+$/, '')
  }
  if (s.includes('@') || s.includes(':')) {
    return { ok: false, error: '來源倉庫只接受 https://github.com/<owner>/<name> 或 owner/name' }
  }
  s = s.replace(/\.git$/i, '')
  if (!REPO_SLUG_PATTERN.test(s) || s.includes('..')) {
    return { ok: false, error: '來源倉庫要寫成 owner/name（例如 my-org/my-project）' }
  }
  const [owner, name] = s.split('/') as [string, string]
  return { ok: true, owner, name, slug: `${owner}/${name}` }
}

/** 開公司時填的來源 */
export const companySourceRequestSchema = z
  .object({
    /** `owner/name` 或 https://github.com/owner/name */
    repo: z.string().trim().min(1, { error: '來源倉庫不能是空的' }).max(300),
    /** 要接手的分支；不填 = 倉庫的預設分支 */
    branch: z
      .string()
      .trim()
      .max(200)
      .refine((v) => v === '' || isSafeBranchName(v), { error: '分支名稱格式不對' })
      .optional(),
  })
  .strict()
export type CompanySourceRequest = z.infer<typeof companySourceRequestSchema>

const sha = z.string().regex(/^[0-9a-f]{40,64}$/, { error: 'commit 要是完整的 sha' })

/** 公司是從哪裡匯入的（記在公司狀態檔；之後推回去用） */
export const companySourceSchema = z
  .object({
    provider: z.literal('github'),
    /** owner/name（不含網址、不含任何憑證） */
    repo: z.string().regex(REPO_SLUG_PATTERN),
    /** 匯入的分支＝之後 PR 的目標分支 */
    baseBranch: z.string().min(1).max(200),
    /** 匯入當下那個分支的 commit＝工作區 main 的起點 */
    baseCommit: sha,
    /** 倉庫的預設分支 */
    defaultBranch: z.string().min(1).max(200),
    importedAt: z.iso.datetime(),
    /** 匯入當下的檔案數與 commit 數 */
    fileCount: z.number().int().min(0),
    commitCount: z.number().int().min(0),
  })
  .strict()
export type CompanySource = z.infer<typeof companySourceSchema>

/** 公司時間軸：匯入、推回這類「跟外面的倉庫有關」的動作都記一筆 */
export const COMPANY_EVENT_TYPES = [
  'source.imported',
  'source.import-failed',
  'pr.pushed',
  'pr.blocked',
  'pr.failed',
  // #103：換環境、第一次用到某一組環境時建映像檔
  'env.changed',
  'env.image-built',
] as const
export const companyEventSchema = z
  .object({
    at: z.iso.datetime(),
    type: z.enum(COMPANY_EVENT_TYPES),
    text: z.string().max(4000),
    caseId: z.string().max(100).nullable().default(null),
  })
  .strict()
export type CompanyEvent = z.infer<typeof companyEventSchema>
/** 公司時間軸最多留幾筆（舊的丟掉） */
export const COMPANY_TIMELINE_MAX = 200

/** 案件推回 GitHub 的結果（記在案件上） */
export const casePullRequestSchema = z
  .object({
    /** PR 的網址（gh pr create 印出來的） */
    url: z.string().max(2000),
    repo: z.string().regex(REPO_SLUG_PATTERN),
    /** 推上去的分支：pao/<案件 id>-<標題> */
    branch: z.string().min(1).max(250),
    baseBranch: z.string().min(1).max(200),
    /** 推上去的 commit（當時工作區 main 的 commit） */
    commit: sha,
    /** true = 推的時候案件還沒結案（也不是等你點頭結案） */
    partial: z.boolean(),
    /** 第一次推的時間、最近一次推的時間 */
    createdAt: z.iso.datetime(),
    pushedAt: z.iso.datetime(),
    /** 推了幾次（同一個案件再推只會往前推進同一個分支） */
    pushes: z.number().int().min(1),
    /**
     * #103：推上去的分支現在的最後一個 commit。沒有拿掉平台文件時就是 commit 本身；
     * 拿掉了就是平台在主機上多做的那一個「不含平台文件」的 commit（舊資料沒有這個欄位）
     */
    branchTip: sha.optional(),
    /** #103：這次推的分支裡拿掉了幾個平台自己的文件（0 = 沒有拿掉，或使用者選了一起推） */
    excludedFiles: z.number().int().min(0).default(0),
    /** #103：使用者選了「連平台文件一起推」 */
    includePlatformDocs: z.boolean().default(false),
  })
  .strict()
export type CasePullRequest = z.infer<typeof casePullRequestSchema>

/** 推回去用的分支名稱：pao/<案件 id>-<標題裡的英數>（標題沒有英數就用 case） */
export function prBranchName(caseId: string, title: string): string {
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 30)
      .replace(/-+$/g, '') || 'case'
  return `pao/${caseId}-${slug}`
}

/* ───────── API ───────── */

/** GET /api/github/status：功能有沒有開（允許清單是空的 = 沒開） */
export interface GithubStatusResponse {
  enabled: boolean
  /** 允許的 owner（顯示用） */
  allowedOwners: string[]
  /** 沒開或不能用的原因 */
  reason: string | null
}

export interface PrPreviewCommit {
  commit: string
  subject: string
  author: string
  date: string
}
export interface PrPreviewFile {
  /** A 新增／M 修改／D 刪除／R 改名… */
  status: string
  path: string
}

/** GET /api/cases/:caseId/pr/preview：按下去會推什麼 */
export interface PrPreviewResponse {
  caseId: string
  companyId: string
  repo: string
  baseBranch: string
  baseCommit: string
  /** 會推上去的分支 */
  branch: string
  /** 工作區 main 現在的 commit */
  headCommit: string
  /** 案件還沒結案（也不是等你點頭結案）：要明確說「還沒完成也要推」才會推 */
  partial: boolean
  commits: PrPreviewCommit[]
  commitsTruncated: boolean
  files: PrPreviewFile[]
  filesTruncated: boolean
  /** 新的 commit 裡機密掃描找到的（只有路徑與規則）；有東西就不能推 */
  secretFindings: SecretFinding[]
  /**
   * #103：平台自己的文件（需求、架構、排程、交接、基準、驗證報告…）——預設**不會**推進來源倉庫。
   * 這裡列的就是會被留下來不推的檔案；使用者勾「連平台文件一起推」才會推
   */
  platformDocs: string[]
  platformDocsTruncated: boolean
  /** 之前推過的 PR（沒有就是 null） */
  pullRequest: CasePullRequest | null
  /** 現在能不能推；不能的原因 */
  canPush: boolean
  reason: string | null
}

export const pushPrRequestSchema = z
  .object({
    /** 案件還沒結案也要推（PR 會標成還沒完成的版本） */
    partial: z.boolean().optional(),
    /** #103：連平台自己的文件一起推（預設不推） */
    includePlatformDocs: z.boolean().optional(),
  })
  .strict()
export type PushPrRequest = z.infer<typeof pushPrRequestSchema>

export interface PushPrResponse {
  pullRequest: CasePullRequest
  /** true = 這次有新的 commit 推上去；false = 遠端已經是最新的 */
  pushed: boolean
  /** true = 這次新開了 PR；false = 沿用之前的 PR */
  created: boolean
}
