import type { QuotaStatus } from '@pixel-ai-office/shared'

/**
 * 額度條的數字（純函式）。額度來源由後端決定（目前只有假額度，見 docs/04），這裡只負責顯示：
 * 條的長度 = 剩下幾 %，暫停線畫在 pauseAtPercent（預設 20%）。
 */
export type QuotaLevel = 'ok' | 'warn' | 'low' | 'unknown'

export interface QuotaBar {
  key: 'fiveHour' | 'weekly'
  label: string
  /** 剩下幾 %（0～100，已夾在範圍內）；不知道是 null */
  remaining: number | null
  /** 條的寬度（%） */
  fill: number
  /** 暫停線的位置（%） */
  line: number
  level: QuotaLevel
  /** 例如「剩 63%」「不知道」 */
  text: string
  /** 重置時間（本地時間字串）；不知道是 null */
  resetsText: string | null
  /** 這個額度是不是觸發暫停的那個 */
  triggered: boolean
}

/** 離暫停線多近算「快到了」（百分點） */
export const WARN_MARGIN = 15

export function clampPercent(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.min(100, Math.max(0, n))
}

export function quotaLevel(remaining: number | null, pauseAt: number): QuotaLevel {
  if (remaining === null) return 'unknown'
  if (remaining <= pauseAt) return 'low'
  if (remaining <= pauseAt + WARN_MARGIN) return 'warn'
  return 'ok'
}

function formatReset(iso: string | null | undefined): string | null {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function quotaBars(quota: QuotaStatus | null): QuotaBar[] {
  const pauseAt = clampPercent(quota?.pauseAtPercent ?? 20)
  const triggered = new Set(quota?.paused?.windows ?? [])
  const make = (key: 'fiveHour' | 'weekly', label: string): QuotaBar => {
    const w = quota?.snapshot?.[key] ?? null
    const remaining = w ? Math.round(clampPercent(w.remainingPercent) * 10) / 10 : null
    return {
      key,
      label,
      remaining,
      fill: remaining ?? 0,
      line: pauseAt,
      level: quotaLevel(remaining, pauseAt),
      text: remaining === null ? '不知道' : `剩 ${remaining}%`,
      resetsText: formatReset(w?.resetsAt),
      triggered: triggered.has(key),
    }
  }
  return [make('fiveHour', '5 小時額度'), make('weekly', '每週額度')]
}

/** 暫停橫幅的說明；沒有暫停回 null */
export function quotaPauseText(quota: QuotaStatus | null): string | null {
  const p = quota?.paused
  if (!p) return null
  const names = p.windows.map((w) => (w === 'fiveHour' ? '5 小時' : '每週')).join('、')
  return `${names || ''}額度剩 ${quota?.pauseAtPercent ?? 20}% 以下，所有 agent 已暫停。額度回升後按「恢復」才會繼續。`
}
