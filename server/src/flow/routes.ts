import type { FastifyInstance } from 'fastify'
import { QUESTION_STATUSES } from '@pixel-ai-office/shared'
import type {
  CaseListResponse,
  CaseResponse,
  InboxResponse,
  QuestionListResponse,
  RequirementVersionsResponse,
} from '@pixel-ai-office/shared'
import { ServiceError } from '../companies/companyService.ts'
import type { FlowEngine } from './flowEngine.ts'

export interface FlowRoutesOptions {
  engine: FlowEngine
  devRoutes: boolean
}

/**
 * 流程引擎的 API（#64）。即時事件走同一條 SSE：GET /api/agents/stream
 * （case.updated、case.timeline、handoff.created、question.opened／updated、gate.opened／resolved、reminder.due）
 */
export function registerFlowRoutes(
  app: FastifyInstance,
  { engine, devRoutes }: FlowRoutesOptions,
): void {
  // 使用者提出想法 → 開案
  app.post<{ Params: { id: string } }>(
    '/api/companies/:id/cases',
    async (request, reply): Promise<CaseResponse> => {
      const c = await engine.createCase(request.params.id, request.body)
      reply.status(201)
      return { case: c }
    },
  )

  app.get<{ Params: { id: string } }>(
    '/api/companies/:id/cases',
    async (request): Promise<CaseListResponse> => ({ cases: engine.listCases(request.params.id) }),
  )

  app.get<{ Querystring: { companyId?: string } }>(
    '/api/cases',
    async (request): Promise<CaseListResponse> => ({
      cases: engine.listCases(request.query.companyId),
    }),
  )

  // 一個案件的全部內容：步驟、工作項目、交接單、問題、確認關卡、時間軸
  app.get<{ Params: { caseId: string } }>(
    '/api/cases/:caseId',
    async (request): Promise<CaseResponse> => ({ case: engine.getCase(request.params.caseId) }),
  )

  app.get<{ Querystring: { status?: string; companyId?: string } }>(
    '/api/questions',
    async (request): Promise<QuestionListResponse> => {
      const { status, companyId } = request.query
      if (status !== undefined && !(QUESTION_STATUSES as readonly string[]).includes(status)) {
        throw new ServiceError(
          400,
          'INVALID_REQUEST',
          `status 只能是 ${QUESTION_STATUSES.join('、')}`,
        )
      }
      const filter: { status?: string; companyId?: string } = { status: status ?? 'open' }
      if (companyId) filter.companyId = companyId
      return { questions: engine.listQuestions(filter) }
    },
  )

  // 待你處理清單：所有公司的問題與確認關卡
  app.get('/api/inbox', async (): Promise<InboxResponse> => engine.inbox())

  app.post<{ Params: { questionId: string } }>(
    '/api/questions/:questionId/answer',
    async (request): Promise<CaseResponse> => ({
      case: await engine.answerQuestion(request.params.questionId, request.body),
    }),
  )

  app.post<{ Params: { caseId: string } }>(
    '/api/cases/:caseId/plan/approve',
    async (request): Promise<CaseResponse> => ({
      case: await engine.approvePlan(request.params.caseId, request.body),
    }),
  )

  app.post<{ Params: { caseId: string } }>(
    '/api/cases/:caseId/plan/return',
    async (request): Promise<CaseResponse> => ({
      case: await engine.returnPlan(request.params.caseId, request.body),
    }),
  )

  // #88 架構文件核准（跟規劃書確認同一套：{ optionId?, comment? }／{ comment }）
  app.post<{ Params: { caseId: string } }>(
    '/api/cases/:caseId/architecture/approve',
    async (request): Promise<CaseResponse> => ({
      case: await engine.approvePlan(request.params.caseId, request.body),
    }),
  )

  app.post<{ Params: { caseId: string } }>(
    '/api/cases/:caseId/architecture/return',
    async (request): Promise<CaseResponse> => ({
      case: await engine.returnPlan(request.params.caseId, request.body),
    }),
  )

  app.post<{ Params: { caseId: string } }>(
    '/api/cases/:caseId/close/approve',
    async (request): Promise<CaseResponse> => ({
      case: await engine.approveClose(request.params.caseId),
    }),
  )

  app.post<{ Params: { caseId: string } }>(
    '/api/cases/:caseId/close/return',
    async (request): Promise<CaseResponse> => ({
      case: await engine.returnClose(request.params.caseId, request.body),
    }),
  )

  app.post<{ Params: { caseId: string } }>(
    '/api/cases/:caseId/cancel',
    async (request): Promise<CaseResponse> => ({
      case: await engine.cancelCase(request.params.caseId),
    }),
  )

  // 需求中途改了：提出變更 → 需求部門更新需求文件 → 專案經理評估影響 → 使用者點頭／不同意
  app.post<{ Params: { caseId: string } }>(
    '/api/cases/:caseId/change-requests',
    async (request, reply): Promise<CaseResponse> => {
      const c = await engine.submitChangeRequest(request.params.caseId, request.body)
      reply.status(201)
      return { case: c }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/change-requests/:id/approve',
    async (request): Promise<CaseResponse> => ({
      case: await engine.approveChange(request.params.id, request.body),
    }),
  )

  app.post<{ Params: { id: string } }>(
    '/api/change-requests/:id/decline',
    async (request): Promise<CaseResponse> => ({
      case: await engine.declineChange(request.params.id, request.body),
    }),
  )

  // 需求文件版本紀錄（哪天、為什麼改、誰改、改了什麼）與變更單
  app.get<{ Params: { caseId: string } }>(
    '/api/cases/:caseId/requirements',
    async (request): Promise<RequirementVersionsResponse> =>
      engine.requirementVersions(request.params.caseId),
  )

  if (devRoutes) {
    // 開發用：馬上檢查卡住與提醒（平常每 PAO_FLOW_TICK_MS 檢查一次）
    app.post('/api/dev/flow/tick', async () => {
      await engine.tick()
      return { ok: true }
    })
  }
}
