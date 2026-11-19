import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { ID_PATTERN, documentRecordSchema } from '@pixel-ai-office/shared'
import type {
  CaseDocumentsSummary,
  DocumentRecord,
  DocumentView,
  FormatDetails,
} from '@pixel-ai-office/shared'
import { z } from 'zod'
import { WriteQueue, readJsonFile, writeAtomic } from './fsUtil.ts'
import { renderMarkdownSafe } from './markdown.ts'

/**
 * 文件部門的文件（#69）：文件部門每次交出交接文件（handover-doc）就存一版，
 * 「交接文件」給 agent 看（格式固定、資訊完整），「白話摘要」給使用者看（docs「兩種都寫」）。
 *
 * - 平台存檔：<資料目錄>/companies/<公司 id>/documents/<案件 id>.json（所有版本）
 * - 公司工作區：docs/cases/<案件 id>/交接文件.md、白話摘要.md（最新版；容器裡在 /workspace/docs/…，
 *   之後接手的 agent 可以直接讀）
 */

const CASE_ID = /^[a-z0-9][a-z0-9-]{0,99}$/
const fileSchema = z
  .object({ schemaVersion: z.literal(1), documents: z.array(documentRecordSchema) })
  .strict()

export interface RecordDocumentInput {
  companyId: string
  caseId: string
  caseTitle: string
  handoffId: string
  runId: string | null
  departmentId: string
  departmentName: string
  agentId: string | null
  details: FormatDetails<'handover-doc'>
  sourceHandoffIds: string[]
}

export const WORKSPACE_DOC_DIR = 'docs/cases'
export const HANDOVER_FILE = '交接文件.md'
export const SUMMARY_FILE = '白話摘要.md'

function cell(s: string): string {
  return s.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|')
}

export function renderHandoverMd(
  r: Omit<DocumentRecord, 'handoverMd' | 'summaryMd'>,
  deptName: string,
) {
  const a = r.agentDoc
  return [
    `# 交接文件：${cell(r.caseTitle)}`,
    '',
    `> 給接手的 agent 看（格式固定）。公司 \`${r.companyId}\`、案件 \`${r.caseId}\`、第 ${r.version} 版、${r.createdAt}，由「${deptName}」更新${r.runId ? `（工作 \`${r.runId}\`）` : ''}。`,
    '',
    '## 現在做到哪',
    '',
    a.status,
    '',
    '## 下一步',
    '',
    ...a.next.map((n, i) => `${i + 1}. ${cell(n)}`),
    '',
    '## 注意事項',
    '',
    ...(a.cautions.length > 0 ? a.cautions.map((c) => `- ${cell(c)}`) : ['- （沒有）']),
    '',
    '## 決定紀錄',
    '',
    ...(a.decisions.length > 0
      ? [
          '| 日期 | 誰 | 決定 | 為什麼 |',
          '| --- | --- | --- | --- |',
          ...a.decisions.map(
            (d) => `| ${cell(d.date)} | ${cell(d.who)} | ${cell(d.what)} | ${cell(d.why)} |`,
          ),
        ]
      : ['（沒有）']),
    '',
    '## 這次更新的文件',
    '',
    ...(r.updatedFiles.length > 0 ? r.updatedFiles.map((f) => `- ${cell(f)}`) : ['- （沒有）']),
    '',
    '## 根據的交付（交接單）',
    '',
    ...(r.sourceHandoffIds.length > 0
      ? r.sourceHandoffIds.map((h) => `- \`${h}\``)
      : ['- （沒有）']),
    '',
  ].join('\n')
}

export function renderSummaryMd(
  r: Pick<DocumentRecord, 'caseTitle' | 'userSummary' | 'version' | 'createdAt'>,
) {
  return [
    `# 白話摘要：${cell(r.caseTitle)}`,
    '',
    r.userSummary,
    '',
    `（第 ${r.version} 版，${r.createdAt.slice(0, 16).replace('T', ' ')}）`,
    '',
  ].join('\n')
}

export class DocumentStore {
  private readonly companiesDir: string
  private readonly workspaceDirOf: (companyId: string) => string
  private readonly now: () => Date
  private readonly onWarn: (message: string) => void
  private readonly onRecorded: (r: DocumentRecord) => void
  /** companyId → caseId → 版本 */
  private readonly docs = new Map<string, Map<string, DocumentRecord[]>>()
  private readonly writes: WriteQueue

