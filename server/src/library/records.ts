import { readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { ID_PATTERN, RECORD_TYPES } from '@pixel-ai-office/shared'
import type {
  AgentEvent,
  AgentRun,
  FlowCase,
  RecordType,
  RecordsResponse,
  WorkRecord,
} from '@pixel-ai-office/shared'
import { ServiceError } from '../companies/companyService.ts'

/**
 * 工作紀錄（#69）：每個 agent 做了什麼都查得到，出錯查得到是哪一關。
 * 不另外存一份：直接從現有的紀錄組出來——
 * - 工作（run）：agent 執行層的工作清單（agent-runtime/state.json）＋案件步驟裡的 run id；
 *   每件工作的完整事件在 companies/<id>/runs/<runId>.ndjson
 * - 時間軸：案件的 timeline
 * - 交接單：案件的 handoffs
 *
 * 保留天數（平台設定 logRetentionDays，預設 null = 全部保留）：只刪超過天數、而且已經結束的工作的
 * runs/*.ndjson 與 *.log；案件、交接單、用量紀錄不刪。
 */

export interface RecordsQuery {
  companyId?: string
  caseId?: string
  departmentId?: string
  agentId?: string
  type?: string
  status?: string
  q?: string
  from?: string
  to?: string
  limit?: string | number
  offset?: string | number
}

export interface RecordsServiceOptions {
  dataDir: string
  cases: () => FlowCase[]
  runs: () => AgentRun[]
  readEvents: (run: { companyId: string; id: string }) => Promise<AgentEvent[]>
  retentionDays: () => number | null
  now?: () => Date
  onWarn?: (message: string) => void
}

const ACTIVE = new Set<AgentRun['status']>(['queued', 'running', 'paused'])

function clip(s: string, n = 300): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}

function toInt(v: string | number | undefined, fallback: number, min: number, max: number): number {
  if (v === undefined || v === '') return fallback
  const n = Number(v)
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ServiceError(400, 'INVALID_REQUEST', `數字要是 ${min}～${max} 的整數，目前是「${v}」`)
  }
  return n
}

export class RecordsService {
  private readonly o: RecordsServiceOptions
  private readonly now: () => Date
  private timer: NodeJS.Timeout | null = null

  constructor(o: RecordsServiceOptions) {
    this.o = o
    this.now = o.now ?? (() => new Date())
  }

  /** 所有紀錄（新的在前） */
  private all(): WorkRecord[] {
    const out: WorkRecord[] = []
    const runs = new Map(this.o.runs().map((r) => [r.id, r]))
    const runCase = new Map<string, string>()
    for (const c of this.o.cases()) {
      const stepOf = new Map(c.steps.map((s) => [s.id, s]))
      for (const s of c.steps) {
        for (const id of s.runIds) {
          runCase.set(id, c.id)
          if (runs.has(id)) continue
          // 執行層只留最近 500 件；更早的從案件步驟補（事件檔還在就看得到）
          out.push({
            type: 'run',
            at: s.updatedAt,
            companyId: c.companyId,
            caseId: c.id,
            departmentId: s.departmentId,
            toDepartmentId: null,
            agentId: s.agentId,
            runId: id,
            title: `工作 ${id}（執行層清單已沒有這件，只剩事件檔）`,
            detail: '',
            status: 'archived',
          })
        }
      }
      for (const t of c.timeline) {
        const s = t.stepId ? stepOf.get(t.stepId) : undefined
        out.push({
          type: 'timeline',
          at: t.at,
          companyId: c.companyId,
          caseId: c.id,
          departmentId: s?.departmentId ?? null,
          toDepartmentId: null,
          agentId: s?.agentId ?? null,
          runId: t.runId,
          title: t.message,
          detail: '',
          status: t.type,
        })
      }
      for (const h of c.handoffs) {
        const party = (p: typeof h.from) =>
          p.kind === 'user' ? '使用者' : p.kind === 'platform' ? '平台' : (p.departmentId ?? '?')
        out.push({
          type: 'handoff',
          at: h.createdAt,
          companyId: c.companyId,
          caseId: c.id,
          departmentId: h.from.departmentId,
          toDepartmentId: h.to.departmentId,
          agentId: h.from.agentId,
          runId: h.runId,
          title: `${h.kind}：${party(h.from)} → ${party(h.to)}（${h.decision}）`,
          detail: clip(h.rejectReason ? `退件原因：${h.rejectReason}；${h.done}` : h.done),
          status: h.kind,
        })
      }
    }
    for (const r of runs.values()) {
      out.push({
        type: 'run',
        at: r.startedAt ?? r.createdAt,
        companyId: r.companyId,
        caseId: runCase.get(r.id) ?? null,
        departmentId: r.departmentId,
        toDepartmentId: null,
        agentId: r.agentId,
        runId: r.id,
        title: `工作 ${r.id}：${r.status}（第 ${r.attempt} 次，${r.mode}）`,
        detail: clip(r.error ?? r.summary ?? r.question ?? ''),
        status: r.status,
      })
    }
    return out.sort((a, b) => b.at.localeCompare(a.at))
  }

