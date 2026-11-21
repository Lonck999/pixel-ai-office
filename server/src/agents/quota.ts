import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { QUOTA_LIMIT_STATUSES, quotaWindowIdOf } from '@pixel-ai-office/shared'
import type {
  QuotaExtraWindow,
  QuotaLimitStatus,
  QuotaSnapshot,
  QuotaWindow,
} from '@pixel-ai-office/shared'

/**
 * 額度來源：
 * - FakeQuotaProvider：假的（開發用、可用 API 設定剩幾 %）
 * - ClaudeEventsQuotaProvider：真的，從 claude 模式工作的 rate_limit 事件（SDK rate_limit_event）來，
 *   每個額度記最後一次的狀態並存檔；過了重置時間就當成不知道。見 docs/04「真的額度」
 */
export interface QuotaProvider {
  readonly kind: string
  /** 目前的額度；讀不到回 null（讀不到不暫停，但畫面會顯示「不知道」） */
  get(): Promise<QuotaSnapshot | null>
  /**
   * claude 模式工作回報的 rate_limit 事件（只有真的額度來源會實作）。
   * fake 模式的工作不會呼叫這個（假 agent 的事件不能改真的額度）
   */
  observeRateLimit?(ev: RateLimitObservation): Promise<void>
}

/** runner 的 rate_limit 事件裡跟額度有關的欄位 */
export interface RateLimitObservation {
  status: string
  /** SDK 的 rateLimitType（five_hour、seven_day、seven_day_opus…）；SDK 沒說是 null */
  window: string | null
  /** 0～1 的使用比例 */
  utilization: number | null
  /** 重置時間（Unix 秒） */
  resetsAt: number | null
}

export class FakeQuotaProvider implements QuotaProvider {
  readonly kind = 'fake'
  private fiveHour: number
  private weekly: number
  /** 假的重置時間（ms；null = 不知道）。過了就回到 100%（夜間自動恢復的測試用，docs/12） */
  private fiveHourResetsAt: number | null = null
  private weeklyResetsAt: number | null = null
  private updatedAt: Date
  private readonly now: () => Date

  constructor(
    initial: { fiveHour?: number; weekly?: number } = {},
    now: () => Date = () => new Date(),
  ) {
    this.fiveHour = initial.fiveHour ?? 100
    this.weekly = initial.weekly ?? 100
    this.now = now
    this.updatedAt = now()
  }

  set(values: {
    fiveHour?: number | undefined
    weekly?: number | undefined
    fiveHourResetsAt?: string | null | undefined
    weeklyResetsAt?: string | null | undefined
  }): void {
    if (values.fiveHour !== undefined) this.fiveHour = clampPercent(values.fiveHour)
    if (values.weekly !== undefined) this.weekly = clampPercent(values.weekly)
    if (values.fiveHourResetsAt !== undefined) {
      this.fiveHourResetsAt = values.fiveHourResetsAt ? Date.parse(values.fiveHourResetsAt) : null
    }
    if (values.weeklyResetsAt !== undefined) {
      this.weeklyResetsAt = values.weeklyResetsAt ? Date.parse(values.weeklyResetsAt) : null
    }
    this.updatedAt = this.now()
  }

  async get(): Promise<QuotaSnapshot> {
    const now = this.now().getTime()
    // 過了假的重置時間：回到 100%（跟真的額度一樣，重置後就有額度了）
    if (this.fiveHourResetsAt !== null && this.fiveHourResetsAt <= now) {
      this.fiveHour = 100
      this.fiveHourResetsAt = null
      this.updatedAt = this.now()
    }
    if (this.weeklyResetsAt !== null && this.weeklyResetsAt <= now) {
      this.weekly = 100
      this.weeklyResetsAt = null
      this.updatedAt = this.now()
    }
    return {
      source: 'fake',
      fiveHour: { remainingPercent: this.fiveHour, resetsAt: isoOfMs(this.fiveHourResetsAt) },
      weekly: { remainingPercent: this.weekly, resetsAt: isoOfMs(this.weeklyResetsAt) },
      updatedAt: this.updatedAt.toISOString(),
    }
  }
}

function isoOfMs(ms: number | null): string | null {
  return ms === null || !Number.isFinite(ms) ? null : new Date(ms).toISOString()
}

/* ───────── 真的額度：claude 模式的 rate_limit 事件 ───────── */

const storedWindowSchema = z
  .object({
    id: z.string().max(60),
    status: z.enum(QUOTA_LIMIT_STATUSES).nullable(),
    /** 0～1 的使用比例；不知道是 null */
    utilization: z.number().min(0).nullable(),
    /** 重置時間（Unix 秒）；不知道是 null */
    resetsAt: z.number().nullable(),
    updatedAt: z.iso.datetime(),
  })
  .strict()
