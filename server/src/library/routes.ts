import type { FastifyInstance } from 'fastify'
import { REPORT_KINDS, summarizeSkill } from '@pixel-ai-office/shared'
import type {
  CaseDocumentsResponse,
  CaseResponse,
  CompanyDocumentsResponse,
  PlatformSettings,
  RecordsResponse,
  ReportKind,
  ResearchListResponse,
  ResearchReportView,
  SkillListResponse,
  SkillResponse,
  UsageResponse,
} from '@pixel-ai-office/shared'
import { ServiceError } from '../companies/companyService.ts'
import type { FlowEngine } from '../flow/flowEngine.ts'
import type { DocumentStore } from './documentStore.ts'
import { renderMarkdownSafe } from './markdown.ts'
import type { PlatformSettingsStore } from './platformSettings.ts'
import type { RecordsQuery, RecordsService } from './records.ts'
import type { ResearchIndex } from './researchIndex.ts'
import type { SkillLibrary } from './skillLibrary.ts'
import type { UsageLedger, UsageQuery } from './usageLedger.ts'

/** 技能庫、研究報告、文件、工作紀錄、用量、平台設定的 API（#69）；都只聽本機 */
export interface LibraryRoutesOptions {
  engine: FlowEngine
  skills: SkillLibrary
  /** 容器有沒有掛技能庫（PAO_SKILLS_MOUNT） */
  skillsMounted: boolean
  research: ResearchIndex
  documents: DocumentStore
  records: RecordsService
  usage: UsageLedger
  settings: PlatformSettingsStore
}

const CASE_ID = /^[a-z0-9][a-z0-9-]{0,99}$/

export function registerLibraryRoutes(app: FastifyInstance, o: LibraryRoutesOptions): void {
  /* ───── 共用技能庫 ───── */
  app.get('/api/skills', async (): Promise<SkillListResponse> => ({
    skills: o.skills.summaries(),
    mount: { target: o.skills.mountTarget, readonly: true, enabled: o.skillsMounted },
  }))

  app.get<{ Params: { id: string } }>(
    '/api/skills/:id',
    async (request): Promise<SkillResponse> => {
      const skill = o.skills.get(request.params.id)
      if (!skill)
        throw new ServiceError(404, 'SKILL_NOT_FOUND', `找不到技能「${request.params.id}」`)
      return { skill, summary: summarizeSkill(skill, o.skills.mountTarget) }
    },
  )

  app.get<{ Params: { id: string; version: string } }>(
    '/api/skills/:id/versions/:version',
    async (request) => {
      const skill = o.skills.get(request.params.id)
      const v = skill?.versions.find((x) => x.version === request.params.version)
      if (!v) throw new ServiceError(404, 'SKILL_NOT_FOUND', '找不到這個技能版本')
      return { version: v, html: renderMarkdownSafe(v.contentMd) }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/skills/:id/approve',
    async (request): Promise<CaseResponse> => ({
      case: await o.engine.approveSkill(request.params.id, request.body ?? {}),
    }),
  )
  app.post<{ Params: { id: string } }>(
    '/api/skills/:id/reject',
    async (request): Promise<CaseResponse> => ({
      case: await o.engine.rejectSkill(request.params.id, request.body ?? {}),
    }),
  )

  /* ───── 共用研究報告（只能讀） ───── */
  app.get<{ Querystring: { companyId?: string; excludeCompanyId?: string; kind?: string } }>(
    '/api/research/reports',
    async (request): Promise<ResearchListResponse> => {
      const { companyId, excludeCompanyId, kind } = request.query
      if (kind && !(REPORT_KINDS as readonly string[]).includes(kind))
        throw new ServiceError(400, 'INVALID_REQUEST', `kind 只能是 ${REPORT_KINDS.join('、')}`)
      return {
        reports: o.research.list({
          ...(companyId ? { companyId } : {}),
          ...(excludeCompanyId ? { excludeCompanyId } : {}),
          ...(kind ? { kind: kind as ReportKind } : {}),
        }),
      }
    },
  )
  app.get<{ Params: { id: string } }>(
    '/api/research/reports/:id',
    async (request): Promise<{ report: ResearchReportView }> => {
      const e = o.research.get(request.params.id)
      if (!e)
        throw new ServiceError(404, 'REPORT_NOT_FOUND', `找不到研究報告「${request.params.id}」`)
      return { report: o.research.view(e, true) }
    },
  )

  /* ───── 文件部門的文件 ───── */
  app.get<{ Params: { id: string } }>(
    '/api/companies/:id/docs',
    async (request): Promise<CompanyDocumentsResponse> => ({
      companyId: request.params.id,
      cases: o.documents.listCases(request.params.id),
    }),
  )
  app.get<{ Params: { id: string; caseId: string } }>(
    '/api/companies/:id/docs/:caseId',
    async (request): Promise<CaseDocumentsResponse> => {
      const { id, caseId } = request.params
      if (!CASE_ID.test(caseId)) throw new ServiceError(400, 'INVALID_REQUEST', '案件 id 格式不對')
      return { companyId: id, caseId, documents: o.documents.forCase(id, caseId) }
    },
  )

  /* ───── 工作紀錄 ───── */
  app.get<{ Querystring: RecordsQuery }>(
    '/api/records',
    async (request): Promise<RecordsResponse> => o.records.query(request.query),
  )
  app.get<{ Params: { runId: string } }>('/api/records/runs/:runId', async (request) =>
    o.records.runDetail(request.params.runId),
  )
  app.post('/api/records/retention/apply', async () => o.records.applyRetention())

  /* ───── 用量與費用（估算） ───── */
  app.get<{ Querystring: UsageQuery }>('/api/usage', async (request): Promise<UsageResponse> =>
    o.usage.query(request.query),
  )

  /* ───── 平台設定（保留天數、計費方式、價格表） ───── */
  app.get('/api/settings/platform', async (): Promise<{ settings: PlatformSettings }> => ({
    settings: o.settings.get(),
  }))
  app.put('/api/settings/platform', async (request) => {
    const settings = await o.settings.update(request.body)
    const retention = await o.records.applyRetention()
    return { settings, retention }
  })
}