  constructor(o: {
    dataDir: string
    workspaceDirOf: (companyId: string) => string
    now?: () => Date
    onWarn?: (message: string) => void
    onRecorded?: (r: DocumentRecord) => void
  }) {
    this.companiesDir = join(o.dataDir, 'companies')
    this.workspaceDirOf = o.workspaceDirOf
    this.now = o.now ?? (() => new Date())
    this.onWarn = o.onWarn ?? (() => {})
    this.onRecorded = o.onRecorded ?? (() => {})
    this.writes = new WriteQueue((err) => this.onWarn(`寫入文件失敗：${String(err)}`))
  }

  async init(): Promise<void> {
    let companies: string[]
    try {
      companies = await readdir(this.companiesDir)
    } catch {
      return
    }
    for (const companyId of companies.filter((c) => ID_PATTERN.test(c))) {
      let files: string[]
      try {
        files = await readdir(join(this.companiesDir, companyId, 'documents'))
      } catch {
        continue
      }
      for (const f of files.filter((x) => x.endsWith('.json'))) {
        const raw = await readJsonFile(
          join(this.companiesDir, companyId, 'documents', f),
          this.onWarn,
        )
        const parsed = fileSchema.safeParse(raw)
        if (!parsed.success) continue
        const caseId = f.slice(0, -'.json'.length)
        this.byCompany(companyId).set(caseId, parsed.data.documents)
      }
    }
  }

  async flush(): Promise<void> {
    await this.writes.flush()
  }

  private byCompany(companyId: string): Map<string, DocumentRecord[]> {
    let m = this.docs.get(companyId)
    if (!m) {
      m = new Map()
      this.docs.set(companyId, m)
    }
    return m
  }

  record(input: RecordDocumentInput): DocumentRecord {
    if (!ID_PATTERN.test(input.companyId) || !CASE_ID.test(input.caseId)) {
      throw new Error(`公司或案件 id 格式不對：${input.companyId}／${input.caseId}`)
    }
    const list = this.byCompany(input.companyId).get(input.caseId) ?? []
    const dup = list.find((d) => d.handoffId === input.handoffId)
    if (dup) return dup
    const version = list.length + 1
    const dir = `${WORKSPACE_DOC_DIR}/${input.caseId}`
    const base = {
      id: `${input.caseId}-doc${version}`,
      companyId: input.companyId,
      caseId: input.caseId,
      caseTitle: input.caseTitle,
      version,
      handoffId: input.handoffId,
      runId: input.runId,
      departmentId: input.departmentId,
      agentId: input.agentId,
      createdAt: this.now().toISOString(),
      agentDoc: {
        path: input.details.agentDoc.path,
        status: input.details.agentDoc.status,
        next: input.details.agentDoc.next,
        cautions: input.details.agentDoc.cautions,
        decisions: input.details.agentDoc.decisions,
      },
      userSummary: input.details.userSummary,
      updatedFiles: input.details.updatedFiles,
      sourceHandoffIds: input.sourceHandoffIds,
      workspaceFiles: [`${dir}/${HANDOVER_FILE}`, `${dir}/${SUMMARY_FILE}`],
    }
    const rec: DocumentRecord = {
      ...base,
      handoverMd: renderHandoverMd(base, input.departmentName),
      summaryMd: renderSummaryMd(base),
    }
    list.push(rec)
    this.byCompany(input.companyId).set(input.caseId, list)
    const snapshot = { schemaVersion: 1 as const, documents: structuredClone(list) }
    void this.writes.push(async () => {
      await writeAtomic(
        join(this.companiesDir, input.companyId, 'documents', `${input.caseId}.json`),
        `${JSON.stringify(snapshot, null, 2)}\n`,
      )
      const ws = join(this.workspaceDirOf(input.companyId), WORKSPACE_DOC_DIR, input.caseId)
      await writeAtomic(join(ws, HANDOVER_FILE), rec.handoverMd)
      await writeAtomic(join(ws, SUMMARY_FILE), rec.summaryMd)
    })
    this.onRecorded(rec)
    return rec
  }

  listCases(companyId: string): CaseDocumentsSummary[] {
    return [...(this.docs.get(companyId)?.entries() ?? [])]
      .map(([caseId, list]) => {
        const last = list.at(-1)!
        return {
          caseId,
          caseTitle: last.caseTitle,
          versions: list.length,
          latestAt: last.createdAt,
          latestSummary: last.userSummary,
        }
      })
      .sort((a, b) => b.latestAt.localeCompare(a.latestAt))
  }

  forCase(companyId: string, caseId: string): DocumentView[] {
    return (this.docs.get(companyId)?.get(caseId) ?? [])
      .map((d) => ({
        ...d,
        handoverHtml: renderMarkdownSafe(d.handoverMd),
        summaryHtml: renderMarkdownSafe(d.summaryMd),
      }))
      .reverse()
  }
}
