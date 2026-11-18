import type {
  ApiErrorResponse,
  CompanyAction,
  CompanyListResponse,
  CompanyRecord,
  CompanyResponse,
  CreateCompanyRequest,
  HealthResponse,
} from '@pixel-ai-office/shared'

/** API 回傳錯誤時丟出，message 是後端給的中文說明 */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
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
