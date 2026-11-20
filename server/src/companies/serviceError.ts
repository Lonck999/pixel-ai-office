/** 給 API 回應用的錯誤：HTTP 狀態碼＋代碼＋中文訊息 */
export class ServiceError extends Error {
  override name = 'ServiceError'
  readonly statusCode: number
  readonly code: string
  readonly details: unknown
  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message)
    this.statusCode = statusCode
    this.code = code
    this.details = details
  }
}