type StoredWindow = z.infer<typeof storedWindowSchema>

export const claudeQuotaFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    windows: z.record(z.string(), storedWindowSchema),
    lastEventAt: z.iso.datetime().nullable(),
  })
  .strict()
export type ClaudeQuotaFile = z.infer<typeof claudeQuotaFileSchema>

/** 沒有重置時間的資料最多留多久（毫秒）：5 小時，避免一直用很舊的資料暫停 */
export const NO_RESET_TTL_MS = 5 * 60 * 60 * 1000

export interface ClaudeEventsQuotaOptions {
  /** 存檔位置（通常是 <資料目錄>/agent-runtime/quota-claude.json） */
  file: string
  now?: () => Date
  onWarn?: (message: string) => void
  noResetTtlMs?: number
}

export function claudeQuotaFile(dataDir: string): string {
  return join(dataDir, 'agent-runtime', 'quota-claude.json')
}

/** 使用比例 → 剩下幾 %（四捨五入到 0.1） */
export function remainingFromUtilization(utilization: number): number {
  return Math.round(clampPercent((1 - utilization) * 100) * 10) / 10
}

function normalizeStatus(status: string): QuotaLimitStatus | null {
  return (QUOTA_LIMIT_STATUSES as readonly string[]).includes(status)
    ? (status as QuotaLimitStatus)
    : null
}

export class ClaudeEventsQuotaProvider implements QuotaProvider {
  readonly kind = 'claude-events'
  private data: ClaudeQuotaFile = { schemaVersion: 1, windows: {}, lastEventAt: null }
  private readonly o: Required<ClaudeEventsQuotaOptions>
  private writing: Promise<void> = Promise.resolve()
  /** 還沒有資料時 snapshot 的 updatedAt（固定值，不然每次查都會變、一直發 quota.updated） */
  private readonly createdAt: string

  constructor(options: ClaudeEventsQuotaOptions) {
    this.o = {
      now: () => new Date(),
      onWarn: () => {},
      noResetTtlMs: NO_RESET_TTL_MS,
      ...options,
    }
    this.createdAt = this.o.now().toISOString()
  }

  /** 讀存檔；沒有檔案就是「還沒有額度資料」，壞檔改名備份後從空的開始 */
  async load(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.o.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
    let json: unknown
    try {
      json = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch {
      json = null
    }
    const parsed = claudeQuotaFileSchema.safeParse(json)
    if (!parsed.success) {
      const backup = `${this.o.file}.broken-${Date.now()}`
      await rename(this.o.file, backup)
      this.o.onWarn(`額度存檔格式不對，已改名成 ${backup}，從「還沒有額度資料」開始`)
      return
    }
    this.data = parsed.data
  }

  /** 收到 claude 模式的 rate_limit 事件：更新那個額度的最新狀態並存檔 */
  async observeRateLimit(ev: RateLimitObservation): Promise<void> {
    const now = this.o.now()
    this.expire(now)
    const id = quotaWindowIdOf(ev.window)
    const prev = this.data.windows[id]
    const resetsAt = ev.resetsAt ?? prev?.resetsAt ?? null
    // 這次沒給使用比例：同一個重置週期就沿用上次的比例
    const samePeriod = prev !== undefined && (ev.resetsAt === null || ev.resetsAt === prev.resetsAt)
    const utilization =
      ev.utilization !== null ? Math.max(0, ev.utilization) : samePeriod ? prev.utilization : null
    this.data.windows[id] = {
      id,
      status: normalizeStatus(ev.status),
      utilization,
      resetsAt,
      updatedAt: now.toISOString(),
    }
    this.data.lastEventAt = now.toISOString()
    await this.save()
  }

  async get(): Promise<QuotaSnapshot> {
    const now = this.o.now()
    if (this.expire(now)) await this.save()
    const main = (id: 'fiveHour' | 'weekly'): QuotaWindow | null => {
      const w = this.data.windows[id]
      if (!w) return null
      const remaining =
        w.utilization !== null
          ? remainingFromUtilization(w.utilization)
          : w.status === 'rejected'
            ? 0
            : null
      if (remaining === null) return null
      return {
        remainingPercent: remaining,
        resetsAt: isoOfUnix(w.resetsAt),
        status: w.status,
        updatedAt: w.updatedAt,
      }
    }
    const others: QuotaExtraWindow[] = Object.values(this.data.windows)
      .filter((w) => w.id !== 'fiveHour' && w.id !== 'weekly')
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((w) => ({
        id: w.id,
        remainingPercent: w.utilization !== null ? remainingFromUtilization(w.utilization) : null,
        resetsAt: isoOfUnix(w.resetsAt),
        status: w.status,
        updatedAt: w.updatedAt,
      }))
    return {
      source: 'claude-events',
      fiveHour: main('fiveHour'),
      weekly: main('weekly'),
      others,
      lastEventAt: this.data.lastEventAt,
      updatedAt: this.data.lastEventAt ?? this.createdAt,
    }
  }

  /** 過了重置時間（或沒有重置時間且太舊）的額度拿掉，當成不知道；有拿掉回 true */
  private expire(now: Date): boolean {
    let changed = false
    for (const [id, w] of Object.entries(this.data.windows)) {
      if (isExpired(w, now, this.o.noResetTtlMs)) {
        delete this.data.windows[id]
        changed = true
      }
    }
    return changed
  }

  private save(): Promise<void> {
    const snapshot = JSON.stringify(this.data, null, 2)
    this.writing = this.writing
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(this.o.file), { recursive: true })
        const tmp = `${this.o.file}.tmp-${process.pid}`
        await writeFile(tmp, `${snapshot}\n`, 'utf8')
        await rename(tmp, this.o.file)
      })
    return this.writing
  }
}

