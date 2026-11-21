import type {
  CaseListResponse,
  CaseResponse,
  CaseSummary,
  FlowCase,
  InboxResponse,
  QuestionChoiceId,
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
  /** #101 優化案件：種類與目標（不給 = 一般案件） */
  optimize?: { goals: string; scopes: string[] },
): Promise<FlowCase> {
  const body: Record<string, unknown> = optimize
    ? { kind: 'optimize', goals: { text: optimize.goals, scopes: optimize.scopes } }
    : { idea }
  if (title.trim()) body.title = title.trim()
  return (await request<CaseResponse>('POST', `/api/companies/${enc(companyId)}/cases`, body)).case
}

export function getInbox(): Promise<InboxResponse> {
  return request<InboxResponse>('GET', '/api/inbox')
}

export async function answerQuestion(
  questionId: string,
  answer: string,
  choice?: QuestionChoiceId,
  agentId?: string | null,
): Promise<FlowCase> {
  const body: { answer?: string; choice?: QuestionChoiceId; agentId?: string } = {}
  if (answer.trim() || !choice) body.answer = answer
  if (choice) body.choice = choice
  if (agentId) body.agentId = agentId
  return (await request<CaseResponse>('POST', `/api/questions/${enc(questionId)}/answer`, body))
    .case
}

/** 使用者中途改需求 */
export async function submitChangeRequest(
  caseId: string,
  change: string,
  reason: string,
): Promise<FlowCase> {
  const body: { change: string; reason?: string } = { change }
  if (reason.trim()) body.reason = reason.trim()
  return (await request<CaseResponse>('POST', `/api/cases/${enc(caseId)}/change-requests`, body))
    .case
}

export async function approveChange(changeRequestId: string): Promise<FlowCase> {
  return (
    await request<CaseResponse>('POST', `/api/change-requests/${enc(changeRequestId)}/approve`, {})
  ).case
}

export async function declineChange(changeRequestId: string, comment: string): Promise<FlowCase> {
  const body = comment.trim() ? { comment: comment.trim() } : {}
  return (
    await request<CaseResponse>(
      'POST',
      `/api/change-requests/${enc(changeRequestId)}/decline`,
      body,
    )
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

/** #88 核准架構文件（comment 可以不寫；有方案時 optionId 選一個，不填用建議的） */
export async function approveArchitecture(
  caseId: string,
  opts: { optionId?: string; comment?: string } = {},
): Promise<FlowCase> {
  const body: Record<string, string> = {}
  if (opts.optionId) body.optionId = opts.optionId
  if (opts.comment?.trim()) body.comment = opts.comment.trim()
  return (
    await request<CaseResponse>('POST', `/api/cases/${enc(caseId)}/architecture/approve`, body)
  ).case
}

/** #88 架構文件要求修改（一定要寫意見） */
export async function returnArchitecture(caseId: string, comment: string): Promise<FlowCase> {
  return (
    await request<CaseResponse>('POST', `/api/cases/${enc(caseId)}/architecture/return`, {
      comment,
    })
  ).case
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
  'schedule.late',
] as const
