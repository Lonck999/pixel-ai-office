import { createReadStream } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import type { ExportListResponse, ExportResponse } from '@pixel-ai-office/shared'
import type { CaseExportService } from './caseExport.ts'

export interface ExportRoutesOptions {
  exports: CaseExportService
}

/**
 * 成品匯出的 API（看板 #93，docs/14_成品匯出說明.md）：
 *   POST /api/cases/:caseId/export                              現在匯出一份（機密掃描沒過回 409 EXPORT_BLOCKED_SECRETS）
 *   GET  /api/cases/:caseId/exports                             留著的匯出（新的在前）
 *   GET  /api/cases/:caseId/exports/:exportId/download?kind=…   下載 zip 或 bundle
 */
export function registerExportRoutes(app: FastifyInstance, o: ExportRoutesOptions): void {
  app.post<{ Params: { caseId: string } }>(
    '/api/cases/:caseId/export',
    async (request, reply): Promise<ExportResponse> => {
      const manifest = await o.exports.create(request.params.caseId, 'manual')
      reply.status(201)
      return { export: manifest }
    },
  )

  app.get<{ Params: { caseId: string } }>(
    '/api/cases/:caseId/exports',
    async (request): Promise<ExportListResponse> => o.exports.list(request.params.caseId),
  )

  app.get<{ Params: { caseId: string; exportId: string }; Querystring: { kind?: string } }>(
    '/api/cases/:caseId/exports/:exportId/download',
    async (request, reply) => {
      const { caseId, exportId } = request.params
      // 三個參數都在 service 裡檢查格式（不合就 400），檔案路徑只用檢查過的 id 與固定檔名組出來
      const file = await o.exports.artifact(caseId, exportId, request.query.kind)
      return (
        reply
          .header(
            'Content-Type',
            file.kind === 'zip' ? 'application/zip' : 'application/octet-stream',
          )
          .header('Content-Length', file.size)
          // 檔名只有小寫英文、數字、連字號與點（公司 id、案件 id、commit 前 7 碼），不用跳脫
          .header('Content-Disposition', `attachment; filename="${file.downloadName}"`)
          .header('X-Content-Type-Options', 'nosniff')
          .header('Cache-Control', 'no-store')
          .send(createReadStream(file.path))
      )
    },
  )
}
