import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  composeFakeDeliverable,
  fakeCaseScriptSchema,
  validateCompanyConfig,
} from '@pixel-ai-office/shared'
import type { fakeRuleSchema } from '@pixel-ai-office/shared'
import type { z } from 'zod'
import type {
  AgentStatus,
  CompanyConfig,
  ConfigFileKey,
  FakeCaseScript,
  FlowCase,
  PlatformEvent,
} from '@pixel-ai-office/shared'
import { AgentRunManager } from '../agents/agentRunManager.ts'
import type { CompanyDirectory } from '../agents/agentRunManager.ts'
import { EventBus } from '../agents/eventBus.ts'
import { FakeQuotaProvider } from '../agents/quota.ts'
import type { QuotaProvider } from '../agents/quota.ts'
import type { TestFaults } from '../testFaults.ts'
import type { LaunchSpec, RunnerHandle } from '../agents/runnerLauncher.ts'
import { RuntimeStore } from '../agents/runtimeStore.ts'
import type { CompanyInfo, DepartmentInfo } from '../agents/scheduler.ts'
import { REPO_ROOT } from '../config.ts'
import { loadCompanyConfigDir } from '../configLoader.ts'
import { CaseStore } from '../flow/caseStore.ts'
import type { FlowCompanyConfig, FlowDirectory } from '../flow/flowDirectory.ts'
import { FlowEngine } from '../flow/flowEngine.ts'
import type { FlowEngineSettings } from '../flow/flowEngine.ts'
import { attachLibrary, createLibrary } from '../library/index.ts'
import type { LibraryAttached, LibraryCore } from '../library/index.ts'
import type { WorkspaceGitApi } from '../flow/workspaceGit.ts'
import { FakeLauncher } from './fakeAgents.ts'
import type { FakeHandle } from './fakeAgents.ts'

/**
 * 流程引擎測試的共用工具：
 * - 可以撥的時鐘（卡住、每日提醒）
 * - ScriptedLauncher：在程序內照假劇本馬上跑完（跟真的 fake runner 一樣用 composeFakeDeliverable），
 *   也可以讓某些工作「卡住」不送事件
 * - TestCompanies：用 config/defaults 的設定（可修改）同時當 agent 執行層與流程引擎的公司資料來源
 */

export const TEMPLATE_DIR = join(REPO_ROOT, 'config', 'defaults')
/**
 * #88 之前的預設設定（11 個 agent、規劃書確認關卡、開發一個人做所有工作項目），原封不動複製自 main。
 * 既有的流程測試用它跑：證明舊公司的設定資料夾（開公司時複製的舊版）升級平台後照常運作。
 * 新的部門與流程（架構核准、排程直接派工、照角色派工）的測試用 TEMPLATE_DIR。
 * #89 起放在 config/history/v1-11-agents/（一鍵升級用它判斷哪些是使用者自己改的）
 */
export const LEGACY_TEMPLATE_DIR = join(REPO_ROOT, 'config', 'history', 'v1-11-agents')

export class Clock {
  t: number
  constructor(iso = '2026-11-26T01:00:00.000Z') {
    this.t = Date.parse(iso)
  }
  now = (): Date => new Date(this.t)
  advance(ms: number): void {
    this.t += ms
  }
  minutes(n: number): void {
    this.advance(n * 60_000)
  }
  hours(n: number): void {
    this.advance(n * 3_600_000)
  }
}

/** 像真的 fake runner：照 job.fake 送事件，最後 deliverable、waiting.user／session.finished */
export function play(h: FakeHandle, spec: LaunchSpec): void {
  if (h.exited) return
  const fake = spec.job.fake
  h.emit({ type: 'tool.started', toolUseId: 't1', tool: 'Read', kind: 'reading', detail: '交接單' })
  h.emit({ type: 'tool.finished', toolUseId: 't1', tool: 'Read', ok: true, durationMs: 1 })
  h.emit({
    type: 'usage',
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 5000,
    cacheCreationTokens: 100,
    costUsd: 0,
  })
  const d = fake?.result ? composeFakeDeliverable(fake.result) : null
  if (d) h.emit({ type: 'deliverable', deliverable: d })
  if (d?.decision === 'question' || fake?.outcome === 'needs-user-input') {
    h.askUser(d?.question ?? fake?.question ?? '?')
    h.finish('ok')
    return
  }
  if (fake?.outcome === 'fail') {
    h.emit({ type: 'error', message: '假的失敗', fatal: true })
    h.finish('failed')
    return
  }
  h.finish('ok')
}

export class ScriptedLauncher extends FakeLauncher {
  /** 回 true 的工作會「卡住」：只送 session.started，不再有進度（直到被取消） */
  hold: (spec: LaunchSpec) => boolean = () => false

