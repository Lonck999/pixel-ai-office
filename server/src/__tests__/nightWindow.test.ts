import { describe, expect, it } from 'vitest'
import {
  isNight,
  nextTransitions,
  nightWindowAt,
  parseClock,
  zonedTime,
} from '../nightMode/window.ts'

/** 夜間時段（docs/12）：用設定的時區算、可以跨午夜 */

const TPE = { start: '23:00', end: '09:00', timeZone: 'Asia/Taipei' }

describe('夜間時段', () => {
  it('parseClock：HH:mm', () => {
    expect(parseClock('23:00')).toBe(23 * 60)
    expect(parseClock('09:05')).toBe(9 * 60 + 5)
    expect(parseClock('24:00')).toBeNull()
    expect(parseClock('9:00')).toBeNull()
  })

  it('zonedTime：台灣時間（UTC+8、沒有夏令時間）轉 UTC，跨月也會進位', () => {
    expect(zonedTime(2026, 11, 20, 23 * 60, 'Asia/Taipei').toISOString()).toBe(
      '2026-11-20T15:00:00.000Z',
    )
    expect(zonedTime(2026, 11, 31, 9 * 60, 'Asia/Taipei').toISOString()).toBe(
      '2026-12-01T01:00:00.000Z',
    )
  })

  it('台灣時間 22:59 是白天、23:00 開始夜間、08:59 還是夜間、09:00 換回白天', () => {
    expect(isNight(new Date('2026-11-20T14:59:00.000Z'), TPE)).toBe(false) // 22:59
    expect(isNight(new Date('2026-11-20T15:00:00.000Z'), TPE)).toBe(true) // 23:00
    expect(isNight(new Date('2026-11-20T16:30:00.000Z'), TPE)).toBe(true) // 00:30（跨午夜）
    expect(isNight(new Date('2026-11-21T00:59:59.000Z'), TPE)).toBe(true) // 08:59:59
    expect(isNight(new Date('2026-11-21T01:00:00.000Z'), TPE)).toBe(false) // 09:00
    expect(isNight(new Date('2026-11-21T06:00:00.000Z'), TPE)).toBe(false) // 14:00
  })

  it('跨午夜：23:00 之後與隔天 09:00 之前都屬於同一個夜間', () => {
    const before = nightWindowAt(new Date('2026-11-20T15:30:00.000Z'), TPE) // 23:30
    const after = nightWindowAt(new Date('2026-11-20T20:00:00.000Z'), TPE) // 隔天 04:00
    expect(before).toEqual(after)
    expect(before?.start.toISOString()).toBe('2026-11-20T15:00:00.000Z')
    expect(before?.end.toISOString()).toBe('2026-11-21T01:00:00.000Z')
    expect(nightWindowAt(new Date('2026-11-21T03:00:00.000Z'), TPE)).toBeNull()
  })

  it('下一次換時段', () => {
    const day = nextTransitions(new Date('2026-11-20T06:00:00.000Z'), TPE) // 14:00
    expect(day.nextStart.toISOString()).toBe('2026-11-20T15:00:00.000Z')
    expect(day.nextEnd.toISOString()).toBe('2026-11-21T01:00:00.000Z')
    const night = nextTransitions(new Date('2026-11-20T17:00:00.000Z'), TPE) // 01:00
    expect(night.nextEnd.toISOString()).toBe('2026-11-21T01:00:00.000Z')
    expect(night.nextStart.toISOString()).toBe('2026-11-21T15:00:00.000Z')
  })

  it('看設定的時區，不看主機時間：同一個時間點在 UTC 是白天', () => {
    const at = new Date('2026-11-20T15:30:00.000Z') // 台灣 23:30、UTC 15:30
    expect(isNight(at, TPE)).toBe(true)
    expect(isNight(at, { ...TPE, timeZone: 'UTC' })).toBe(false)
    expect(isNight(new Date('2026-11-20T23:30:00.000Z'), { ...TPE, timeZone: 'UTC' })).toBe(true)
  })

  it('不跨午夜的時段（01:00～05:00）也可以', () => {
    const cfg = { start: '01:00', end: '05:00', timeZone: 'Asia/Taipei' }
    expect(isNight(new Date('2026-11-20T16:59:00.000Z'), cfg)).toBe(false) // 00:59
    expect(isNight(new Date('2026-11-20T17:00:00.000Z'), cfg)).toBe(true) // 01:00
    expect(isNight(new Date('2026-11-20T21:00:00.000Z'), cfg)).toBe(false) // 05:00
  })
})
