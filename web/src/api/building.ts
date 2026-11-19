import type {
  CaseListResponse,
  CaseSummary,
  CompanyRecord,
  CompanyResponse,
} from '@pixel-ai-office/shared'
import { request } from './companies'

/** 大樓總覽（#67）用的 API */

const enc = encodeURIComponent

/** 所有公司的案件摘要（GET /api/cases，不帶 companyId） */
export async function listAllCases(): Promise<CaseSummary[]> {
  return (await request<CaseListResponse>('GET', '/api/cases')).cases
}

/** 設定／取消優先公司 */
export async function setPriority(companyId: string, priority: boolean): Promise<CompanyRecord> {
  return (
    await request<CompanyResponse>('PUT', `/api/companies/${enc(companyId)}/priority`, {
      priority,
    })
  ).company
}