  override launch(spec: LaunchSpec): RunnerHandle {
    const h = super.launch(spec) as FakeHandle
    if (!this.hold(spec)) setImmediate(() => play(h, spec))
    return h
  }
}

export class TestCompanies implements CompanyDirectory, FlowDirectory {
  readonly configs = new Map<string, FlowCompanyConfig>()

  async add(
    id: string,
    opts: {
      settings?: Record<string, unknown>
      mutate?: (cfg: CompanyConfig) => void
      fakeScenario?: FakeCaseScript | null
      /** 用哪一份範本（預設 #88 之前的舊版設定；新部門的測試傳 TEMPLATE_DIR） */
      template?: string
    } = {},
  ): Promise<FlowCompanyConfig> {
    const base = structuredClone(await loadCompanyConfigDir(opts.template ?? LEGACY_TEMPLATE_DIR))
    opts.mutate?.(base)
    // 改過的設定也要通過驗證（流程引擎只吃合法設定）
    const v = validateCompanyConfig(base as unknown as Record<ConfigFileKey, unknown>)
    if (!v.ok) throw new Error(`測試設定不合法：${JSON.stringify(v.errors)}`)
    const cfg: FlowCompanyConfig = {
      company: {
        id,
        name: `公司 ${id}`,
        status: 'active',
        settings: { requireUserConfirmPlan: true, ...opts.settings },
      },
      departments: v.config.departments,
      flows: v.config.flows,
      fakeScenario: opts.fakeScenario ?? null,
    }
    this.configs.set(id, cfg)
    return cfg
  }

  async list(): Promise<CompanyInfo[]> {
    return [...this.configs.values()].map((c) => ({
      id: c.company.id,
      name: c.company.name,
      status: c.company.status,
      priority: false,
      containerName: `pao-company-${c.company.id}`,
      // #103：有設選用環境的測試公司才附「這家公司的環境」
      ...(c.company.envs ? { environment: { envs: c.company.envs, probe: null } } : {}),
    }))
  }

  async departments(companyId: string): Promise<DepartmentInfo[]> {
    const c = this.configs.get(companyId)
    return (c?.departments.departments ?? []).map((d) => ({
      id: d.id,
      name: d.name,
      agents: d.agents.map((a) => ({ id: a.id, name: a.name })),
    }))
  }

  workspaceDir(companyId: string): string {
    return `/tmp/${companyId}/workspace`
  }

  async load(companyId: string): Promise<FlowCompanyConfig | null> {
    return this.configs.get(companyId) ?? null
  }
}

export const DEFAULT_FLOW_SETTINGS: FlowEngineSettings = {
  maxRejects: 3,
  stuckMinutes: 30,
  reminderHours: 24,
  tickMs: 0,
  mode: 'fake',
}

export interface Harness {
  tmp: string
  clock: Clock
  bus: EventBus
  launcher: ScriptedLauncher
  companies: TestCompanies
  manager: AgentRunManager
  engine: FlowEngine
  events: PlatformEvent[]
  /** #69：技能庫、研究索引、文件、平台設定（createHarness 的 library: true 才有） */
  library: LibraryCore
  attached: LibraryAttached
  /** 重新開一次 manager＋engine（模擬平台重新啟動），資料目錄不變 */
  restart(launcher?: ScriptedLauncher): Promise<void>
  close(): Promise<void>
}