export function isExpired(w: StoredWindow, now: Date, noResetTtlMs = NO_RESET_TTL_MS): boolean {
  if (w.resetsAt !== null) return w.resetsAt * 1000 <= now.getTime()
  return Date.parse(w.updatedAt) + noResetTtlMs <= now.getTime()
}

function isoOfUnix(sec: number | null): string | null {
  if (sec === null || !Number.isFinite(sec)) return null
  const d = new Date(sec * 1000)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

function clampPercent(n: number): number {
  return Math.min(100, Math.max(0, n))
}

export interface QuotaProblems {
  /** 剩 ≤ 暫停線（或已達上限）的 5 小時／每週額度 */
  windows: Array<'fiveHour' | 'weekly'>
  /** status=rejected 的額度 id（任何額度；硬上限，不管 % 都暫停） */
  hardLimit: string[]
}

export interface QuotaRuleOptions {
  /**
   * 夜間規則（docs/12_夜間自動模式說明.md）：5 小時額度不看暫停線，
   * 只有已達上限（status=rejected）或剩 0% 才算問題；每週額度照樣看 pauseAtPercent
   */
  fiveHourHardOnly?: boolean
  /**
   * 每週額度另外的暫停線（剩下幾 % 以下暫停）；不給 = 跟 pauseAtPercent 一樣。
   * PAO_QUOTA_WEEKLY_PAUSE_PERCENT：使用者同意某次試跑每週額度用到超過 80% 也繼續時用（0 = 只有用完或 rejected 才停）
   */
  weeklyPausePercent?: number | null
}

/**
 * 要不要暫停：5 小時或每週剩 ≤ pauseAtPercent，或任何額度 status=rejected。
 * 夜間規則（fiveHourHardOnly）時 5 小時額度只有用完才算
 */
export function quotaProblems(
  snapshot: QuotaSnapshot | null,
  pauseAtPercent: number,
  options: QuotaRuleOptions = {},
): QuotaProblems {
  const out: QuotaProblems = { windows: [], hardLimit: [] }
  if (!snapshot) return out
  for (const key of ['fiveHour', 'weekly'] as const) {
    const w = snapshot[key]
    if (!w) continue
    if (w.status === 'rejected') out.hardLimit.push(key)
    const line =
      key === 'fiveHour'
        ? options.fiveHourHardOnly
          ? 0
          : pauseAtPercent
        : (options.weeklyPausePercent ?? pauseAtPercent)
    if (w.remainingPercent <= line || w.status === 'rejected') out.windows.push(key)
  }
  for (const w of snapshot.others ?? []) {
    if (w.status === 'rejected') out.hardLimit.push(w.id)
  }
  return out
}

export function hasQuotaProblem(p: QuotaProblems): boolean {
  return p.windows.length > 0 || p.hardLimit.length > 0
}

/** 哪些額度已經到暫停線（剩下 ≤ pauseAtPercent，或已達上限）；空陣列表示 5 小時與每週都沒問題 */
export function lowWindows(
  snapshot: QuotaSnapshot | null,
  pauseAtPercent: number,
): Array<'fiveHour' | 'weekly'> {
  return quotaProblems(snapshot, pauseAtPercent).windows
}
