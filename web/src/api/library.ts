import type {
  CaseDocumentsResponse,
  CaseResponse,
  CompanyDocumentsResponse,
  PlatformSettings,
  RecordsResponse,
  ResearchListResponse,
  SkillListResponse,
  SkillResponse,
  SkillVersion,
  UsageResponse,
  AgentEvent,
  AgentRun,
} from '@pixel-ai-office/shared'
import { request } from './companies'

/** 技能庫、研究報告、文件、工作紀錄、用量（#69）。路徑見 docs/09_技能庫文件紀錄說明.md */

const enc = encodeURIComponent

function qs(params: Record<string, string | number | undefined | null>): string {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v))
  }
  const s = p.toString()
  return s ? `?${s}` : ''
}

export function listSkills(): Promise<SkillListResponse> {
  return request<SkillListResponse>('GET', '/api/skills')
}

export function getSkill(id: string): Promise<SkillResponse> {
  return request<SkillResponse>('GET', `/api/skills/${enc(id)}`)
}

export function getSkillVersion(
  id: string,
  version: string,
): Promise<{ version: SkillVersion; html: string }> {
  return request('GET', `/api/skills/${enc(id)}/versions/${enc(version)}`)
}

export async function approveSkill(id: string, comment = ''): Promise<CaseResponse> {
  return request<CaseResponse>(
    'POST',
    `/api/skills/${enc(id)}/approve`,
    comment.trim() ? { comment: comment.trim() } : {},
  )
}

export async function rejectSkill(id: string, comment = ''): Promise<CaseResponse> {
  return request<CaseResponse>(
    'POST',
    `/api/skills/${enc(id)}/reject`,
    comment.trim() ? { comment: comment.trim() } : {},
  )
}

export function listResearch(excludeCompanyId?: string): Promise<ResearchListResponse> {
  return request<ResearchListResponse>('GET', `/api/research/reports${qs({ excludeCompanyId })}`)
}

export function listCompanyDocs(companyId: string): Promise<CompanyDocumentsResponse> {
  return request<CompanyDocumentsResponse>('GET', `/api/companies/${enc(companyId)}/docs`)
}

export function getCaseDocs(companyId: string, caseId: string): Promise<CaseDocumentsResponse> {
  return request<CaseDocumentsResponse>(
    'GET',
    `/api/companies/${enc(companyId)}/docs/${enc(caseId)}`,
  )
}

export interface RecordFilters {
  companyId?: string
  caseId?: string
  departmentId?: string
  agentId?: string
  type?: string
  q?: string
  from?: string
  to?: string
  limit?: number
  offset?: number
}

export function listRecords(f: RecordFilters): Promise<RecordsResponse> {
  return request<RecordsResponse>('GET', `/api/records${qs({ ...f })}`)
}

export function getRunRecord(
  runId: string,
): Promise<{ run: AgentRun | null; companyId: string; events: AgentEvent[] }> {
  return request('GET', `/api/records/runs/${enc(runId)}`)
}

export function getUsage(params: {
  groupBy: string
  companyId?: string
  from?: string
  to?: string
}): Promise<UsageResponse> {
  return request<UsageResponse>('GET', `/api/usage${qs(params)}`)
}

export async function getPlatformSettings(): Promise<PlatformSettings> {
  return (await request<{ settings: PlatformSettings }>('GET', '/api/settings/platform')).settings
}

export async function updatePlatformSettings(
  body: Partial<Pick<PlatformSettings, 'logRetentionDays' | 'billingMode' | 'pricing'>>,
): Promise<{ settings: PlatformSettings; retention: { deleted: number; days: number | null } }> {
  return request('PUT', '/api/settings/platform', body)
}
