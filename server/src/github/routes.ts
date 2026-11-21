import type { FastifyInstance } from 'fastify'
import type {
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
 * 匯入在開公司的 API（POST /api/companies 的 source）。
 */
export function registerGithubRoutes(app: FastifyInstance, o: GithubRoutesOptions): void {
  app.get('/api/github/status', async (): Promise<GithubStatusResponse> => o.source.status())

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
