import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type {
  PlatformEvent,
  PlatformSettings,
  UsageGroup,
  UsageResponse,
  UsageRow,
  UsageTotals,
} from '@pixel-ai-office/shared'
import { USAGE_GROUPS } from '@pixel-ai-office/shared'
import { ServiceError } from '../companies/companyService.ts'
import { WriteQueue } from './fsUtil.ts'

/**
 * 用量與費用（#69）：收 runner 送的 `usage` 事件（token：輸入、輸出、快取讀取、快取寫入）與
 * `session.finished`（花了多久），存成一筆一筆的紀錄，依工作／agent／部門／案件／公司／日期加總。
 *
 * - 金額一律是**估算**（價格表可設定，見 platformSettings.ts）；訂閱模式只顯示用量、不顯示金額
 * - 存檔：<資料目錄>/usage/usage.ndjson（只增不改；同一次工作同一個事件只記一次）
 * - 工作紀錄保留天數**不會**刪用量紀錄（費用要看得到歷史）
 */

interface UsageEntry {
  kind: 'usage'
  runId: string
  attempt: number
  seq: number
  at: string
  companyId: string
  departmentId: string
  agentId: string
  model: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  costUsd: number
}
interface DurationEntry {
  kind: 'duration'
  runId: string
  attempt: number
  at: string
  companyId: string
  departmentId: string
  agentId: string
  durationMs: number
  outcome: string
}
type LedgerEntry = UsageEntry | DurationEntry

export interface UsageQuery {
  groupBy?: string
  companyId?: string
  caseId?: string
  departmentId?: string
  from?: string
  to?: string
}

export interface UsageLedgerOptions {
  dataDir: string
  /** 這次工作是第幾次執行（暫停後恢復會再跑；用來避免重複記） */
  attemptOf: (runId: string) => number
  /** 這次工作屬於哪個案件（流程引擎派的才有） */
  caseOf?: (runId: string) => { caseId: string; caseTitle: string } | null
  companyName?: (companyId: string) => string | null
  settings: () => PlatformSettings
  timeZone?: string
  onWarn?: (message: string) => void
}

const DAY = /^\d{4}-\d{2}-\d{2}$/

