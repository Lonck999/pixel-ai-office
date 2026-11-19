import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { MorningReport, NightModeStatus } from '@pixel-ai-office/shared'
import NightModePanel from '../components/NightModePanel.vue'
import { nightModeView } from '../building/nightMode'
import { quotaBars, quotaPauseText, quotaPauseTitle } from '../building/quota'

/** 夜間自動模式的狀態與晨報（docs/12）；時間顯示台灣時間 */

const DAY: NightModeStatus = {
  enabled: true,
  mode: 'day',
  timeZone: 'Asia/Taipei',
  start: '23:00',
  end: '09:00',
  now: '2026-11-20T06:00:00.000Z',
  nextStart: '2026-11-20T15:00:00.000Z',
  nextEnd: '2026-11-21T01:00:00.000Z',
  currentNight: null,
  scheduledResume: null,
  noAutoResume: null,
  queuedCount: 0,
  lastReport: null,
  devClock: false,
}

const NIGHT_PAUSED: NightModeStatus = {
  ...DAY,
  mode: 'night',
  now: '2026-11-20T17:30:00.000Z',
  currentNight: { start: '2026-11-20T15:00:00.000Z', end: '2026-11-21T01:00:00.000Z' },
  scheduledResume: {
    at: '2026-11-20T19:01:00.000Z',
    pauseAt: '2026-11-20T17:00:00.000Z',
    basis: 'resetsAt',
    resetsAt: '2026-11-20T19:00:00.000Z',
    createdAt: '2026-11-20T17:00:00.000Z',
  },
  queuedCount: 2,
}

const REPORT: MorningReport = {
  id: 'mr-1',
  night: { start: '2026-11-20T15:00:00.000Z', end: '2026-11-21T01:00:00.000Z' },
  createdAt: '2026-11-21T01:00:00.000Z',
  runs: { total: 4, succeeded: 3, failed: 1, cancelled: 0, waitingUser: 0, stillRunning: 0 },
  usage: { inputTokens: 4000, outputTokens: 800, costUsd: 0 },
  companies: [],
  events: [],
  waiting: [
    {
      kind: 'question',
      id: 'q-1',
      companyId: 'acme',
      companyName: '公司 acme',
      caseId: 'case-1',
      caseTitle: '記帳',
      text: '這個功能給誰用？',
      url: 'http://127.0.0.1:5180/cases?company=acme&case=case-1',
    },
  ],
  queued: [],
  errors: [],
  text: '☀️ 晨報：11/20 23:00～11/21 09:00（台灣時間）夜間自動模式',
  telegram: { status: 'disabled', error: null },
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>

function route(status: NightModeStatus | null, reports: MorningReport[] = []) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input)
    if (url === '/api/night-mode' && status) return json({ nightMode: status })
    if (url === '/api/night-mode/reports') return json({ reports })
    return json({ error: { code: 'NOT_FOUND', message: '沒有' } }, 404)
  })
}

beforeEach(() => {
  fetchMock = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('nightModeView', () => {
  it('白天：下一次夜間開始時間（台灣時間）', () => {
    const v = nightModeView(DAY)
    expect(v).toMatchObject({
      label: '白天',
      night: false,
      windowText: '每天 23:00～09:00（Asia/Taipei）',
      nextText: '下一次夜間：11/20 23:00（台灣時間）開始',
      resumeText: null,
    })
  })

  it('夜間暫停中：自動恢復時間與排著的通知', () => {
    const v = nightModeView(NIGHT_PAUSED)
    expect(v).toMatchObject({
      label: '夜間自動',
      night: true,
      nextText: '夜間到 11/21 09:00（台灣時間）',
      resumeText: '自動恢復：11/21 03:01（台灣時間）',
      queuedText: '晚上排著的通知 2 則（09:00 晨報一起送）',
    })
    expect(v?.rulesText).toContain('5 小時額度不設暫停線')
  })
})

describe('NightModePanel', () => {
  it('完整版：顯示模式、自動恢復時間與晨報', async () => {
    route(NIGHT_PAUSED, [REPORT])
    const w = mount(NightModePanel)
    await flushPromises()
    expect(w.get('[data-test="night-mode-label"]').text()).toContain('夜間自動')
    expect(w.get('[data-test="night-mode-resume"]').text()).toBe(
      '自動恢復：11/21 03:01（台灣時間）',
    )
    expect(w.get('[data-report="mr-1"]').text()).toContain('晨報')
    expect(w.get('[data-report="mr-1"]').text()).toContain('Telegram 沒開（只在網頁）')
    expect(w.get('[data-report="mr-1"] a').attributes('href')).toBe(
      '/cases?company=acme&case=case-1',
    )
    w.unmount()
  })

  it('沒有晨報、後端沒有夜間模式 API 時不擋畫面', async () => {
    route(DAY)
    const w = mount(NightModePanel)
    await flushPromises()
    expect(w.find('[data-test="no-reports"]').exists()).toBe(true)
    w.unmount()
    route(null)
    const w2 = mount(NightModePanel)
    await flushPromises()
    expect(w2.find('[data-test="night-mode"]').exists()).toBe(false)
    w2.unmount()
  })
})

describe('額度條與暫停橫幅（夜間規則）', () => {
  const pausedAt = '2026-11-20T17:00:00.000Z'
  const quota = {
    provider: 'fake',
    snapshot: {
      source: 'fake',
      fiveHour: { remainingPercent: 0, resetsAt: '2026-11-20T19:00:00.000Z' },
      weekly: { remainingPercent: 90, resetsAt: null },
      updatedAt: pausedAt,
    },
    pauseAtPercent: 20,
    paused: {
      reason: '5 小時額度已用完',
      windows: ['fiveHour' as const],
      hardLimit: [],
      at: pausedAt,
      snapshot: {
        source: 'fake',
        fiveHour: { remainingPercent: 0, resetsAt: null },
        weekly: { remainingPercent: 90, resetsAt: null },
        updatedAt: pausedAt,
      },
      interruptedRunIds: [],
    },
    nightRules: true,
  }

  it('夜間：5 小時額度沒有暫停線、橫幅寫「已用完、重置後自動恢復」；白天照舊', () => {
    const [five, week] = quotaBars(quota)
    expect(five).toMatchObject({ line: 0, lineText: '夜間：用完才停（沒有暫停線）' })
    expect(week).toMatchObject({ line: 20, lineText: '20% 以下全部暫停' })
    expect(quotaPauseTitle(quota)).toBe('5 小時額度已用完，已全部暫停')
    expect(quotaPauseText(quota)).toContain('夜間會在重置後自動恢復')
    const day = { ...quota, nightRules: false }
    expect(quotaBars(day)[0]).toMatchObject({ line: 20 })
    expect(quotaPauseTitle(day)).toBe('額度不足，已全部暫停')
    expect(quotaPauseText(day)).toContain('5 小時額度剩 20% 以下')
  })
})
