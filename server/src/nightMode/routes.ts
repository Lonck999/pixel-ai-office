import type { FastifyInstance } from 'fastify'
import { setDevClockRequestSchema } from '@pixel-ai-office/shared'
import type { MorningReportListResponse, NightModeStatusResponse } from '@pixel-ai-office/shared'
import { ServiceError } from '../companies/companyService.ts'
import type { NightModeController } from './controller.ts'

/**
 * 開發用時鐘（PAO_DEV_CLOCK=true 才用）：平台時間 = 真的時間 + 位移。
 * 用來在不等真的一整晚的情況下模擬 22:59→23:00→09:00（docs/12「怎麼測」）
 */
export class DevClock {
  private offsetMs = 0

  now(): Date {
    return new Date(Date.now() + this.offsetMs)
  }

  set(at: Date): void {
    this.offsetMs = at.getTime() - Date.now()
  }
}

export interface NightModeRoutesOptions {
  night: NightModeController
  /** 有給才註冊 PUT /api/dev/clock（只有 PAO_DEV_CLOCK=true） */
  devClock?: DevClock | null
  /** 改了時鐘之後要做的事（例如查一次額度） */
  afterClockChange?: () => Promise<void>
}

export function registerNightModeRoutes(
  app: FastifyInstance,
  options: NightModeRoutesOptions,
): void {
  const { night } = options

  app.get('/api/night-mode', async (): Promise<NightModeStatusResponse> => ({
    nightMode: night.status(),
  }))

  app.get('/api/night-mode/reports', async (): Promise<MorningReportListResponse> => ({
    reports: night.reports(),
  }))

  const clock = options.devClock
  if (!clock) return

  // ───────── 開發用（PAO_DEV_CLOCK=true） ─────────

  app.put('/api/dev/clock', async (request): Promise<NightModeStatusResponse> => {
    const parsed = setDevClockRequestSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      throw new ServiceError(
        400,
        'INVALID_REQUEST',
        '時間要是 ISO 格式（例如 2026-11-20T14:59:00.000Z）',
        parsed.error.issues,
      )
    }
    clock.set(new Date(parsed.data.now))
    await options.afterClockChange?.()
    await night.tick()
    return { nightMode: night.status() }
  })

  app.post('/api/dev/night-mode/tick', async (): Promise<NightModeStatusResponse> => {
    await night.tick()
    return { nightMode: night.status() }
  })
}
