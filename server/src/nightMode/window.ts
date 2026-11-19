/**
 * 夜間時段的計算（docs/12_夜間自動模式說明.md）。
 * 一律用設定的時區（預設 Asia/Taipei）算，不看主機的本地時間；可以跨午夜（例如 23:00～09:00）。
 */

export interface NightWindowConfig {
  /** 「HH:mm」 */
  start: string
  /** 「HH:mm」 */
  end: string
  /** IANA 時區，例如 Asia/Taipei */
  timeZone: string
}

export interface NightWindow {
  start: Date
  end: Date
}

const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

/** 「HH:mm」→ 一天中的第幾分鐘；格式不對回 null */
export function parseClock(text: string): number | null {
  const m = CLOCK_RE.exec(text.trim())
  if (!m) return null
  return Number(m[1]) * 60 + Number(m[2])
}

/** 這個時區認不認得 */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hourCycle: 'h23',
    })
    formatters.set(tz, f)
  }
  return f
}

interface WallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

/** 某個時間點在這個時區的牆上時間 */
export function wallClock(at: Date, tz: string): WallClock {
  const parts: Record<string, number> = {}
  for (const p of formatter(tz).formatToParts(at)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value)
  }
  return {
    year: parts.year ?? 1970,
    month: parts.month ?? 1,
    day: parts.day ?? 1,
    hour: (parts.hour ?? 0) % 24,
    minute: parts.minute ?? 0,
    second: parts.second ?? 0,
  }
}

/** 這個時間點的時區差（毫秒，牆上時間 − UTC） */
function offsetAt(ms: number, tz: string): number {
  const w = wallClock(new Date(ms), tz)
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second)
  return asUtc - Math.floor(ms / 1000) * 1000
}

/** 這個時區某天（可超出月份範圍，會自動進位）的第幾分鐘 → UTC 時間點 */
export function zonedTime(
  year: number,
  month: number,
  day: number,
  minuteOfDay: number,
  tz: string,
): Date {
  const guess = Date.UTC(year, month - 1, day, 0, minuteOfDay)
  const off1 = offsetAt(guess, tz)
  let ms = guess - off1
  const off2 = offsetAt(ms, tz)
  if (off2 !== off1) ms = guess - off2
  return new Date(ms)
}

function minutes(cfg: NightWindowConfig): { s: number; e: number } {
  const s = parseClock(cfg.start)
  const e = parseClock(cfg.end)
  if (s === null || e === null) throw new Error(`夜間時段格式不對：${cfg.start}～${cfg.end}`)
  if (s === e) throw new Error('夜間開始與結束不能是同一個時間')
  return { s, e }
}

/** 某個時區某天開始的夜間（start 在那天） */
function windowStartingOn(base: WallClock, dayOffset: number, cfg: NightWindowConfig): NightWindow {
  const { s, e } = minutes(cfg)
  const start = zonedTime(base.year, base.month, base.day + dayOffset, s, cfg.timeZone)
  const end = zonedTime(
    base.year,
    base.month,
    base.day + dayOffset + (e < s ? 1 : 0),
    e,
    cfg.timeZone,
  )
  return { start, end }
}

/** now 所在的夜間（開始 ≤ now < 結束）；白天回 null */
export function nightWindowAt(now: Date, cfg: NightWindowConfig): NightWindow | null {
  const base = wallClock(now, cfg.timeZone)
  for (const k of [0, -1]) {
    const w = windowStartingOn(base, k, cfg)
    if (w.start.getTime() <= now.getTime() && now.getTime() < w.end.getTime()) return w
  }
  return null
}

export function isNight(now: Date, cfg: NightWindowConfig): boolean {
  return nightWindowAt(now, cfg) !== null
}

/** 下一次夜間開始與下一次夜間結束（都在 now 之後） */
export function nextTransitions(
  now: Date,
  cfg: NightWindowConfig,
): { nextStart: Date; nextEnd: Date } {
  const base = wallClock(now, cfg.timeZone)
  const windows = [-1, 0, 1, 2].map((k) => windowStartingOn(base, k, cfg))
  const t = now.getTime()
  const nextStart = windows.map((w) => w.start).find((d) => d.getTime() > t) as Date
  const nextEnd = windows.map((w) => w.end).find((d) => d.getTime() > t) as Date
  return { nextStart, nextEnd }
}
