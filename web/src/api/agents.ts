import type {
  AgentListResponse,
  AgentRun,
  FakeOutcome,
  InjectRateLimitRequest,
  QuotaResponse,
  QuotaStatus,
  RunResponse,
} from '@pixel-ai-office/shared'
import { request } from './companies'

/** agent 執行層 API（#63）。路徑與格式見 docs/04_agent執行層說明.md */

export function listAgents(): Promise<AgentListResponse> {
  return request<AgentListResponse>('GET', '/api/agents')
}

export async function startFakeRun(
  companyId: string,
  departmentId: string,
  agentId: string,
  prompt: string,
  outcome: FakeOutcome,
): Promise<AgentRun> {
  const url = `/api/companies/${encodeURIComponent(companyId)}/departments/${encodeURIComponent(departmentId)}/agents/${encodeURIComponent(agentId)}/runs`
  return (await request<RunResponse>('POST', url, { prompt, mode: 'fake', fake: { outcome } })).run
}

export async function cancelRun(runId: string): Promise<AgentRun> {
  return (await request<RunResponse>('POST', `/api/runs/${encodeURIComponent(runId)}/cancel`)).run
}

export async function resumeQuota(): Promise<QuotaStatus> {
  return (await request<QuotaResponse>('POST', '/api/quota/resume')).quota
}

/** 開發用：設定假額度（只有後端額度來源是 fake 時能用） */
export async function setFakeQuota(fiveHour: number, weekly: number): Promise<QuotaStatus> {
  return (
    await request<QuotaResponse>('PUT', '/api/dev/quota', {
      fiveHourRemainingPercent: fiveHour,
      weeklyRemainingPercent: weekly,
    })
  ).quota
}

/** 開發用：送合成的 rate_limit 事件（只有後端額度來源是 claude-events 時能用；不會呼叫 Claude） */
export async function injectRateLimit(body: InjectRateLimitRequest): Promise<QuotaStatus> {
  return (await request<QuotaResponse>('POST', '/api/dev/quota/rate-limit', body)).quota
}

/** 即時事件（Server-Sent Events）網址 */
export const AGENT_STREAM_URL = '/api/agents/stream'
