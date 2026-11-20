import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import { EventBus } from '../agents/eventBus.ts'
import { ConfigError, loadNightModeSettings, loadServerConfig } from '../config.ts'
import { NightModeController } from '../nightMode/controller.ts'
import { DevClock, registerNightModeRoutes } from '../nightMode/routes.ts'

describe('夜間自動模式設定（PAO_NIGHT_*）', () => {
  it('預設：開、23:00～09:00、Asia/Taipei、開發用時鐘關', () => {
    expect(loadServerConfig({}).nightMode).toEqual({
      enabled: true,
      start: '23:00',
      end: '09:00',
      timeZone: 'Asia/Taipei',
      tickMs: 15_000,
      devClock: false,
      criticalAlerts: 'on',
    })
  })

  it('PAO_CRITICAL_ALERTS：on（預設）／morning，其他值啟動失敗', () => {
    expect(loadNightModeSettings({ PAO_CRITICAL_ALERTS: 'morning' }, true).criticalAlerts).toBe(
      'morning',
    )
    expect(loadNightModeSettings({ PAO_CRITICAL_ALERTS: 'ON' }, true).criticalAlerts).toBe('on')
    expect(() => loadNightModeSettings({ PAO_CRITICAL_ALERTS: 'off' }, true)).toThrow(
      /PAO_CRITICAL_ALERTS/,
    )
  })

  it('覆寫與錯誤', () => {
    expect(
      loadNightModeSettings(
        {
          PAO_NIGHT_MODE_ENABLED: 'false',
          PAO_NIGHT_START: '22:30',
          PAO_NIGHT_END: '07:00',
          PAO_NIGHT_TZ: 'UTC',
        },
        true,
      ),
    ).toMatchObject({ enabled: false, start: '22:30', end: '07:00', timeZone: 'UTC' })
    expect(() => loadNightModeSettings({ PAO_NIGHT_START: '25:00' }, true)).toThrow(ConfigError)
    expect(() =>
      loadNightModeSettings({ PAO_NIGHT_START: '09:00', PAO_NIGHT_END: '09:00' }, true),
    ).toThrow(/不能是同一個時間/)
    expect(() => loadNightModeSettings({ PAO_NIGHT_TZ: 'Mars/Base' }, true)).toThrow(/時區/)
  })

  it('開發用時鐘只能在開發環境開（production 或關掉開發用 API 時拒絕）', () => {
    expect(loadNightModeSettings({ PAO_DEV_CLOCK: 'true' }, true).devClock).toBe(true)
    expect(() =>
      loadNightModeSettings({ PAO_DEV_CLOCK: 'true', NODE_ENV: 'production' }, true),
    ).toThrow(/開發環境/)
    expect(() => loadNightModeSettings({ PAO_DEV_CLOCK: 'true' }, false)).toThrow(/開發環境/)
    expect(() => loadServerConfig({ PAO_DEV_CLOCK: 'true', PAO_DEV_ROUTES: 'false' })).toThrow(
      ConfigError,
    )
  })
})

describe('夜間模式 API', () => {
  async function app(devClock: DevClock | null) {
    const clock = devClock ?? new DevClock()
    const tmp = await mkdtemp(join(tmpdir(), 'pao-night-api-'))
    const night = new NightModeController({
      settings: {
        enabled: true,
        start: '23:00',
        end: '09:00',
        timeZone: 'Asia/Taipei',
        tickMs: 60_000,
        devClock: devClock !== null,
      },
      pauseAtPercent: 20,
      manager: {
        quotaStatus: () => ({ snapshot: null, pauseAtPercent: 20, paused: null }),
        checkQuota: async () => ({ snapshot: null, pauseAtPercent: 20, paused: null }),
        resumeAfterQuota: async () => ({ snapshot: null, pauseAtPercent: 20, paused: null }),
        listRuns: () => [],
      },
      bus: new EventBus(),
      dataDir: tmp,
      webBaseUrl: 'http://127.0.0.1:5999',
      now: () => clock.now(),
    })
    const a = Fastify()
    registerNightModeRoutes(a, { night, devClock })
    return { a, night, tmp }
  }

  it('GET /api/night-mode、/api/night-mode/reports；沒開開發用時鐘就沒有 PUT /api/dev/clock', async () => {
    const { a, tmp } = await app(null)
    const st = await a.inject({ method: 'GET', url: '/api/night-mode' })
    expect(st.statusCode).toBe(200)
    expect(st.json().nightMode).toMatchObject({
      enabled: true,
      start: '23:00',
      end: '09:00',
      timeZone: 'Asia/Taipei',
      devClock: false,
    })
    expect((await a.inject({ method: 'GET', url: '/api/night-mode/reports' })).json()).toEqual({
      reports: [],
    })
    const put = await a.inject({ method: 'PUT', url: '/api/dev/clock', payload: { now: 'x' } })
    expect(put.statusCode).toBe(404)
    await a.close()
    await rm(tmp, { recursive: true, force: true })
  })

  it('開發用時鐘：設到 23:00（台灣）就是夜間', async () => {
    const { a, night, tmp } = await app(new DevClock())
    const res = await a.inject({
      method: 'PUT',
      url: '/api/dev/clock',
      payload: { now: '2026-11-20T15:00:00.000Z' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().nightMode).toMatchObject({
      mode: 'night',
      currentNight: { start: '2026-11-20T15:00:00.000Z', end: '2026-11-21T01:00:00.000Z' },
    })
    const bad = await a.inject({ method: 'PUT', url: '/api/dev/clock', payload: { now: 'x' } })
    expect(bad.statusCode).toBe(400)
    await night.close()
    await a.close()
    await rm(tmp, { recursive: true, force: true })
  })
})
