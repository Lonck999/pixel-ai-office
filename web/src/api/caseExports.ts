import type {
  ExportKind,
  ExportListResponse,
  ExportManifest,
  ExportResponse,
} from '@pixel-ai-office/shared'
import { request } from './companies'

/** 成品匯出 API（看板 #93）。路徑與格式見 docs/14_成品匯出說明.md */

const enc = encodeURIComponent

export function listExports(caseId: string): Promise<ExportListResponse> {
  return request<ExportListResponse>('GET', `/api/cases/${enc(caseId)}/exports`)
}

/** 現在匯出一份；被機密掃描擋下時丟 ApiError（status 409、code EXPORT_BLOCKED_SECRETS、details.findings） */
export async function createExport(caseId: string): Promise<ExportManifest> {
  return (await request<ExportResponse>('POST', `/api/cases/${enc(caseId)}/export`)).export
}

/** 下載連結（瀏覽器直接開，後端回 Content-Disposition: attachment） */
export function exportDownloadUrl(caseId: string, exportId: string, kind: ExportKind): string {
  return `/api/cases/${enc(caseId)}/exports/${enc(exportId)}/download?kind=${kind}`
}
