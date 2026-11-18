import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ID_PATTERN, flowCaseSchema, formatPath } from '@pixel-ai-office/shared'
import type { FlowCase } from '@pixel-ai-office/shared'

/** 案件 id：小寫英文、數字、連字號（要當檔名） */
export const CASE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,99}$/

/**
 * 案件存檔（#64）：
 *   <dataDir>/companies/<公司 id>/cases/<案件 id>.json
 * 一個案件一個檔，裡面有步驟、工作項目、所有交接單、問題、確認關卡、時間軸（完整歷史都留著）。
 * 先寫暫存檔再改名；壞掉的檔改名備份、略過並警告，不讓平台起不來。
 */
export class CaseStore {
  private readonly companiesDir: string
  private readonly onWarn: (message: string) => void
  private readonly writing = new Map<string, Promise<void>>()

  constructor(dataDir: string, onWarn: (message: string) => void = () => {}) {
    this.companiesDir = join(dataDir, 'companies')
    this.onWarn = onWarn
  }

  file(companyId: string, caseId: string): string {
    if (!ID_PATTERN.test(companyId)) throw new Error(`公司 id 格式不對：${companyId}`)
    if (!CASE_ID_PATTERN.test(caseId)) throw new Error(`案件 id 格式不對：${caseId}`)
    return join(this.companiesDir, companyId, 'cases', `${caseId}.json`)
  }

  async loadAll(): Promise<FlowCase[]> {
    let companies: string[]
    try {
      companies = (await readdir(this.companiesDir, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && ID_PATTERN.test(d.name))
        .map((d) => d.name)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const out: FlowCase[] = []
    for (const companyId of companies) {
      const dir = join(this.companiesDir, companyId, 'cases')
      let files: string[]
      try {
        files = (await readdir(dir)).filter((f) => f.endsWith('.json'))
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw err
      }
      for (const f of files) {
        const path = join(dir, f)
        try {
          const text = await readFile(path, 'utf8')
          const parsed = flowCaseSchema.safeParse(JSON.parse(text.replace(/^\uFEFF/, '')))
          if (!parsed.success) {
            const detail = parsed.error.issues
              .slice(0, 3)
              .map((i) => `${formatPath(i.path)}：${i.message}`)
              .join('；')
            throw new Error(detail)
          }
          out.push(parsed.data)
        } catch (err) {
          const backup = `${path}.broken-${Date.now()}`
          await rename(path, backup).catch(() => undefined)
          this.onWarn(`案件檔 ${path} 讀不懂（${(err as Error).message}），已改名成 ${backup}`)
        }
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  /** 同一個案件依序寫入（後寫的蓋前面） */
  save(c: FlowCase): Promise<void> {
    const path = this.file(c.companyId, c.id)
    const snapshot = `${JSON.stringify(c, null, 2)}\n`
    const prev = this.writing.get(path) ?? Promise.resolve()
    const next = prev.then(async () => {
      await mkdir(dirname(path), { recursive: true })
      const tmp = `${path}.${process.pid}.tmp`
      await writeFile(tmp, snapshot, 'utf8')
      await rename(tmp, path)
    })
    this.writing.set(
      path,
      next.catch((err: unknown) => this.onWarn(`寫入案件檔失敗：${String(err)}`)),
    )
    return next
  }

  /** 等所有寫入完成（關閉平台、測試用） */
  async flush(): Promise<void> {
    await Promise.all([...this.writing.values()])
  }
}
