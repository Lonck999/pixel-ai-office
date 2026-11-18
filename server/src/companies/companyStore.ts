import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ID_PATTERN, companyRecordSchema, formatPath } from '@pixel-ai-office/shared'
import type { CompanyRecord } from '@pixel-ai-office/shared'

/**
 * 公司狀態存成 JSON 檔：
 *   <dataDir>/companies/<id>/company.json   公司狀態
 *   <dataDir>/companies/<id>/config/        這家公司自己的一份設定（開公司時從範本複製）
 *   <dataDir>/companies/<id>/workspace/     綁定進容器的工作區
 * 封存公司不刪任何檔案。
 */
export class CompanyStore {
  readonly companiesDir: string
  private readonly onWarn: (message: string) => void

  constructor(dataDir: string, onWarn: (message: string) => void = () => {}) {
    this.companiesDir = join(dataDir, 'companies')
    this.onWarn = onWarn
  }

  private safeId(id: string): string {
    // 防止 ../ 之類的路徑跳脫
    if (!ID_PATTERN.test(id)) throw new Error(`公司 id 格式不對：${id}`)
    return id
  }

  companyDir(id: string): string {
    return join(this.companiesDir, this.safeId(id))
  }

  workspaceDir(id: string): string {
    return join(this.companyDir(id), 'workspace')
  }

  configDir(id: string): string {
    return join(this.companyDir(id), 'config')
  }

  private recordFile(id: string): string {
    return join(this.companyDir(id), 'company.json')
  }

  async get(id: string): Promise<CompanyRecord | null> {
    if (!ID_PATTERN.test(id)) return null
    let text: string
    try {
      text = await readFile(this.recordFile(id), 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
    const parsed = companyRecordSchema.safeParse(JSON.parse(text.replace(/^\uFEFF/, '')))
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((i) => `${formatPath(i.path)}：${i.message}`)
        .join('；')
      throw new Error(`公司狀態檔 ${this.recordFile(id)} 格式不對：${detail}`)
    }
    return parsed.data
  }

  /** 所有公司（含封存），依樓層排序；壞掉的檔案略過並警告 */
  async list(): Promise<CompanyRecord[]> {
    let names: string[]
    try {
      names = (await readdir(this.companiesDir, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && ID_PATTERN.test(d.name))
        .map((d) => d.name)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const records: CompanyRecord[] = []
    for (const name of names) {
      try {
        const rec = await this.get(name)
        if (rec) records.push(rec)
      } catch (err) {
        this.onWarn((err as Error).message)
      }
    }
    return records.sort((a, b) => a.floor - b.floor)
  }

  /** 先寫暫存檔再改名，避免寫到一半當機留下壞檔 */
  async save(record: CompanyRecord): Promise<void> {
    const file = this.recordFile(record.id)
    await mkdir(this.companyDir(record.id), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
    await rename(tmp, file)
  }
}
