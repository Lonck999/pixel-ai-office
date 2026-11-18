import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import {
  ID_PATTERN,
  SESSION_OUTCOMES,
  agentEventSchema,
  agentRunSchema,
  quotaPauseSchema,
} from '@pixel-ai-office/shared'
import type { AgentEvent, AgentRun, QuotaPause } from '@pixel-ai-office/shared'
import type { AgentMeta } from './scheduler.ts'

/**
 * agent 執行層的狀態存檔：
 *   <dataDir>/agent-runtime/state.json            排隊、工作、agent 狀態、額度暫停（先寫暫存檔再改名）
 *   <dataDir>/companies/<id>/runs/<runId>.ndjson  每件工作的完整事件（工作紀錄）
 *   <dataDir>/companies/<id>/runs/<runId>.log     runner 的 stderr 與看不懂的輸出
 */

const agentMetaSchema = z
  .object({
    state: z.enum(['idle', 'waiting_user', 'waiting_handoff']),
    question: z.string().nullable(),
    waitingFor: z.string().nullable(),
    lastOutcome: z.enum(SESSION_OUTCOMES).nullable(),
    lastRunId: z.string().nullable(),
    updatedAt: z.iso.datetime(),
  })
  .strict()

export const runtimeStateSchema = z
  .object({
    schemaVersion: z.literal(1),
    nextSeq: z.number().int().min(1),
    quotaPause: quotaPauseSchema.nullable(),
    agents: z.record(z.string(), agentMetaSchema),
    runs: z.array(agentRunSchema),
  })
  .strict()
export type RuntimeState = z.infer<typeof runtimeStateSchema>

/** 結束的工作在 state.json 最多留幾筆（完整紀錄在各公司的 runs/ 資料夾） */
export const KEEP_FINISHED_RUNS = 500

export function emptyState(): RuntimeState {
  return { schemaVersion: 1, nextSeq: 1, quotaPause: null, agents: {}, runs: [] }
}

export class RuntimeStore {
  readonly file: string
  private readonly companiesDir: string
  private writing: Promise<void> = Promise.resolve()
  private readonly onWarn: (message: string) => void

  constructor(dataDir: string, onWarn: (message: string) => void = () => {}) {
    this.file = join(dataDir, 'agent-runtime', 'state.json')
    this.companiesDir = join(dataDir, 'companies')
    this.onWarn = onWarn
  }

  async load(): Promise<RuntimeState> {
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyState()
      throw err
    }
    const parsed = runtimeStateSchema.safeParse(JSON.parse(text.replace(/^\uFEFF/, '')))
    if (!parsed.success) {
      // 壞檔不讓平台起不來：備份一份，從空的開始
      const backup = `${this.file}.broken-${Date.now()}`
      await rename(this.file, backup)
      this.onWarn(`agent 狀態檔格式不對，已改名成 ${backup}，從空的狀態開始`)
      return emptyState()
    }
    return parsed.data
  }

  /** 依序寫入（後寫的蓋前面），先寫暫存檔再改名 */
  save(state: RuntimeState): Promise<void> {
    const finished = state.runs.filter((r) => !['queued', 'running', 'paused'].includes(r.status))
    const drop = new Set(
      finished
        .sort((a, b) => a.seq - b.seq)
        .slice(0, Math.max(0, finished.length - KEEP_FINISHED_RUNS))
        .map((r) => r.id),
    )
    const snapshot = JSON.stringify(
      { ...state, runs: state.runs.filter((r) => !drop.has(r.id)) },
      null,
      2,
    )
    const next = this.writing.then(async () => {
      await mkdir(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.${process.pid}.tmp`
      await writeFile(tmp, `${snapshot}\n`, 'utf8')
      await rename(tmp, this.file)
    })
    this.writing = next.catch((err: unknown) =>
      this.onWarn(`寫入 agent 狀態檔失敗：${String(err)}`),
    )
    return next
  }

  runsDir(companyId: string): string {
    if (!ID_PATTERN.test(companyId)) throw new Error(`公司 id 格式不對：${companyId}`)
    return join(this.companiesDir, companyId, 'runs')
  }

  private runFile(run: Pick<AgentRun, 'companyId' | 'id'>, ext: 'ndjson' | 'log'): string {
    if (!/^[a-z0-9-]{1,100}$/.test(run.id)) throw new Error(`工作 id 格式不對：${run.id}`)
    return join(this.runsDir(run.companyId), `${run.id}.${ext}`)
  }

  async appendEvent(run: Pick<AgentRun, 'companyId' | 'id'>, event: AgentEvent): Promise<void> {
    const file = this.runFile(run, 'ndjson')
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, `${JSON.stringify(event)}\n`, 'utf8')
  }

  async appendLog(run: Pick<AgentRun, 'companyId' | 'id'>, text: string): Promise<void> {
    const file = this.runFile(run, 'log')
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, text.endsWith('\n') ? text : `${text}\n`, 'utf8')
  }

  async readEvents(run: Pick<AgentRun, 'companyId' | 'id'>): Promise<AgentEvent[]> {
    let text: string
    try {
      text = await readFile(this.runFile(run, 'ndjson'), 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    return text
      .split('\n')
      .filter((l) => l.trim() !== '')
      .flatMap((l) => {
        const p = agentEventSchema.safeParse(JSON.parse(l))
        return p.success ? [p.data] : []
      })
  }
}

export type { AgentMeta, QuotaPause }
