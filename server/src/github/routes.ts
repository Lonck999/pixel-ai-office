import type { FastifyInstance } from 'fastify'
import type {
  DetectEnvironmentResponse,
  GithubStatusResponse,
  PrPreviewResponse,
  PushPrResponse,
} from '@pixel-ai-office/shared'
import type { ProjectSourceService } from './projectSource.ts'

export interface GithubRoutesOptions {
  source: ProjectSourceService
}

/**
 * 接手現有專案的 API（看板 #100，docs/18_接手現有專案說明.md）：
 *   GET  /api/github/status             功能有沒有開（允許清單是空的 = 沒開）
 *   GET  /api/cases/:caseId/pr/preview  按下去會推哪些 commit、哪些檔案
 *   POST /api/cases/:caseId/pr          開新分支推回 GitHub 並開 PR（一定要使用者自己按，平台不會自動推）
 *   POST /api/github/detect-environment 匯入前看倉庫需要哪些選用環境（#103）
 * 匯入在開公司的 API（POST /api/companies 的 source）。
 */
export function registerGithubRoutes(app: FastifyInstance, o: GithubRoutesOptions): void {
  app.get('/api/github/status', async (): Promise<GithubStatusResponse> => o.source.status())

  // #103：匯入前先看這個倉庫需要哪些選用環境（python／postgres／cpp）；只在主機上暫時 clone，不建立任何東西
  app.post('/api/github/detect-environment', async (request): Promise<DetectEnvironmentResponse> =>
    o.source.detectEnvironment(request.body),
  )

  app.get<{ Params: { caseId: string } }>(
    '/api/cases/:caseId/pr/preview',
    async (request): Promise<PrPreviewResponse> => o.source.preview(request.params.caseId),
  )

  app.post<{ Params: { caseId: string } }>(
    '/api/cases/:caseId/pr',
    async (request, reply): Promise<PushPrResponse> => {
      const result = await o.source.push(request.params.caseId, request.body)
      reply.status(result.created ? 201 : 200)
      return result
    },
  )
}
