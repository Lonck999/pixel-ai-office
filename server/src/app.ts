import Fastify from 'fastify'
import type { FastifyInstance, FastifyServerOptions } from 'fastify'
import { COMPANY_ACTIONS } from '@pixel-ai-office/shared'
import type {
  ApiErrorResponse,
  CompanyAction,
  CompanyListResponse,
  CompanyResponse,
  EnvironmentsResponse,
  HealthResponse,
  OfficeLayoutResponse,
  UpgradePreviewResponse,
  UpgradeResultResponse,
  UpgradeRollbackResponse,
  UpgradeStatusResponse,
} from '@pixel-ai-office/shared'
import { ServiceError } from './companies/companyService.ts'
import type { CompanyService } from './companies/companyService.ts'
import { registerAgentRoutes } from './agents/routes.ts'
import type { AgentRoutesOptions } from './agents/routes.ts'
import { registerExportRoutes } from './exports/routes.ts'
import type { ExportRoutesOptions } from './exports/routes.ts'
import { registerGithubRoutes } from './github/routes.ts'
import type { GithubRoutesOptions } from './github/routes.ts'
import { registerFlowRoutes } from './flow/routes.ts'
import type { FlowRoutesOptions } from './flow/routes.ts'
import { registerLibraryRoutes } from './library/routes.ts'
import type { LibraryRoutesOptions } from './library/routes.ts'
import { registerNightModeRoutes } from './nightMode/routes.ts'
import type { NightModeRoutesOptions } from './nightMode/routes.ts'

export interface AppOptions {
  service: CompanyService
  version: string
  dockerEnabled: boolean
  logger?: FastifyServerOptions['logger']
  /** agent 執行層（#63）；不給就不註冊 agent 相關 API */
  agents?: AgentRoutesOptions
  /** 流程引擎（#64）；不給就不註冊案件相關 API */
  flow?: FlowRoutesOptions
  /** 技能庫、研究報告、文件、工作紀錄、用量（#69）；不給就不註冊 */
  library?: LibraryRoutesOptions
  /** Telegram 機器人（#68）狀態；不給就不註冊 */
  telegram?: { status: () => object }
  /** 夜間自動模式（docs/12）；不給就不註冊 */
  nightMode?: NightModeRoutesOptions
  /** 成品匯出（#93，docs/14）；不給就不註冊 */
  exports?: ExportRoutesOptions
  /** 接手現有專案（#100，docs/18）；不給就不註冊 */
  github?: GithubRoutesOptions
}

function errorBody(code: string, message: string, details?: unknown): ApiErrorResponse {
  return { error: details === undefined ? { code, message } : { code, message, details } }
}

/** 建立 Fastify app（不 listen；測試用 app.inject 直接打） */
export function buildApp(options: AppOptions): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false })
  const { service } = options

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof ServiceError) {
      return reply.status(err.statusCode).send(errorBody(err.code, err.message, err.details))
    }
    const e = err as { statusCode?: number; message?: string }
    // Fastify 自己的錯誤（例如 JSON 格式錯）
    if (typeof e.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 500) {
      return reply
        .status(e.statusCode)
        .send(errorBody('BAD_REQUEST', `請求格式不對：${e.message ?? ''}`))
    }
    request.log.error(err)
    return reply
      .status(500)
      .send(errorBody('INTERNAL_ERROR', `伺服器內部錯誤：${e.message ?? String(err)}`))
  })

  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send(errorBody('NOT_FOUND', `沒有這個 API：${request.method} ${request.url}`))
  })

  app.get('/api/health', async (): Promise<HealthResponse> => ({
    status: 'ok',
    version: options.version,
    time: new Date().toISOString(),
    docker: { enabled: options.dockerEnabled },
  }))

  app.get<{ Querystring: { includeArchived?: string } }>(
    '/api/companies',
    async (request): Promise<CompanyListResponse> => {
      const includeArchived = request.query.includeArchived === 'true'
      return { companies: await service.list({ includeArchived }) }
    },
  )

  app.get<{ Params: { id: string } }>(
    '/api/companies/:id',
    async (request): Promise<CompanyResponse> => ({
      company: await service.get(request.params.id),
    }),
  )

  // 辦公室畫面（#66）：格局與部門
  app.get<{ Params: { id: string } }>(
    '/api/companies/:id/office',
    async (request): Promise<OfficeLayoutResponse> => service.office(request.params.id),
  )

  app.post('/api/companies', async (request, reply): Promise<CompanyResponse> => {
    const company = await service.create(request.body ?? {})
    reply.status(201)
    return { company }
  })

  app.post<{ Params: { id: string; action: string } }>(
    '/api/companies/:id/:action',
    async (request): Promise<CompanyResponse> => {
      const { id, action } = request.params
      if (!(COMPANY_ACTIONS as readonly string[]).includes(action)) {
        throw new ServiceError(
          404,
          'NOT_FOUND',
          `沒有這個動作：${action}（可用：${COMPANY_ACTIONS.join('、')}）`,
        )
      }
      return { company: await service.act(id, action as CompanyAction) }
    },
  )

  // 設定／取消優先公司（大樓總覽 #67）；靜態路徑，不會跟上面的 :action 搶
  app.put<{ Params: { id: string } }>(
    '/api/companies/:id/priority',
    async (request): Promise<CompanyResponse> => ({
      company: await service.setPriority(request.params.id, request.body),
    }),
  )

  // 容器的環境（#103，docs/20）：有哪些選用環境、映像檔建好了沒；換一家公司的環境（重建容器）
  app.get('/api/environments', async (): Promise<EnvironmentsResponse> => service.environments())
  app.put<{ Params: { id: string } }>(
    '/api/companies/:id/environment',
    async (request): Promise<CompanyResponse> => ({
      company: await service.changeEnvironment(request.params.id, request.body),
    }),
  )

  // 一鍵升級部門分工（#89）；靜態路徑優先於 /api/companies/:id 與 /api/companies/:id/:action
  app.get('/api/companies/upgrade-status', async (): Promise<UpgradeStatusResponse> =>
    service.upgradeStatus(),
  )
  app.get<{ Params: { id: string } }>(
    '/api/companies/:id/upgrade/preview',
    async (request): Promise<UpgradePreviewResponse> => service.previewUpgrade(request.params.id),
  )
  app.post<{ Params: { id: string } }>(
    '/api/companies/:id/upgrade',
    async (request): Promise<UpgradeResultResponse> => service.upgrade(request.params.id),
  )
  app.post<{ Params: { id: string } }>(
    '/api/companies/:id/upgrade/rollback',
    async (request): Promise<UpgradeRollbackResponse> => service.rollbackUpgrade(request.params.id),
  )

  // 刪除 = 封存：結束公司，資料保留、不再顯示（docs「大樓總覽第一版功能」⑥）
  app.delete<{ Params: { id: string } }>(
    '/api/companies/:id',
    async (request): Promise<CompanyResponse> => ({
      company: await service.act(request.params.id, 'archive'),
    }),
  )

  if (options.agents) registerAgentRoutes(app, options.agents)
  if (options.flow) registerFlowRoutes(app, options.flow)
  if (options.library) registerLibraryRoutes(app, options.library)
  if (options.nightMode) registerNightModeRoutes(app, options.nightMode)
  if (options.exports) registerExportRoutes(app, options.exports)
  if (options.github) registerGithubRoutes(app, options.github)
  if (options.telegram) {
    const tg = options.telegram
    // 機器人狀態（有沒有開、最後一次收訊息、最後的錯誤；不含 token）
    app.get('/api/telegram/status', async () => tg.status())
  }

  return app
}