  query(q: RecordsQuery = {}): RecordsResponse {
    const types = q.type
      ? q.type
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : [...RECORD_TYPES]
    for (const t of types) {
      if (!(RECORD_TYPES as readonly string[]).includes(t))
        throw new ServiceError(400, 'INVALID_REQUEST', `type 只能是 ${RECORD_TYPES.join('、')}`)
    }
    const limit = toInt(q.limit, 100, 1, 500)
    const offset = toInt(q.offset, 0, 0, 1_000_000)
    const text = q.q?.trim().toLowerCase()
    const handoffDeptMatch = (r: WorkRecord, dept: string) =>
      r.departmentId === dept || r.toDepartmentId === dept
    const list = this.all().filter(
      (r) =>
        types.includes(r.type as RecordType) &&
        (!q.companyId || r.companyId === q.companyId) &&
        (!q.caseId || r.caseId === q.caseId) &&
        (!q.departmentId || handoffDeptMatch(r, q.departmentId)) &&
        (!q.agentId || r.agentId === q.agentId) &&
        (!q.status || r.status === q.status) &&
        (!q.from || r.at.slice(0, 10) >= q.from) &&
        (!q.to || r.at.slice(0, 10) <= q.to) &&
        (!text || `${r.title} ${r.detail} ${r.runId ?? ''}`.toLowerCase().includes(text)),
    )
    return {
      total: list.length,
      offset,
      limit,
      records: list.slice(offset, offset + limit),
      retention: { days: this.o.retentionDays() },
    }
  }

  /** 一件工作的完整事件（執行層清單沒有了，也從案件找公司、直接讀事件檔） */
  async runDetail(
    runId: string,
  ): Promise<{ run: AgentRun | null; companyId: string; events: AgentEvent[] }> {
    if (!/^[a-z0-9-]{1,100}$/.test(runId))
      throw new ServiceError(400, 'INVALID_REQUEST', 'run id 格式不對')
    const run = this.o.runs().find((r) => r.id === runId) ?? null
    let companyId = run?.companyId ?? null
    if (!companyId) {
      companyId =
        this.o.cases().find((c) => c.steps.some((s) => s.runIds.includes(runId)))?.companyId ?? null
    }
    if (!companyId) throw new ServiceError(404, 'RUN_NOT_FOUND', `找不到工作「${runId}」`)
    return { run, companyId, events: await this.o.readEvents({ companyId, id: runId }) }
  }

  /** 照保留天數刪掉舊的工作事件檔；回傳刪了幾個檔 */
  async applyRetention(): Promise<{ deleted: number; days: number | null }> {
    const days = this.o.retentionDays()
    if (days === null) return { deleted: 0, days }
    const cutoff = this.now().getTime() - days * 86_400_000
    const active = new Set(
      this.o
        .runs()
        .filter((r) => ACTIVE.has(r.status))
        .map((r) => r.id),
    )
    const root = join(this.o.dataDir, 'companies')
    let deleted = 0
    let companies: string[]
    try {
      companies = await readdir(root)
    } catch {
      return { deleted, days }
    }
    for (const c of companies.filter((x) => ID_PATTERN.test(x))) {
      let files: string[]
      try {
        files = await readdir(join(root, c, 'runs'))
      } catch {
        continue
      }
      for (const f of files) {
        const m = /^([a-z0-9-]{1,100})\.(ndjson|log)$/.exec(f)
        if (!m || active.has(m[1]!)) continue
        const file = join(root, c, 'runs', f)
        try {
          const st = await stat(file)
          if (st.mtimeMs < cutoff) {
            await unlink(file)
            deleted++
          }
        } catch (err) {
          this.o.onWarn?.(`刪舊紀錄失敗：${file}：${String(err)}`)
        }
      }
    }
    return { deleted, days }
  }

  /** 每 intervalMs 檢查一次保留天數 */
  startRetention(intervalMs = 6 * 3_600_000): void {
    void this.applyRetention().catch(() => undefined)
    this.timer = setInterval(() => void this.applyRetention().catch(() => undefined), intervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
  }
}
