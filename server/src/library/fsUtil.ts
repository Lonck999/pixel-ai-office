import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** 先寫暫存檔再改名（寫到一半當掉也不會留下半個檔案） */
export async function writeAtomic(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, content, 'utf8')
  try {
    await rename(tmp, file)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}

/** 讀 JSON；檔案不存在回 null；壞檔改名備份後回 null */
export async function readJsonFile(
  file: string,
  onWarn: (message: string) => void,
): Promise<unknown> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, '')) as unknown
  } catch (err) {
    const backup = `${file}.broken-${Date.now()}`
    await rename(file, backup).catch(() => undefined)
    onWarn(`「${file}」不是正確的 JSON（${(err as Error).message}），已改名成 ${backup}`)
    return null
  }
}

/** 依序執行的寫入佇列：保證同一份資料的寫入不會交錯；flush() 等全部寫完 */
export class WriteQueue {
  private chain: Promise<unknown> = Promise.resolve()
  private readonly onError: (err: unknown) => void

  constructor(onError: (err: unknown) => void) {
    this.onError = onError
  }

  push(fn: () => Promise<void>): Promise<void> {
    const next = this.chain.then(fn)
    this.chain = next.catch((err: unknown) => this.onError(err))
    return next
  }

  async flush(): Promise<void> {
    await this.chain.catch(() => undefined)
  }
}

/** YYYY-MM-DD 之間差幾天 */
export function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000,
  )
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
}
