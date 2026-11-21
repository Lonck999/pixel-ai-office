import type {
  DetectEnvironmentResponse,
  GithubStatusResponse,
  PrPreviewResponse,
  PushPrResponse,
} from '@pixel-ai-office/shared'
import { request } from './companies'

/** 接手現有專案的 API（看板 #100）。路徑與規則見 docs/18_接手現有專案說明.md */

const enc = encodeURIComponent

/** 功能有沒有開（主機的 PAO_GITHUB_ALLOWED_OWNERS 是空的 = 沒開） */
export function getGithubStatus(): Promise<GithubStatusResponse> {
  return request<GithubStatusResponse>('GET', '/api/github/status')
}

/** 按下去會推哪些 commit、哪些檔案（不會動到 GitHub） */
export function getPrPreview(caseId: string): Promise<PrPreviewResponse> {
  return request<PrPreviewResponse>('GET', `/api/cases/${enc(caseId)}/pr/preview`)
}

/**
 * 開新分支推回 GitHub 並開 PR。案件還沒結案時要帶 partial=true 才會推。
 * 被機密掃描擋下時丟 ApiError（status 409、code PR_BLOCKED_SECRETS、details.findings）
 */
export function pushPr(
  caseId: string,
  partial: boolean,
  /** #103：連平台自己的文件一起推（預設不推） */
  includePlatformDocs = false,
): Promise<PushPrResponse> {
  return request<PushPrResponse>('POST', `/api/cases/${enc(caseId)}/pr`, {
    ...(partial ? { partial: true } : {}),
    ...(includePlatformDocs ? { includePlatformDocs: true } : {}),
  })
}

/** #103：匯入前先看這個倉庫需要哪些選用環境（主機上暫時 clone，看完就刪，不建立任何東西） */
export function detectEnvironment(
  repo: string,
  branch?: string,
): Promise<DetectEnvironmentResponse> {
  return request<DetectEnvironmentResponse>('POST', '/api/github/detect-environment', {
    repo,
    ...(branch ? { branch } : {}),
  })
}
