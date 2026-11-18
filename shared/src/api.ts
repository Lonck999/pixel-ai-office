import { z } from 'zod'
import { idSchema, nameSchema } from './schemas/common.ts'
import { companySettingsSchema } from './schemas/company.ts'
import type { CompanySettings, CompanyStatus } from './schemas/company.ts'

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

export interface CompanyContainerInfo {
  /** 容器名稱，例如 pao-company-acme */
  name: string
  state: ContainerState
  /** 最後一次 docker 操作的錯誤（中文說明＋docker 原始訊息）；沒有就是 null */
  lastError: string | null
}

/** 存在資料目錄 companies/<id>/company.json 的公司狀態 */
export interface CompanyRecord {
  id: string
  name: string
  floor: number
  status: CompanyStatus
  priority: boolean
  settings: CompanySettings
  /** 從哪個範本建立 */
  templateId: string
  createdAt: string
  updatedAt: string
  container: CompanyContainerInfo
}

export const createCompanyRequestSchema = z
  .object({
    name: nameSchema,
    /** 不填就自動產生 */
    id: idSchema.optional(),
    priority: z.boolean().optional(),
    settings: companySettingsSchema.partial().optional(),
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

/** 所有錯誤回應的格式 */
export interface ApiErrorResponse {
  error: {
    code: string
    message: string
    details?: unknown
  }
}

/** 公司狀態可以做的動作 */
export const COMPANY_ACTIONS = ['pause', 'resume', 'archive'] as const
export type CompanyAction = (typeof COMPANY_ACTIONS)[number]
