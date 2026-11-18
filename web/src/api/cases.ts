import type {
  CaseListResponse,
  CaseResponse,
  CaseSummary,
  FlowCase,
  InboxResponse,
} from '@pixel-ai-office/shared'
import { request } from './companies'

/** 流程引擎 API（#64）。路徑與格式見 docs/05_流程引擎說明.md */

const enc = encodeURIComponent

export async function listCases(companyId: string): Promise<CaseSummary[]> {
  return (await request<CaseListResponse>('GET', `/api/companies/${enc(companyId)}/cases`)).cases
}

export async function getCase(caseId: string): Promise<FlowCase> {
  return (await request<CaseResponse>('GET', `/api/cases/${enc(caseId)}`)).case
}

export async function createCase(
  companyId: string,
  title: string,
  idea: string,
): Promise<FlowCase> {
  const body: { idea: string; title?: string } = { idea }
  if (title.trim()) body.title = title.trim()
  return (await request<CaseResponse>('POST', `/api/companies/${enc(companyId)}/cases`, body)).case
}

export function getInbox(): Promise<InboxResponse> {
  return request<InboxResponse>('GET', '/api/inbox')
}

export async function answerQuestion(questionId: string, answer: string): Promise<FlowCase> {
  return (
    await request<CaseResponse>('POST', `/api/questions/${enc(questionId)}/answer`, { answer })
  ).case
}

export async function approvePlan(caseId: string, optionId: string): Promise<FlowCase> {
  return (
    await request<CaseResponse>('POST', `/api/cases/${enc(caseId)}/plan/approve`, { optionId })
  ).case
}

export async function returnPlan(caseId: string, comment: string): Promise<FlowCase> {
  return (await request<CaseResponse>('POST', `/api/cases/${enc(caseId)}/plan/return`, { comment }))
    .case
}

export async function approveClose(caseId: string): Promise<FlowCase> {
  return (await request<CaseResponse>('POST', `/api/cases/${enc(caseId)}/close/approve`)).case
}

export async function returnClose(caseId: string, comment: string): Promise<FlowCase> {
  return (
    await request<CaseResponse>('POST', `/api/cases/${enc(caseId)}/close/return`, { comment })
  ).case
}

export async function cancelCase(caseId: string): Promise<FlowCase> {
  return (await request<CaseResponse>('POST', `/api/cases/${enc(caseId)}/cancel`)).case
}

/** 流程引擎的即時事件和 agent 狀態走同一條 SSE */
export const CASE_STREAM_URL = '/api/agents/stream'
export const CASE_EVENT_TYPES = [
  'case.updated',
  'case.timeline',
  'handoff.created',
  'question.opened',
  'question.updated',
  'gate.opened',
  'gate.resolved',
  'reminder.due',
] as const