export function priceFor(pricing: PlatformSettings['pricing'], model: string | null) {
  const m = model ?? ''
  const exact = pricing.models[m]
  if (exact) return { model: m, price: exact }
  // 模型名稱前綴（例如 claude-sonnet-5-5 對到 claude-sonnet-5-5-20261001）：取最長的
  const key = Object.keys(pricing.models)
    .filter((k) => m.startsWith(k))
    .sort((a, b) => b.length - a.length)[0]
  const k = key ?? pricing.defaultModel
  return {
    model: k,
    price: pricing.models[k] ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
}

export function estimateCostUsd(
  pricing: PlatformSettings['pricing'],
  e: Pick<
    UsageEntry,
    'model' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheCreationTokens'
  >,
): number {
  const { price } = priceFor(pricing, e.model)
  return (
    (e.inputTokens * price.input +
      e.outputTokens * price.output +
      e.cacheReadTokens * price.cacheRead +
      e.cacheCreationTokens * price.cacheWrite) /
    1_000_000
  )
}

function emptyTotals(): Omit<UsageTotals, 'runs'> & { runIds: Set<string> } {
  return {
    runIds: new Set(),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    durationMs: 0,
    reportedCostUsd: 0,
    estimatedCostUsd: 0,
  }
}

export class UsageLedger {
  readonly file: string
  private readonly o: UsageLedgerOptions
  private readonly entries: LedgerEntry[] = []
  private readonly seen = new Set<string>()
  /** runId|attempt → 模型（session.started 帶的） */
  private readonly models = new Map<string, string | null>()
  private readonly writes: WriteQueue
  private readonly dayFmt: Intl.DateTimeFormat

  constructor(o: UsageLedgerOptions) {
    this.o = o
    this.file = join(o.dataDir, 'usage', 'usage.ndjson')
    this.writes = new WriteQueue((err) => o.onWarn?.(`寫入用量紀錄失敗：${String(err)}`))
    this.dayFmt = new Intl.DateTimeFormat('sv-SE', {
      timeZone: o.timeZone ?? 'Asia/Taipei',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
  }

  async init(): Promise<void> {
    let text = ''
    try {
      text = await readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const e = JSON.parse(line) as LedgerEntry
        const k = this.keyOf(e)
        if (this.seen.has(k)) continue
        this.seen.add(k)
        this.entries.push(e)
      } catch {
        this.o.onWarn?.('用量紀錄有一行看不懂，略過')
      }
    }
  }

  async flush(): Promise<void> {
    await this.writes.flush()
  }

  get size(): number {
    return this.entries.length
  }

  private keyOf(e: LedgerEntry): string {
    return e.kind === 'usage' ? `u|${e.runId}|${e.attempt}|${e.seq}` : `d|${e.runId}|${e.attempt}`
  }

  private add(e: LedgerEntry): void {
    const k = this.keyOf(e)
    if (this.seen.has(k)) return
    this.seen.add(k)
    this.entries.push(e)
    void this.writes.push(async () => {
      await mkdir(dirname(this.file), { recursive: true })
      await appendFile(this.file, `${JSON.stringify(e)}\n`, 'utf8')
    })
  }

  /** 接在 EventBus 上 */
  onEvent(ev: PlatformEvent): void {
    if (ev.type !== 'run.event') return
    const attempt = this.o.attemptOf(ev.runId)
    const mk = `${ev.runId}|${attempt}`
    const base = {
      runId: ev.runId,
      attempt,
      at: ev.event.ts,
      companyId: ev.companyId,
      departmentId: ev.departmentId,
      agentId: ev.agentId,
    }
    switch (ev.event.type) {
      case 'session.started':
        this.models.set(mk, ev.event.model)
        break
      case 'usage':
        this.add({
          kind: 'usage',
          ...base,
          seq: ev.event.seq,
          model: this.models.get(mk) ?? null,
          inputTokens: ev.event.inputTokens ?? 0,
          outputTokens: ev.event.outputTokens ?? 0,
          cacheReadTokens: ev.event.cacheReadTokens ?? 0,
          cacheCreationTokens: ev.event.cacheCreationTokens ?? 0,
          costUsd: ev.event.costUsd ?? 0,
        })
        break
      case 'session.finished':
        this.add({
          kind: 'duration',
          ...base,
          durationMs: ev.event.durationMs ?? 0,
          outcome: ev.event.outcome,
        })
        this.models.delete(mk)
        break
      default:
        break
    }
  }

  private day(at: string): string {
    return this.dayFmt.format(new Date(at))
  }

  query(q: UsageQuery = {}): UsageResponse {
    const groupBy = (q.groupBy ?? 'company') as UsageGroup
    if (!(USAGE_GROUPS as readonly string[]).includes(groupBy)) {
      throw new ServiceError(400, 'INVALID_REQUEST', `groupBy 只能是 ${USAGE_GROUPS.join('、')}`)
    }
    for (const [name, v] of [
      ['from', q.from],
      ['to', q.to],
    ] as const) {
      if (v !== undefined && v !== '' && !DAY.test(v))
        throw new ServiceError(400, 'INVALID_REQUEST', `${name} 要是 YYYY-MM-DD`)
    }
    const settings = this.o.settings()
    const money = settings.billingMode === 'api'
    const groups = new Map<
      string,
      ReturnType<typeof emptyTotals> & { label: string; companyId: string | null }
    >()
    const all = emptyTotals()
    for (const e of this.entries) {
      if (q.companyId && e.companyId !== q.companyId) continue
      if (q.departmentId && e.departmentId !== q.departmentId) continue
      const day = this.day(e.at)
      if (q.from && day < q.from) continue
      if (q.to && day > q.to) continue
      const cs = this.o.caseOf?.(e.runId) ?? null
      if (q.caseId && cs?.caseId !== q.caseId) continue
      let key: string
      let label: string
      switch (groupBy) {
        case 'run':
          key = e.runId
          label = e.runId
          break
        case 'agent':
          key = `${e.companyId}/${e.departmentId}/${e.agentId}`
          label = `${this.o.companyName?.(e.companyId) ?? e.companyId}／${e.departmentId}／${e.agentId}`
          break
        case 'department':
          key = `${e.companyId}/${e.departmentId}`
          label = `${this.o.companyName?.(e.companyId) ?? e.companyId}／${e.departmentId}`
          break
        case 'case':
          key = cs ? cs.caseId : '(none)'
          label = cs ? cs.caseTitle : '（不是案件裡的工作）'
          break
        case 'company':
          key = e.companyId
          label = this.o.companyName?.(e.companyId) ?? e.companyId
          break
        case 'day':
          key = day
          label = day
          break
      }
      let g = groups.get(key)
      if (!g) {
        g = {
          ...emptyTotals(),
          label,
          companyId: groupBy === 'day' || groupBy === 'case' ? null : e.companyId,
        }
        if (groupBy === 'case' && cs) g.companyId = e.companyId
        groups.set(key, g)
      }
      for (const t of [g, all]) {
        t.runIds.add(e.runId)
        if (e.kind === 'usage') {
          t.inputTokens += e.inputTokens
          t.outputTokens += e.outputTokens
          t.cacheReadTokens += e.cacheReadTokens
          t.cacheCreationTokens += e.cacheCreationTokens
          t.reportedCostUsd += e.costUsd
          t.estimatedCostUsd = (t.estimatedCostUsd ?? 0) + estimateCostUsd(settings.pricing, e)
        } else {
          t.durationMs += e.durationMs
        }
      }
    }
    const finish = (t: ReturnType<typeof emptyTotals>): UsageTotals => ({
      runs: t.runIds.size,
      inputTokens: t.inputTokens,
      outputTokens: t.outputTokens,
      cacheReadTokens: t.cacheReadTokens,
      cacheCreationTokens: t.cacheCreationTokens,
      durationMs: t.durationMs,
      reportedCostUsd: round(t.reportedCostUsd),
      estimatedCostUsd: money ? round(t.estimatedCostUsd ?? 0) : null,
    })
    const rows: UsageRow[] = [...groups.entries()]
      .map(([key, g]) => ({ key, label: g.label, companyId: g.companyId, ...finish(g) }))
      .sort((a, b) =>
        groupBy === 'day'
          ? b.key.localeCompare(a.key)
          : b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens),
      )
    return {
      groupBy,
      billingMode: settings.billingMode,
      estimated: true,
      currency: 'USD',
      pricingNote: settings.pricing.note,
      rows,
      totals: finish(all),
    }
  }
}

function round(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000
}
