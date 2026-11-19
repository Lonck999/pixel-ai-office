import type {
  AgentEvent,
  AgentListResponse,
  CaseSummary,
  CompanyRecord,
  CompanyResponse,
  FlowCase,
  OfficeLayoutResponse,
  QuestionListResponse,
} from '@pixel-ai-office/shared'
import { listCases, getCase } from './cases'
import { request } from './companies'

/** 辦公室畫面（#66）用的 API */

const enc = encodeURIComponent

export function getOffice(companyId: string): Promise<OfficeLayoutResponse> {
  return request<OfficeLayoutResponse>('GET', `/api/companies/${enc(companyId)}/office`)
}

/** 這家公司的資料（封存的也拿得到，辦公室畫面用來顯示「已暫停／已結束」） */
export async function getCompany(companyId: string): Promise<CompanyRecord> {
  return (await request<CompanyResponse>('GET', `/api/companies/${enc(companyId)}`)).company
}

export function listCompanyAgents(companyId: string): Promise<AgentListResponse> {
  return request<AgentListResponse>('GET', `/api/companies/${enc(companyId)}/agents`)
}

export async function listOpenQuestions(companyId: string): Promise<QuestionListResponse> {
  return request<QuestionListResponse>(
    'GET',
    `/api/questions?companyId=${enc(companyId)}&status=open`,
  )
}

export async function runEvents(runId: string): Promise<AgentEvent[]> {
  return (await request<{ events: AgentEvent[] }>('GET', `/api/runs/${enc(runId)}/events`)).events
}

/** 還沒結束的案件（含完整步驟，用來知道每個 run 屬於哪個案件、哪個工作項目） */
export async function listLiveCases(companyId: string, limit = 10): Promise<FlowCase[]> {
  const all: CaseSummary[] = await listCases(companyId)
  const live = all
    .filter((c) => c.status !== 'closed' && c.status !== 'cancelled')
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, limit)
  return Promise.all(live.map((c) => getCase(c.id)))
}
