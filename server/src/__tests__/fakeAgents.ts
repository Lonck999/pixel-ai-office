import { AGENT_EVENT_VERSION } from '@pixel-ai-office/shared'
import type { AgentEventBody, SessionOutcome } from '@pixel-ai-office/shared'
import type { CompanyDirectory } from '../agents/agentRunManager.ts'
import type { LaunchSpec, RunnerHandle, RunnerLauncher } from '../agents/runnerLauncher.ts'
import type { CompanyInfo, DepartmentInfo } from '../agents/scheduler.ts'

/** 測試用的假 runner 程序：測試程式決定它什麼時候送事件、什麼時候結束 */
export class FakeHandle implements RunnerHandle {
  readonly description: string
  readonly spec: LaunchSpec
  private seq = 0
  private stdoutCbs: Array<(chunk: string) => void> = []
  private stderrCbs: Array<(chunk: string) => void> = []
  private exitCbs: Array<(info: { code: number | null; error: string | null }) => void> = []
  cancelRequested = false
  killed = false
  exited = false
  /** true：收到取消就自己送 cancelled 並結束（像真的 runner） */
  autoCancel = true

  constructor(spec: LaunchSpec) {
    this.spec = spec
    this.description = `fake ${spec.job.runId}`
  }

  onStdout(cb: (chunk: string) => void): void {
    this.stdoutCbs.push(cb)
  }
  onStderr(cb: (chunk: string) => void): void {
    this.stderrCbs.push(cb)
  }
  onExit(cb: (info: { code: number | null; error: string | null }) => void): void {
    this.exitCbs.push(cb)
  }

  requestCancel(): void {
    this.cancelRequested = true
    if (this.autoCancel && !this.exited) {
      this.emit({ type: 'session.finished', outcome: 'cancelled', summary: '取消', durationMs: 1 })
      this.exit(0)
    }
  }

  async kill(): Promise<void> {
    this.killed = true
    this.exit(null)
  }

  /** 送一段原始 stdout（可以是不完整的行、亂碼） */
  raw(chunk: string): void {
    this.stdoutCbs.forEach((cb) => cb(chunk))
  }

  stderr(chunk: string): void {
    this.stderrCbs.forEach((cb) => cb(chunk))
  }

  emit(body: AgentEventBody): void {
    const line = JSON.stringify({
      v: AGENT_EVENT_VERSION,
      seq: ++this.seq,
      ts: new Date().toISOString(),
      ...body,
    })
    this.raw(`${line}\n`)
  }

  start(): void {
    this.emit({
      type: 'session.started',
      mode: 'fake',
      sessionId: `s-${this.spec.job.runId}`,
      model: null,
    })
  }

  finish(outcome: SessionOutcome = 'ok'): void {
    this.emit({ type: 'session.finished', outcome, summary: `結果 ${outcome}`, durationMs: 5 })
    this.exit(0)
  }

  askUser(question: string): void {
    this.emit({ type: 'waiting.user', question })
  }

  exit(code: number | null): void {
    if (this.exited) return
    this.exited = true
    this.exitCbs.forEach((cb) => cb({ code, error: null }))
  }
}

export class FakeLauncher implements RunnerLauncher {
  readonly kind = 'docker' as const
  readonly handles = new Map<string, FakeHandle>()
  readonly launched: LaunchSpec[] = []

  launch(spec: LaunchSpec): RunnerHandle {
    const h = new FakeHandle(spec)
    this.launched.push(spec)
    this.handles.set(spec.job.runId, h)
    // 真的程序是非同步輸出；等 manager 接好 onStdout 再送第一個事件
    queueMicrotask(() => h.start())
    return h
  }

  handle(runId: string): FakeHandle {
    const h = this.handles.get(runId)
    if (!h) throw new Error(`沒有啟動過 ${runId}`)
    return h
  }

  /** 目前還沒結束的 */
  live(): FakeHandle[] {
    return [...this.handles.values()].filter((h) => !h.exited)
  }
}

export const DEPTS: DepartmentInfo[] = [
  {
    id: 'research',
    name: '資料蒐集',
    agents: [
      { id: 'requirement-research', name: '需求資料蒐集' },
      { id: 'tech-research', name: '技術資料蒐集' },
    ],
  },
  { id: 'development', name: '開發', agents: [{ id: 'developer', name: '開發' }] },
  { id: 'verification', name: '驗證', agents: [{ id: 'verifier', name: '驗證' }] },
]

export class FakeDirectory implements CompanyDirectory {
  companies = new Map<string, CompanyInfo>()

  add(id: string, over: Partial<CompanyInfo> = {}): CompanyInfo {
    const c: CompanyInfo = {
      id,
      name: `公司 ${id}`,
      status: 'active',
      priority: false,
      containerName: `pao-company-${id}`,
      ...over,
    }
    this.companies.set(id, c)
    return c
  }

  async list(): Promise<CompanyInfo[]> {
    return [...this.companies.values()].map((c) => ({ ...c }))
  }

  async departments(): Promise<DepartmentInfo[]> {
    return DEPTS
  }

  workspaceDir(companyId: string): string {
    return `/tmp/${companyId}/workspace`
  }
}

/** 等所有已排入的 promise／microtask 跑完 */
export async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve))
}

/** 重試直到 fn 不丟錯（等非同步寫檔之類） */
export async function waitFor<T>(fn: () => Promise<T> | T, timeoutMs = 3000): Promise<T> {
  const start = Date.now()
  for (;;) {
    try {
      return await fn()
    } catch (err) {
      if (Date.now() - start > timeoutMs) throw err
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
}
