import type { FastifyInstance } from 'fastify'
import {
  RUN_STATUSES,
  injectRateLimitRequestSchema,
  setFakeQuotaRequestSchema,
} from '@pixel-ai-office/shared'
import type {
  AgentListResponse,
  AgentStatus,
  QuotaResponse,
  RunListResponse,
  RunResponse,
  RunStatus,
} from '@pixel-ai-office/shared'
import { ServiceError } from '../companies/companyService.ts'
import type { AgentRunManager } from './agentRunManager.ts'
import type { EventBus } from './eventBus.ts'
import { FakeQuotaProvider } from './quota.ts'

interface AgentParams {
  id: string
  departmentId: string
  agentId: string
}

export interface AgentRoutesOptions {
  manager: AgentRunManager
  bus: EventBus
  devRoutes: boolean
  /** SSE 心跳間隔（毫秒），避免代理或瀏覽器把閒置連線關掉 */
  heartbeatMs?: number
}

/** agent 執行層的 API（#63）。只聽本機（見 config.ts）。 */
export function registerAgentRoutes(app: FastifyInstance, options: AgentRoutesOptions): void {
  const { manager, bus } = options

  app.get<{ Querystring: { companyId?: string } }>(
    '/api/agents',
    async (request): Promise<AgentListResponse> => manager.listAgents(request.query.companyId),
  )

  app.get<{ Params: { id: string } }>(
    '/api/companies/:id/agents',
    async (request): Promise<AgentListResponse> => {
      const res = await manager.listAgents(request.params.id)
      if (res.agents.length === 0) {
        throw new ServiceError(
          404,
          'COMPANY_NOT_FOUND',
          `找不到公司「${request.params.id}」（或已封存）`,
        )
      }
      return res
    },
  )

  // 派一件工作給某公司某部門的某個 agent（目前用 fake 模式驗證）
  app.post<{ Params: AgentParams }>(
    '/api/companies/:id/departments/:departmentId/agents/:agentId/runs',
    async (request, reply): Promise<RunResponse> => {
      const { id, departmentId, agentId } = request.params
      const run = await manager.startRun({ companyId: id, departmentId, agentId }, request.body)
      reply.status(202)
      return { run }
    },
  )

  app.get<{ Querystring: { companyId?: string; status?: string } }>(
    '/api/runs',
    async (request): Promise<RunListResponse> => {
      const { companyId, status } = request.query
      if (status !== undefined && !(RUN_STATUSES as readonly string[]).includes(status)) {
        throw new ServiceError(400, 'INVALID_REQUEST', `status 只能是 ${RUN_STATUSES.join('、')}`)
      }
      const filter: { companyId?: string; status?: RunStatus } = {}
      if (companyId) filter.companyId = companyId
      if (status) filter.status = status as RunStatus
      return { runs: manager.listRuns(filter) }
    },
  )

  app.get<{ Params: { runId: string } }>(
    '/api/runs/:runId',
    async (request): Promise<RunResponse> => ({ run: manager.getRun(request.params.runId) }),
  )

  app.get<{ Params: { runId: string } }>('/api/runs/:runId/events', async (request) => ({
    events: await manager.runEvents(request.params.runId),
  }))

  app.post<{ Params: { runId: string } }>(
    '/api/runs/:runId/cancel',
    async (request): Promise<RunResponse> => ({
      run: await manager.cancelRun(request.params.runId),
    }),
  )

  app.get('/api/quota', async (): Promise<QuotaResponse> => ({ quota: manager.quotaStatus() }))

  // 額度暫停後，使用者按恢復才會繼續（夜間 5 小時額度用完時另有自動恢復，見 docs/12）
  app.post('/api/quota/resume', async (): Promise<QuotaResponse> => ({
    quota: await manager.resumeAfterQuota('user'),
  }))

  // 即時事件（Server-Sent Events）：agent 狀態、工作事件、額度、名額
  const streams = new Set<{ end: () => void }>()
  // 關伺服器前先結束所有 SSE 連線，不然 close 會一直等
  app.addHook('preClose', async () => {
    for (const s of streams) s.end()
  })
  app.get('/api/agents/stream', (request, reply) => {
    reply.hijack()
    const res = reply.raw
    streams.add(res)
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.write(`retry: 3000\n`)
    res.write(`event: ready\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`)
    const unsubscribe = bus.subscribe((msg) => {
      res.write(`id: ${msg.id}\nevent: ${msg.event.type}\ndata: ${JSON.stringify(msg.event)}\n\n`)
    })
    const heartbeat = setInterval(() => res.write(`: ping\n\n`), options.heartbeatMs ?? 15_000)
    heartbeat.unref()
    request.raw.on('close', () => {
      clearInterval(heartbeat)
      unsubscribe()
      streams.delete(res)
    })
  })

  if (!options.devRoutes) return

  // ───────── 開發用 ─────────

  // 設定假額度（只有額度來源是 fake 時有）；設完馬上檢查，低於暫停線就暫停
  app.put('/api/dev/quota', async (request): Promise<QuotaResponse> => {
    const provider = manager.quotaProvider
    if (!(provider instanceof FakeQuotaProvider)) {
      throw new ServiceError(404, 'NOT_FOUND', '額度來源不是 fake，不能手動設定')
    }
    const parsed = setFakeQuotaRequestSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      throw new ServiceError(400, 'INVALID_REQUEST', '額度要是 0～100 的數字', parsed.error.issues)
    }
    provider.set({
      fiveHour: parsed.data.fiveHourRemainingPercent,
      weekly: parsed.data.weeklyRemainingPercent,
      fiveHourResetsAt: parsed.data.fiveHourResetsAt,
      weeklyResetsAt: parsed.data.weeklyResetsAt,
    })
    return { quota: await manager.checkQuota() }
  })

  // 假裝收到 claude 模式的 rate_limit 事件（只有額度來源是 claude-events 時有）：
  // 用來在不呼叫 Claude 的情況下驗證真的額度的暫停；收完馬上檢查
  app.post('/api/dev/quota/rate-limit', async (request): Promise<QuotaResponse> => {
    if (!manager.quotaProvider.observeRateLimit) {
      throw new ServiceError(404, 'NOT_FOUND', '額度來源不是 claude-events，不能送 rate_limit 事件')
    }
    const parsed = injectRateLimitRequestSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      throw new ServiceError(
        400,
        'INVALID_REQUEST',
        'rate_limit 事件格式不對（status、window、utilization 0～1、resetsAt Unix 秒）',
        parsed.error.issues,
      )
    }
    return {
      quota: await manager.observeRateLimit({
        status: parsed.data.status,
        window: parsed.data.window ?? null,
        utilization: parsed.data.utilization ?? null,
        resetsAt: parsed.data.resetsAt ?? null,
      }),
    }
  })

  // 流程引擎（#64）之前先用這兩個手動設定「等別的部門交付」與「閒置」
  app.post<{ Params: AgentParams; Body: { waitingFor?: string } | undefined }>(
    '/api/dev/companies/:id/departments/:departmentId/agents/:agentId/waiting-handoff',
    async (request): Promise<{ agent: AgentStatus }> => {
      const { id, departmentId, agentId } = request.params
      const waitingFor =
        typeof request.body?.waitingFor === 'string' ? request.body.waitingFor : null
      return {
        agent: await manager.setWaitingHandoff(
          { companyId: id, departmentId, agentId },
          waitingFor,
        ),
      }
    },
  )
  app.post<{ Params: AgentParams }>(
    '/api/dev/companies/:id/departments/:departmentId/agents/:agentId/idle',
    async (request): Promise<{ agent: AgentStatus }> => {
      const { id, departmentId, agentId } = request.params
      return { agent: await manager.setIdle({ companyId: id, departmentId, agentId }) }
    },
  )
}
