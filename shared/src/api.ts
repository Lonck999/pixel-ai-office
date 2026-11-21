import { z } from 'zod'
import { idSchema, nameSchema } from './schemas/common.ts'
import { companySettingsSchema, companyStatusSchema } from './schemas/company.ts'
import {
  COMPANY_ENV_IDS,
  companyEnvIdSchema,
  companyEnvironmentSchema,
} from './schemas/companyEnvironment.ts'
import type { LayoutFile } from './schemas/layout.ts'
import {
  companyEventSchema,
  companySourceRequestSchema,
  companySourceSchema,
} from './schemas/projectSource.ts'

/**
 * REST API 的請求與回應格式（後端 server/ 與前端 web/ 共用）。
 */

/** 容器狀態：docker 的狀態再加上平台自己的幾種 */
export const CONTAINER_STATES = [
  'not-created', // 還沒建立
  'created',
  'running',
  'paused',
  'restarting',
  'exited',
  'removing',
  'dead',
  'missing', // 紀錄上有，但 docker 裡找不到
  'disabled', // 設定關掉 Docker（PAO_DOCKER_ENABLED=false）
  'error', // 最後一次操作失敗，看 lastError
] as const
export type ContainerState = (typeof CONTAINER_STATES)[number]

export const companyContainerInfoSchema = z
  .object({
    /** 容器名稱，例如 pao-company-acme */
    name: z.string().min(1),
    state: z.enum(CONTAINER_STATES),
    /** 最後一次 docker 操作的錯誤（中文說明＋docker 原始訊息）；沒有就是 null */
    lastError: z.string().nullable(),
  })
  .strict()
export type CompanyContainerInfo = z.infer<typeof companyContainerInfoSchema>

/** 存在資料目錄 companies/<id>/company.json 的公司狀態 */
export const companyRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: idSchema,
    name: nameSchema,
    floor: z.number().int().min(1),
    status: companyStatusSchema,
    priority: z.boolean(),
    settings: companySettingsSchema,
    /** 從哪個範本建立 */
    templateId: idSchema,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    container: companyContainerInfoSchema,
    /** #100：這家公司是從哪個 GitHub 倉庫匯入的（不是匯入的就是 null；舊的狀態檔沒有這個欄位） */
    source: companySourceSchema.nullable().default(null),
    /** #100：匯入與推回的紀錄（新的在後面） */
    timeline: z.array(companyEventSchema).default([]),
    /** #103：這家公司容器的環境（舊的狀態檔沒有這個欄位＝只有基礎環境、還沒查過版本） */
    environment: companyEnvironmentSchema.default({
      envs: [],
      image: null,
      probe: null,
      detected: null,
    }),
  })
  .strict()
export type CompanyRecord = z.infer<typeof companyRecordSchema>

export const createCompanyRequestSchema = z
  .object({
    name: nameSchema,
    /** 不填就自動產生 */
    id: idSchema.optional(),
    priority: z.boolean().optional(),
    settings: companySettingsSchema.partial().optional(),
    /** #100：從 GitHub 匯入現有專案（主機要先設 PAO_GITHUB_ALLOWED_OWNERS） */
    source: companySourceRequestSchema.optional(),
    /**
     * #103：選用環境（python、postgres、cpp，可以複選）。不填：從空的開始 = 只有基礎環境；
     * 從 GitHub 匯入 = 照倉庫內容偵測到的。有填（空陣列也算）就照填的
     */
    envs: z.array(companyEnvIdSchema).max(COMPANY_ENV_IDS.length).optional(),
  })
  .strict()
export type CreateCompanyRequest = z.infer<typeof createCompanyRequestSchema>

export interface HealthResponse {
  status: 'ok'
  version: string
  time: string
  docker: { enabled: boolean }
}

export interface CompanyListResponse {
  companies: CompanyRecord[]
}

export interface CompanyResponse {
  company: CompanyRecord
}

/** 辦公室畫面（#66）用的部門清單：只有顯示需要的欄位 */
export interface OfficeDepartment {
  id: string
  name: string
  agents: Array<{ id: string; name: string }>
}

/** GET /api/companies/:id/office：這家公司的樓層格局（layout.json）與部門 */
export interface OfficeLayoutResponse {
  companyId: string
  companyName: string
  layout: LayoutFile
  departments: OfficeDepartment[]
}

/** 所有錯誤回應的格式 */
export interface ApiErrorResponse {
  error: {
    code: string
    message: string
    details?: unknown
  }
}

/** PUT /api/companies/:id/priority：設定／取消優先公司（大樓總覽 #67） */
export const setPriorityRequestSchema = z
  .object({ priority: z.boolean({ error: 'priority 要是 true 或 false' }) })
  .strict()
export type SetPriorityRequest = z.infer<typeof setPriorityRequestSchema>

/** 公司狀態可以做的動作 */
export const COMPANY_ACTIONS = ['pause', 'resume', 'archive'] as const
export type CompanyAction = (typeof COMPANY_ACTIONS)[number]
