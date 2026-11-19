import { quotaWindowLabel } from '@pixel-ai-office/shared'
import type { QuotaLimitStatus, QuotaStatus } from '@pixel-ai-office/shared'

/**
 * 額度條的數字（純函式）。額度來源由後端決定（fake 假額度，或 claude-events 真的額度，見 docs/04），
 * 這裡只負責顯示：條的長度 = 剩下幾 %，暫停線畫在 pauseAtPercent（預設 20%）。
 * 時間一律用台灣時間（Asia/Taipei）顯示。
 */
export type QuotaLevel = 'ok' | 'warn' | 'low' | 'unknown'

/** 顯示用的時區 */
export const QUOTA_TIME_ZONE = 'Asia/Taipei'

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
  /** 例如「剩 63%」「不知道」「已達上限」 */
  text: string
  /** 重置時間（台灣時間字串）；不知道是 null */
  resetsText: string | null
  /** 這個額度是不是觸發暫停的那個 */
  triggered: boolean
  /** SDK 回報的狀態說明（快到上限／已達上限）；沒有是 null */
  statusText: string | null
}

/** 5 小時、每週以外的額度（真的額度才有，例如每週 Opus／Sonnet 額度） */
export interface QuotaExtraRow {
  id: string
  label: string
  remaining: number | null
  text: string
  resetsText: string | null
  statusText: string | null
  level: QuotaLevel
}

export type QuotaSourceKind = 'real' | 'fake' | 'unknown'

export interface QuotaSourceInfo {
  kind: QuotaSourceKind
  /** 實際／假／未知 */
  label: string
  /** 補充說明；沒有是 null */
  note: string | null
  /** 最後更新時間（台灣時間）；沒有是 null */
  updatedText: string | null
}

export const NO_REAL_DATA_TEXT = '還沒有額度資料（跑過一次才會知道）'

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

const timeFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: QUOTA_TIME_ZONE,
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

/** ISO → 台灣時間「M/D HH:mm」；不合法或沒有回 null */
export function formatTaipeiTime(iso: string | null | undefined): string | null {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  const parts = Object.fromEntries(timeFormat.formatToParts(d).map((p) => [p.type, p.value]))
  return `${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`
}

function statusText(status: QuotaLimitStatus | null | undefined): string | null {
  if (status === 'rejected') return '已達上限'
  if (status === 'allowed_warning') return '快到上限'
  return null
}

function round1(n: number): number {
  return Math.round(clampPercent(n) * 10) / 10
}

export function quotaBars(quota: QuotaStatus | null): QuotaBar[] {
  const pauseAt = clampPercent(quota?.pauseAtPercent ?? 20)
  const triggered = new Set(quota?.paused?.windows ?? [])
  const make = (key: 'fiveHour' | 'weekly'): QuotaBar => {
    const w = quota?.snapshot?.[key] ?? null
    const remaining = w ? round1(w.remainingPercent) : null
    const rejected = w?.status === 'rejected'
    return {
      key,
      label: quotaWindowLabel(key),
      remaining,
      fill: remaining ?? 0,
      line: pauseAt,
      level: rejected ? 'low' : quotaLevel(remaining, pauseAt),
      text: rejected ? '已達上限' : remaining === null ? '不知道' : `剩 ${remaining}%`,
      resetsText: formatTaipeiTime(w?.resetsAt),
      triggered: triggered.has(key),
      statusText: statusText(w?.status),
    }
  }
  return [make('fiveHour'), make('weekly')]
}

/** 其他額度（只顯示；% 不拿來暫停，但已達上限會暫停） */
export function quotaExtraRows(quota: QuotaStatus | null): QuotaExtraRow[] {
  const pauseAt = clampPercent(quota?.pauseAtPercent ?? 20)
  return (quota?.snapshot?.others ?? []).map((w) => {
    const remaining = w.remainingPercent === null ? null : round1(w.remainingPercent)
    const rejected = w.status === 'rejected'
    return {
      id: w.id,
      label: quotaWindowLabel(w.id),
      remaining,
      text: rejected ? '已達上限' : remaining === null ? '不知道' : `剩 ${remaining}%`,
      resetsText: formatTaipeiTime(w.resetsAt),
      statusText: statusText(w.status),
      level: rejected ? 'low' : quotaLevel(remaining, pauseAt),
    }
  })
}

/** 額度從哪裡來（實際／假／未知）、最後更新時間、說明 */
export function quotaSourceInfo(quota: QuotaStatus | null): QuotaSourceInfo {
  const snap = quota?.snapshot ?? null
  const source = snap?.source ?? quota?.provider ?? null
  if (source === 'fake') {
    return {
      kind: 'fake',
      label: '假',
      note: '目前是假額度（開發用），不是真的 Claude 額度。',
      updatedText: formatTaipeiTime(snap?.updatedAt),
    }
  }
  if (source === 'claude-events') {
    const hasData =
      !!snap && (snap.fiveHour !== null || snap.weekly !== null || (snap.others ?? []).length > 0)
    if (!hasData) {
      return {
        kind: 'unknown',
        label: '未知',
        note: snap?.lastEventAt
          ? '額度已經過了重置時間，等下一次 claude 工作回報才會知道（不會因此暫停）。'
          : `${NO_REAL_DATA_TEXT}，不會因此暫停。`,
        updatedText: formatTaipeiTime(snap?.lastEventAt),
      }
    }
    return {
      kind: 'real',
      label: '實際',
      note: '真的 Claude 額度：claude 模式工作回報的最新數字（不是即時查詢）。',
      updatedText: formatTaipeiTime(snap?.lastEventAt ?? snap?.updatedAt),
    }
  }
  return { kind: 'unknown', label: '未知', note: '讀不到額度（不會因此暫停）。', updatedText: null }
}

/** 暫停橫幅的說明；沒有暫停回 null */
export function quotaPauseText(quota: QuotaStatus | null): string | null {
  const p = quota?.paused
  if (!p) return null
  const hard = p.hardLimit ?? []
  if (hard.length > 0) {
    return `${hard.map(quotaWindowLabel).join('、')}已達上限，所有 agent 已暫停。重置後按「恢復」才會繼續。`
  }
  const names = p.windows.map((w) => (w === 'fiveHour' ? '5 小時' : '每週')).join('、')
  return `${names || ''}額度剩 ${quota?.pauseAtPercent ?? 20}% 以下，所有 agent 已暫停。額度回升後按「恢復」才會繼續。`
}
