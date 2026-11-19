import { join } from 'node:path'
import { REUSED_REPORT_MAX_AGE_DAYS, researchIndexEntrySchema } from '@pixel-ai-office/shared'
import type {
  FormatDetails,
  ReportKind,
  ResearchIndexEntry,
  ResearchReportView,
} from '@pixel-ai-office/shared'
import { z } from 'zod'
import { WriteQueue, addDays, daysBetween, readJsonFile, writeAtomic } from './fsUtil.ts'

/**
 * 共用研究報告索引（#69）：資料蒐集部交出的報告（research-report）都收進來，
 * 其他公司的資料蒐集 agent 派工時，提示裡會附上「其他公司的研究報告（唯讀）」清單；
 * 交付裡的 reusedReports 要對得上這份索引（公司、種類、報告日期），過期（技術 30 天、產品 90 天）要重新查證。
 *
 * 只能讀：API 只有查詢，沒有修改；引用紀錄（reusedBy）由平台記。
 * 存檔：<資料目錄>/research/index.json
 */

type ReusedReport = FormatDetails<'research-report'>['reusedReports'][number]

const indexFileSchema = z
  .object({ schemaVersion: z.literal(1), reports: z.array(researchIndexEntrySchema) })
  .strict()

export const RESEARCH_REF_PREFIX = 'research:'

export class ResearchIndex {
  readonly file: string
  private readonly now: () => Date
  private readonly onWarn: (message: string) => void
  private reports: ResearchIndexEntry[] = []
  private readonly writes: WriteQueue

  constructor(o: { dataDir: string; now?: () => Date; onWarn?: (message: string) => void }) {
    this.file = join(o.dataDir, 'research', 'index.json')
    this.now = o.now ?? (() => new Date())
    this.onWarn = o.onWarn ?? (() => {})
    this.writes = new WriteQueue((err) => this.onWarn(`寫入研究報告索引失敗：${String(err)}`))
  }

  async init(): Promise<void> {
    const raw = await readJsonFile(this.file, this.onWarn)
    if (raw === null) return
    const parsed = indexFileSchema.safeParse(raw)
    if (!parsed.success) {
      this.onWarn('研究報告索引格式不對，從空的開始')
      return
    }
    this.reports = parsed.data.reports
  }

  async flush(): Promise<void> {
    await this.writes.flush()
  }

  private today(): string {
    return this.now().toISOString().slice(0, 10)
  }

  static maxAge(kind: ReportKind): number {
    return REUSED_REPORT_MAX_AGE_DAYS[kind]
  }

  view(e: ResearchIndexEntry, withDetails = false): ResearchReportView {
    const maxAgeDays = ResearchIndex.maxAge(e.kind)
    const expiresAt = addDays(e.reportDate, maxAgeDays)
    const { details, ...rest } = e
    return {
      ...rest,
      maxAgeDays,
      expiresAt,
      expired: daysBetween(e.reportDate, this.today()) > maxAgeDays,
      ref: `${RESEARCH_REF_PREFIX}${e.id}`,
      ...(withDetails ? { details } : {}),
    }
  }

  list(
    filter: { companyId?: string; excludeCompanyId?: string; kind?: ReportKind } = {},
  ): ResearchReportView[] {
    return this.reports
      .filter(
        (r) =>
          (!filter.companyId || r.companyId === filter.companyId) &&
          (!filter.excludeCompanyId || r.companyId !== filter.excludeCompanyId) &&
          (!filter.kind || r.kind === filter.kind),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => this.view(r))
  }

  get(id: string): ResearchIndexEntry | undefined {
    const key = id.startsWith(RESEARCH_REF_PREFIX) ? id.slice(RESEARCH_REF_PREFIX.length) : id
    return this.reports.find((r) => r.id === key)
  }

  /** 收進一份報告（同一份交接單只收一次） */
  add(
    input: Omit<
      ResearchIndexEntry,
      'id' | 'reportDate' | 'createdAt' | 'questions' | 'kind' | 'reusedBy'
    > & {
      details: FormatDetails<'research-report'>
    },
  ): ResearchIndexEntry {
    const dup = input.handoffId
      ? this.reports.find((r) => r.handoffId === input.handoffId && r.companyId === input.companyId)
      : undefined
    if (dup) return dup
    const d = input.details
    const dates = d.items.map((i) => i.checkedAt).sort()
    const entry: ResearchIndexEntry = {
      ...input,
      id: `${input.companyId}-${String(this.reports.length + 1).padStart(4, '0')}`,
      kind: d.queryKind === 'tech' ? 'tech' : 'product',
      reportDate: dates.at(-1) ?? this.today(),
      createdAt: this.now().toISOString(),
      questions: d.questions.map((q) => ({
        question: q.question,
        status: q.status,
        answer: q.answer,
      })),
      details: d as unknown as Record<string, unknown>,
      reusedBy: [],
    }
    this.reports.push(entry)
    this.save()
    return entry
  }

  /**
   * 檢查交付裡的 reusedReports 對不對得上索引：報告要存在、公司與種類一致、報告日期跟索引一樣；
   * 以今天（伺服器時間）算超過有效期限的，要 rechecked=true。回傳中文問題清單（空 = 沒問題）
   */
  validateReuse(reused: readonly ReusedReport[]): string[] {
    const problems: string[] = []
    const today = this.today()
    reused.forEach((rep, i) => {
      const where = `reusedReports[${i}]（${rep.ref}）`
      const e = this.get(rep.ref)
      if (!e) {
        problems.push(`${where}：共用研究索引裡沒有這份報告（引用要寫 research:<id>）`)
        return
      }
      if (e.companyId !== rep.companyId)
        problems.push(`${where}：這份報告是公司「${e.companyId}」的，不是「${rep.companyId}」`)
      if (e.kind !== rep.kind)
        problems.push(
          `${where}：這份報告是${e.kind === 'tech' ? '技術報告' : '產品比較'}，不是${rep.kind === 'tech' ? '技術報告' : '產品比較'}`,
        )
      if (e.reportDate !== rep.reportDate)
        problems.push(`${where}：報告日期是 ${e.reportDate}，交付寫成 ${rep.reportDate}`)
      const max = ResearchIndex.maxAge(e.kind)
      if (daysBetween(e.reportDate, today) > max && !rep.rechecked)
        problems.push(
          `${where}：報告日期 ${e.reportDate} 到今天 ${today} 超過 ${max} 天，引用前要重新查證（rechecked=true）`,
        )
    })
    return problems
  }

  recordReuse(
    reused: readonly ReusedReport[],
    by: { companyId: string; caseId: string; handoffId: string | null },
  ): void {
    let changed = false
    for (const rep of reused) {
      const e = this.get(rep.ref)
      if (!e) continue
      e.reusedBy.push({ ...by, at: this.now().toISOString(), rechecked: rep.rechecked })
      changed = true
    }
    if (changed) this.save()
  }

  private save(): void {
    const snapshot = { schemaVersion: 1 as const, reports: structuredClone(this.reports) }
    void this.writes.push(() => writeAtomic(this.file, `${JSON.stringify(snapshot, null, 2)}\n`))
  }
}