export async function createHarness(
  settings: Partial<FlowEngineSettings> = {},
  tmpDir?: string,
  opts: {
    library?: boolean
    git?: WorkspaceGitApi
    /** 測試注入（PAO_TEST_FAULTS）：有給才傳給 agent 執行層與流程引擎 */
    faults?: TestFaults | null
    /** 額度來源（預設假額度；測試額度注入時給 ClaudeEventsQuotaProvider） */
    quota?: (now: () => Date) => QuotaProvider
  } = {},
): Promise<Harness> {
  const tmp = tmpDir ?? (await mkdtemp(join(tmpdir(), 'pao-flow-')))
  const clock = new Clock()
  const companies = new TestCompanies()
  const h = {
    tmp,
    clock,
    companies,
    events: [] as PlatformEvent[],
  } as unknown as Harness

  const start = async (launcher: ScriptedLauncher) => {
    const bus = new EventBus()
    bus.subscribe((m) => h.events.push(m.event))
    const manager = new AgentRunManager({
      directory: companies,
      launcher,
      quota: opts.quota ? opts.quota(clock.now) : new FakeQuotaProvider({}, clock.now),
      store: new RuntimeStore(tmp, (m) => console.warn(`[runtime] ${m}`)),
      bus,
      settings: {
        maxConcurrent: 3,
        quotaPausePercent: 20,
        quotaPollMs: 60_000,
        cancelGraceMs: 1000,
        defaultMode: 'fake',
        auth: 'none',
        containerWorkspace: '/workspace',
      },
      now: clock.now,
      ...(opts.faults ? { faults: opts.faults } : {}),
    })
    const library = opts.library
      ? createLibrary({
          dataDir: tmp,
          bus,
          workspaceDirOf: (id) => join(tmp, 'companies', id, 'workspace'),
          now: clock.now,
          onWarn: (m) => console.warn(`[library] ${m}`),
        })
      : null
    if (library) await library.init()
    // 跟 index.ts 一樣：先建立流程引擎（聽事件），再啟動 agent 執行層，最後載入案件
    const engine = new FlowEngine({
      manager,
      bus,
      directory: companies,
      store: new CaseStore(tmp, (m) => console.warn(`[cases] ${m}`)),
      settings: { ...DEFAULT_FLOW_SETTINGS, ...settings },
      now: clock.now,
      ...(library
        ? { skills: library.skills, research: library.research, documents: library.documents }
        : {}),
      ...(opts.git ? { git: opts.git } : {}),
      ...(opts.faults ? { faults: opts.faults } : {}),
    })
    const runtime = new RuntimeStore(tmp, (m) => console.warn(`[runtime] ${m}`))
    const attached = library
      ? attachLibrary(library, {
          dataDir: tmp,
          bus,
          engine,
          manager,
          runtime,
          companyName: (id) => companies.configs.get(id)?.company.name ?? null,
          now: clock.now,
        })
      : null
    if (attached) await attached.usage.init()
    await manager.init({ startPolling: false })
    await engine.init()
    Object.assign(h, { bus, launcher, manager, engine, library, attached })
  }

  await start(new ScriptedLauncher())
  const closeLibrary = async () => {
    if (h.library) await h.library.flush()
    if (h.attached) {
      h.attached.unsubscribe()
      await h.attached.usage.flush()
    }
  }
  h.restart = async (launcher = new ScriptedLauncher()) => {
    await h.engine.close()
    await h.manager.close()
    await closeLibrary()
    await start(launcher)
  }
  h.close = async () => {
    await h.engine.close()
    await h.manager.close()
    await closeLibrary()
    if (!process.env.PAO_KEEP_TMP) await rm(tmp, { recursive: true, force: true })
  }
  return h
}

/** 一直等到 pred 成立（每次先等流程引擎處理完） */
export async function until(
  h: Harness,
  pred: () => boolean,
  what = '條件',
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now()
  for (;;) {
    await h.engine.idle()
    if (pred()) return
    if (Date.now() - start > timeoutMs) throw new Error(`等不到：${what}`)
    await new Promise((r) => setTimeout(r, 5))
  }
}

/** 等到案件安定下來：沒有在跑的工作、沒有待派的步驟 */
export async function settle(h: Harness, caseId: string, timeoutMs = 5000): Promise<FlowCase> {
  try {
    await until(
      h,
      () => {
        const c = h.engine.getCase(caseId)
        const busy = c.steps.some((s) => s.status === 'pending' || s.status === 'dispatched')
        return !busy
      },
      `案件 ${caseId} 安定`,
      timeoutMs,
    )
  } catch (err) {
    // 除錯用：PAO_DEBUG_TIMELINE=1 時印出最後的時間軸與還沒做完的步驟
    if (process.env.PAO_DEBUG_TIMELINE) {
      const cur = h.engine.getCase(caseId)
      console.log(
        cur.timeline
          .slice(-20)
          .map((t) => `${t.type} ${t.message.slice(0, 300)}`)
          .join('\n'),
      )
      console.log(
        cur.steps
          .filter((k) => k.status !== 'done')
          .map((k) => `${k.id} ${k.kind} ${k.nodeId} ${k.agentId} ${k.status}`)
          .join('\n'),
      )
    }
    throw err
  }
  return h.engine.getCase(caseId)
}

export type RuleInput = z.input<typeof fakeRuleSchema>

/** 測試用的假劇本：不等待、每個工作 1 步 */
export function script(
  rules: RuleInput[] = [],
  over: Partial<z.input<typeof fakeCaseScriptSchema>> = {},
): FakeCaseScript {
  return fakeCaseScriptSchema.parse({
    steps: 1,
    stepMs: 0,
    options: 3,
    workItems: [
      { title: '登入功能', doneWhen: '可以登入登出' },
      { title: '報表頁', doneWhen: '報表數字正確' },
    ],
    rules,
    ...over,
  })
}

/** 某個工作項目（或案件層級）依序經過的節點 */
export function nodePath(c: FlowCase, workItemId: string | null): string[] {
  return c.steps
    .filter((s) => s.kind === 'main' && s.workItemId === workItemId)
    .map((s) => s.nodeId ?? '?')
}

export function agentStatuses(h: Harness): AgentStatus[] {
  return h.events.flatMap((e) => (e.type === 'agent.status' ? [e.agent] : []))
}
