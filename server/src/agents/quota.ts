import type { QuotaSnapshot } from '@pixel-ai-office/shared'

/**
 * 額度來源。目前只有假的（FakeQuotaProvider，開發用、可用 API 設定剩幾 %）。
 * 真的額度怎麼讀見 docs/04_agent執行層說明.md「之後怎麼讀真的額度」，還沒實作。
 */
export interface QuotaProvider {
  readonly kind: string
  /** 目前的額度；讀不到回 null（讀不到不暫停，但畫面會顯示「不知道」） */
  get(): Promise<QuotaSnapshot | null>
}

export class FakeQuotaProvider implements QuotaProvider {
  readonly kind = 'fake'
  private fiveHour: number
  private weekly: number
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

  set(values: { fiveHour?: number | undefined; weekly?: number | undefined }): void {
    if (values.fiveHour !== undefined) this.fiveHour = clampPercent(values.fiveHour)
    if (values.weekly !== undefined) this.weekly = clampPercent(values.weekly)
    this.updatedAt = this.now()
  }

  async get(): Promise<QuotaSnapshot> {
    return {
      source: 'fake',
      fiveHour: { remainingPercent: this.fiveHour, resetsAt: null },
      weekly: { remainingPercent: this.weekly, resetsAt: null },
      updatedAt: this.updatedAt.toISOString(),
    }
  }
}

function clampPercent(n: number): number {
  return Math.min(100, Math.max(0, n))
}

/** 哪些額度已經到暫停線（剩下 ≤ pauseAtPercent）；空陣列表示沒問題 */
export function lowWindows(
  snapshot: QuotaSnapshot | null,
  pauseAtPercent: number,
): Array<'fiveHour' | 'weekly'> {
  if (!snapshot) return []
  const out: Array<'fiveHour' | 'weekly'> = []
  if (snapshot.fiveHour && snapshot.fiveHour.remainingPercent <= pauseAtPercent)
    out.push('fiveHour')
  if (snapshot.weekly && snapshot.weekly.remainingPercent <= pauseAtPercent) out.push('weekly')
  return out
}
