import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import type { QuotaStatus } from '@pixel-ai-office/shared'
import QuotaPanel from '../components/building/QuotaPanel.vue'
import {
  NO_REAL_DATA_TEXT,
  formatTaipeiTime,
  quotaBars,
  quotaExtraRows,
  quotaPauseText,
  quotaSourceInfo,
} from '../building/quota'

// 真的額度（claude-events）在大樓總覽的額度條：來源、重置時間（台灣時間）、最後更新、其他額度、硬上限

const AT = '2026-11-19T04:00:00.000Z'
/** 2026-11-19 實測：每週用了 88%，1795082400 = 2026-11-19 18:00 台灣時間 */
const WEEKLY_RESET = new Date(1795082400 * 1000).toISOString()

function real(over: Partial<QuotaStatus> = {}): QuotaStatus {
  return {
    provider: 'claude-events',
    snapshot: {
      source: 'claude-events',
      fiveHour: {
        remainingPercent: 70,
        resetsAt: '2026-11-19T06:33:20.000Z',
        status: 'allowed',
        updatedAt: AT,
      },
      weekly: {
        remainingPercent: 12,
        resetsAt: WEEKLY_RESET,
        status: 'allowed_warning',
        updatedAt: AT,
      },
      others: [
        {
          id: 'seven_day_sonnet',
          remainingPercent: 50,
          resetsAt: WEEKLY_RESET,
          status: 'allowed',
          updatedAt: AT,
        },
      ],
      lastEventAt: AT,
      updatedAt: AT,
    },
    pauseAtPercent: 20,
    paused: null,
    ...over,
  }
}

const NO_DATA: QuotaStatus = {
  provider: 'claude-events',
  snapshot: {
    source: 'claude-events',
    fiveHour: null,
    weekly: null,
    others: [],
    lastEventAt: null,
    updatedAt: AT,
  },
  pauseAtPercent: 20,
  paused: null,
}

describe('額度顯示（純函式）', () => {
  it('時間一律換成台灣時間', () => {
    expect(formatTaipeiTime(WEEKLY_RESET)).toBe('11/19 18:00')
    expect(formatTaipeiTime('2026-12-31T16:05:00.000Z')).toBe('1/1 00:05')
    expect(formatTaipeiTime(null)).toBeNull()
    expect(formatTaipeiTime('不是時間')).toBeNull()
  })

  it('來源：實際／假／未知；沒有資料顯示「還沒有額度資料（跑過一次才會知道）」', () => {
    expect(quotaSourceInfo(real())).toMatchObject({
      kind: 'real',
      label: '實際',
      updatedText: '11/19 12:00',
    })
    expect(quotaSourceInfo(NO_DATA)).toMatchObject({ kind: 'unknown', label: '未知' })
    expect(quotaSourceInfo(NO_DATA).note).toContain(NO_REAL_DATA_TEXT)
    // 有過資料但都過了重置時間
    const expired = { ...NO_DATA, snapshot: { ...NO_DATA.snapshot!, lastEventAt: AT } }
    expect(quotaSourceInfo(expired).note).toContain('過了重置時間')
    expect(quotaSourceInfo(null)).toMatchObject({
      label: '未知',
      note: '讀不到額度（不會因此暫停）。',
    })
    expect(
      quotaSourceInfo({
        pauseAtPercent: 20,
        paused: null,
        snapshot: { source: 'fake', fiveHour: null, weekly: null, updatedAt: AT },
      }).label,
    ).toBe('假')
  })

  it('額度條帶狀態（快到上限／已達上限）；其他額度另外列', () => {
    const [five, week] = quotaBars(real())
    expect(five).toMatchObject({
      text: '剩 70%',
      level: 'ok',
      statusText: null,
      resetsText: '11/19 14:33',
    })
    expect(week).toMatchObject({
      text: '剩 12%',
      level: 'low',
      statusText: '快到上限',
      resetsText: '11/19 18:00',
    })
    expect(quotaExtraRows(real())).toEqual([
      {
        id: 'seven_day_sonnet',
        label: '每週 Sonnet 額度',
        remaining: 50,
        text: '剩 50%',
        resetsText: '11/19 18:00',
        statusText: null,
        level: 'ok',
      },
    ])
    const rejected = real()
    rejected.snapshot!.fiveHour = {
      remainingPercent: 0,
      resetsAt: null,
      status: 'rejected',
      updatedAt: AT,
    }
    expect(quotaBars(rejected)[0]).toMatchObject({ text: '已達上限', level: 'low' })
  })

  it('硬上限暫停的橫幅文字', () => {
    const q = real({
      paused: {
        reason: 'x',
        windows: [],
        hardLimit: ['seven_day_opus'],
        at: AT,
        snapshot: real().snapshot!,
        interruptedRunIds: [],
      },
    })
    expect(quotaPauseText(q)).toContain('每週 Opus 額度已達上限')
  })
})

describe('QuotaPanel（大樓總覽的額度條）', () => {
  it('真的額度：來源「實際」、最後更新、每週剩 12% 與重置時間、其他額度', () => {
    const w = mount(QuotaPanel, {
      props: { quota: real(), slots: null, resuming: false, resumeError: null },
    })
    expect(w.find('[data-testid="quota-source"]').text()).toContain('實際')
    expect(w.find('[data-testid="quota-source"]').text()).toContain('最後更新 11/19 12:00')
    const weekly = w.find('[data-quota="weekly"]').text()
    expect(weekly).toContain('剩 12%')
    expect(weekly).toContain('快到上限')
    expect(weekly).toContain('11/19 18:00 重置（台灣時間）')
    expect(w.find('[data-testid="quota-extras"]').text()).toContain('每週 Sonnet 額度')
  })

  it('還沒有資料：來源「未知」與說明，兩條都是不知道', () => {
    const w = mount(QuotaPanel, {
      props: { quota: NO_DATA, slots: null, resuming: false, resumeError: null },
    })
    expect(w.find('[data-testid="quota-source"]').text()).toContain('未知')
    expect(w.find('[data-testid="quota-note"]').text()).toContain(NO_REAL_DATA_TEXT)
    expect(w.find('[data-quota="fiveHour"]').text()).toContain('不知道')
    expect(w.find('[data-testid="quota-extras"]').exists()).toBe(false)
  })

  it('已達上限暫停：橫幅標題寫「額度已達上限」', () => {
    const w = mount(QuotaPanel, {
      props: {
        quota: real({
          paused: {
            reason: 'x',
            windows: ['weekly'],
            hardLimit: ['weekly'],
            at: AT,
            snapshot: real().snapshot!,
            interruptedRunIds: [],
          },
        }),
        slots: { used: 0, max: 3, queued: 1 },
        resuming: false,
        resumeError: null,
      },
    })
    const banner = w.find('[data-testid="quota-banner"]').text()
    expect(banner).toContain('額度已達上限，已全部暫停')
    expect(banner).toContain('每週額度已達上限')
  })
})
