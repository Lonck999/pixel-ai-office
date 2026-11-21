import type {
  ApiErrorResponse,
  CompanyAction,
  CompanyEnvId,
  CompanyListResponse,
  CompanyRecord,
  CompanyResponse,
  CreateCompanyRequest,
  EnvironmentsResponse,
  HealthResponse,
  UpgradePreviewResponse,
  UpgradeResultResponse,
  UpgradeRollbackResponse,
  UpgradeStatusResponse,
} from '@pixel-ai-office/shared'

/** API 回傳錯誤時丟出，message 是後端給的中文說明 */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  /** 後端給的細節（例如升級被擋下時的原因與案件清單） */
  readonly details: unknown
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

/** 所有請求都打同源的 /api，開發時由 Vite proxy 轉到後端（web/vite.config.ts） */
export async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', '連不到後端（npm run dev:server 有開嗎？）')
  }
  const data = (await res.json().catch(() => null)) as unknown
  if (!res.ok) {
    const err = (data as ApiErrorResponse | null)?.error
    throw new ApiError(
      res.status,
      err?.code ?? 'HTTP_ERROR',
      err?.message ?? `請求失敗（HTTP ${res.status}）`,
      err?.details,
    )
  }
  return data as T
}

export function getHealth(): Promise<HealthResponse> {
  return request<HealthResponse>('GET', '/api/health')
}

export async function listCompanies(includeArchived = false): Promise<CompanyRecord[]> {
  const url = includeArchived ? '/api/companies?includeArchived=true' : '/api/companies'
  return (await request<CompanyListResponse>('GET', url)).companies
}

export async function createCompany(body: CreateCompanyRequest): Promise<CompanyRecord> {
  return (await request<CompanyResponse>('POST', '/api/companies', body)).company
}

export async function companyAction(id: string, action: CompanyAction): Promise<CompanyRecord> {
  return (
    await request<CompanyResponse>('POST', `/api/companies/${encodeURIComponent(id)}/${action}`)
  ).company
}

/* ───────── 容器的環境（#103，docs/20_容器環境說明.md） ───────── */

/** 有哪些選用環境、每一組的映像檔建好了沒 */
export function getEnvironments(): Promise<EnvironmentsResponse> {
  return request<EnvironmentsResponse>('GET', '/api/environments')
}

/** 換這家公司的環境（重建容器；工作區與家目錄都保留）。有工作在跑時回 409 */
export async function changeEnvironment(id: string, envs: CompanyEnvId[]): Promise<CompanyRecord> {
  return (
    await request<CompanyResponse>('PUT', `/api/companies/${encodeURIComponent(id)}/environment`, {
      envs,
    })
  ).company
}

/* ───────── 一鍵升級部門分工（#89） ───────── */

export function upgradeStatus(): Promise<UpgradeStatusResponse> {
  return request<UpgradeStatusResponse>('GET', '/api/companies/upgrade-status')
}

export function previewUpgrade(id: string): Promise<UpgradePreviewResponse> {
  return request<UpgradePreviewResponse>(
    'GET',
    `/api/companies/${encodeURIComponent(id)}/upgrade/preview`,
  )
}

export function upgradeCompany(id: string): Promise<UpgradeResultResponse> {
  return request<UpgradeResultResponse>('POST', `/api/companies/${encodeURIComponent(id)}/upgrade`)
}

export function rollbackCompany(id: string): Promise<UpgradeRollbackResponse> {
  return request<UpgradeRollbackResponse>(
    'POST',
    `/api/companies/${encodeURIComponent(id)}/upgrade/rollback`,
  )
}
