import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeJobOptionsSchema } from '@pixel-ai-office/shared'
import type { AgentKey, AgentStatus, PlatformEvent } from '@pixel-ai-office/shared'
import { AgentRunManager } from '../agents/agentRunManager.ts'
import type { CompanyDirectory } from '../agents/agentRunManager.ts'
import type { AgentRunManagerSettings } from '../agents/agentRunManager.ts'
import type { LeftoverSpec } from '../agents/runnerLauncher.ts'
import { EventBus } from '../agents/eventBus.ts'
import { FakeQuotaProvider } from '../agents/quota.ts'
import { RuntimeStore } from '../agents/runtimeStore.ts'
import { ServiceError } from '../companies/companyService.ts'
import { FakeDirectory, FakeLauncher, flush, waitFor } from './fakeAgents.ts'

let tmp: string
let dir: FakeDirectory
let launcher: FakeLauncher
let quota: FakeQuotaProvider
let bus: EventBus
let events: PlatformEvent[]
let manager: AgentRunManager
let n: number

const SETTINGS: AgentRunManagerSettings = {
  maxConcurrent: 3,
  quotaPausePercent: 20,
  quotaPollMs: 60_000,
  cancelGraceMs: 200,
  defaultMode: 'fake',
  auth: 'none',
  containerWorkspace: '/workspace',
}

async function makeManager(over: Partial<AgentRunManagerSettings> = {}): Promise<AgentRunManager> {
  const m = new AgentRunManager({
    directory: dir,
    launcher,
    quota,
    store: new RuntimeStore(join(tmp, 'data')),
    bus,
    settings: { ...SETTINGS, ...over },
    newRunId: () => `r-${++n}`,
  })
  await m.init({ startPolling: false })
  return m
}

/** 5 個不同的 agent（同一個 agent 一次只能有一件工作） */
const AGENTS: Array<Omit<AgentKey, 'companyId'>> = [
  { departmentId: 'research', agentId: 'requirement-research' },
  { departmentId: 'research', agentId: 'tech-research' },
  { departmentId: 'development', agentId: 'developer' },
  { departmentId: 'verification', agentId: 'verifier' },
]

function key(companyId: string, i: number): AgentKey {
  const a = AGENTS[i]
  if (!a) throw new Error('沒有這個 agent')
  return { companyId, ...a }
}

async function start(companyId: string, i: number, prompt = `工作 ${companyId}-${i}`) {
  return manager.startRun(key(companyId, i), { prompt })
}

function statusOf(list: AgentStatus[], companyId: string, i: number): AgentStatus {
  const k = key(companyId, i)
  const s = list.find(
    (a) =>
      a.companyId === k.companyId && a.departmentId === k.departmentId && a.agentId === k.agentId,
  )
  if (!s) throw new Error('找不到 agent 狀態')
  return s
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'pao-agents-test-'))
  dir = new FakeDirectory()
  dir.add('alpha')
  dir.add('beta')
  dir.add('vip', { priority: true })
  launcher = new FakeLauncher()
  quota = new FakeQuotaProvider()
  bus = new EventBus()
  events = []
  bus.subscribe((m) => events.push(m.event))
  n = 0
  manager = await makeManager()
})

afterEach(async () => {
  await manager.close()
  await rm(tmp, { recursive: true, force: true })
})

describe('排隊與名額', () => {
  it('同時最多 3 個在跑，其餘排隊（先來先跑），空出名額就開始下一個', async () => {
    const runs = []
    for (let i = 0; i < 4; i++) runs.push(await start('alpha', i))
    runs.push(await start('beta', 0))
    await flush()
    expect(manager.slots()).toEqual({ used: 3, max: 3, queued: 2 })
    expect(launcher.launched.map((l) => l.job.runId)).toEqual(['r-1', 'r-2', 'r-3'])

    let list = (await manager.listAgents()).agents
    expect(statusOf(list, 'alpha', 3)).toMatchObject({ state: 'queued', queuePosition: 1 })
    expect(statusOf(list, 'beta', 0)).toMatchObject({ state: 'queued', queuePosition: 2 })
    expect(statusOf(list, 'alpha', 0).state).toBe('running')

    launcher.handle('r-2').finish('ok')
    await flush()
    expect(launcher.launched.map((l) => l.job.runId)).toEqual(['r-1', 'r-2', 'r-3', 'r-4'])
    expect(manager.getRun('r-2').status).toBe('succeeded')
    list = (await manager.listAgents()).agents
    expect(statusOf(list, 'beta', 0)).toMatchObject({ state: 'queued', queuePosition: 1 })
    expect(statusOf(list, 'alpha', 1)).toMatchObject({ state: 'idle', lastOutcome: 'ok' })
    expect(manager.slots().used).toBe(3)
  })

  it('每件工作都是全新的 runner（job 只有這次的 prompt，沒有 session id）', async () => {
    await start('alpha', 0, '第一件')
    await flush()
    launcher.handle('r-1').finish()
    await flush()
    await start('alpha', 0, '第二件')
    await flush()
    const jobs = launcher.launched.map((l) => l.job)
    expect(jobs.map((j) => j.prompt)).toEqual(['第一件', '第二件'])
    expect(jobs.map((j) => j.runId)).toEqual(['r-1', 'r-2'])
    for (const j of jobs)
      expect(Object.keys(j).sort()).toEqual(['cwd', 'fake', 'mode', 'prompt', 'runId', 'v'])
  })

  it('優先公司插隊到最前面，但不打斷正在跑的；優先公司之間先來先跑', async () => {
    for (let i = 0; i < 3; i++) await start('alpha', i)
    await start('beta', 0) // r-4 一般
    await start('vip', 0) // r-5 優先
    await start('vip', 1) // r-6 優先
    await flush()
    expect(launcher.live()).toHaveLength(3)
    const list = (await manager.listAgents()).agents
    expect(statusOf(list, 'vip', 0).queuePosition).toBe(1)
    expect(statusOf(list, 'vip', 1).queuePosition).toBe(2)
    expect(statusOf(list, 'beta', 0).queuePosition).toBe(3)
    // 沒有任何正在跑的被取消
    expect([...launcher.handles.values()].some((h) => h.cancelRequested)).toBe(false)

    launcher.handle('r-1').finish()
    await flush()
    expect(launcher.launched.at(-1)?.job.runId).toBe('r-5')
    launcher.handle('r-2').finish()
    await flush()
    expect(launcher.launched.at(-1)?.job.runId).toBe('r-6')
    launcher.handle('r-3').finish()
    await flush()
    expect(launcher.launched.at(-1)?.job.runId).toBe('r-4')
  })

  it('中途把公司設成優先（#67）：companiesChanged 後排隊位置馬上重算並通知畫面', async () => {
    for (let i = 0; i < 3; i++) await start('alpha', i)
    await start('alpha', 3) // r-4 一般
    await start('beta', 0) // r-5 之後改成優先
    await flush()
    let list = (await manager.listAgents()).agents
    expect(statusOf(list, 'beta', 0).queuePosition).toBe(2)
    dir.companies.get('beta')!.priority = true
    events.length = 0
    await manager.companiesChanged()
    list = (await manager.listAgents()).agents
    expect(statusOf(list, 'beta', 0).queuePosition).toBe(1)
    expect(statusOf(list, 'alpha', 3).queuePosition).toBe(2)
    const pushed = events.filter((e) => e.type === 'agent.status' && e.agent.companyId === 'beta')
    expect(pushed.at(-1)).toMatchObject({ agent: { queuePosition: 1 } })
    // 不打斷正在跑的
    expect([...launcher.handles.values()].some((h) => h.cancelRequested)).toBe(false)
  })

  it('等使用者回答（waiting.user）馬上釋放名額，狀態是 waiting_user 並帶問題', async () => {
    for (let i = 0; i < 4; i++) await start('alpha', i)
    await flush()
    expect(manager.slots()).toMatchObject({ used: 3, queued: 1 })
    launcher.handle('r-1').askUser('要支援手機嗎？')
    await flush()
    // runner 還沒結束，但名額已經空出來給下一個
    expect(launcher.handle('r-1').exited).toBe(false)
    expect(launcher.launched.map((l) => l.job.runId)).toContain('r-4')
    expect(manager.slots()).toMatchObject({ used: 3, queued: 0 })
    launcher.handle('r-1').finish('ok')
    await flush()
    const s = statusOf((await manager.listAgents()).agents, 'alpha', 0)
    expect(s).toMatchObject({ state: 'waiting_user', question: '要支援手機嗎？' })
    expect(manager.getRun('r-1').status).toBe('waiting_user')
    // 使用者回答 = 派一件新工作給同一個 agent（全新對話），等使用者的狀態清掉
    await manager.startRun(key('alpha', 0), { prompt: '回答：要' })
    const s2 = statusOf((await manager.listAgents()).agents, 'alpha', 0)
    expect(s2.state).toBe('queued')
  })

  it('等別的部門交付（waiting_handoff）不佔名額', async () => {
    const s = await manager.setWaitingHandoff(key('alpha', 0), 'planning')
    expect(s).toMatchObject({ state: 'waiting_handoff', waitingFor: 'planning' })
    expect(manager.slots().used).toBe(0)
    for (let i = 1; i < 4; i++) await start('alpha', i)
    await flush()
    expect(manager.slots().used).toBe(3)
    expect(statusOf((await manager.listAgents()).agents, 'alpha', 0).state).toBe('waiting_handoff')
    expect((await manager.setIdle(key('alpha', 0))).state).toBe('idle')
  })

  it('同一個 agent 已有工作時拒絕（409 AGENT_BUSY）', async () => {
    await start('alpha', 0)
    await expect(start('alpha', 0)).rejects.toMatchObject({ statusCode: 409, code: 'AGENT_BUSY' })
  })

  it('找不到公司、部門、agent → 404；auth=none 時 claude 模式 → 409', async () => {
    await expect(
      manager.startRun({ ...key('alpha', 0), companyId: 'nope' }, { prompt: 'x' }),
    ).rejects.toMatchObject({
      statusCode: 404,
    })
    await expect(
      manager.startRun({ companyId: 'alpha', departmentId: 'nope', agentId: 'x' }, { prompt: 'x' }),
    ).rejects.toMatchObject({ code: 'DEPARTMENT_NOT_FOUND' })
    await expect(
      manager.startRun(
        { companyId: 'alpha', departmentId: 'research', agentId: 'nope' },
        { prompt: 'x' },
      ),
    ).rejects.toMatchObject({ code: 'AGENT_NOT_FOUND' })
    await expect(
      manager.startRun(key('alpha', 0), { prompt: 'x', mode: 'claude' }),
    ).rejects.toMatchObject({
      code: 'CLAUDE_NOT_LOGGED_IN',
    })
    await expect(manager.startRun(key('alpha', 0), { prompt: '' })).rejects.toBeInstanceOf(
      ServiceError,
    )
  })
})

describe('claude 模式帶部門設定（#65，不連網：假的 launcher）', () => {
  it('目錄沒有部門設定 → 409；有的話工作內容帶工作說明與工具權限', async () => {
    await manager.close()
    manager = await makeManager({ auth: 'oauth-token-env' })
    await expect(
      manager.startRun(key('alpha', 0), { prompt: 'x', mode: 'claude' }),
    ).rejects.toMatchObject({ code: 'CLAUDE_NO_DEPARTMENT_CONFIG' })
    const opts = claudeJobOptionsSchema.parse({
      appendSystemPrompt: '工作說明',
      expectedFormatId: 'research-report',
      toolProfile: { id: 'research', name: '資料蒐集', tools: ['WebSearch', 'WebFetch', 'Read'] },
    })
    ;(dir as CompanyDirectory).claudeOptions = async () => opts
    const run = await manager.startRun(key('alpha', 0), { prompt: 'x', mode: 'claude' })
    await flush()
    const spec = launcher.launched.find((s) => s.job.runId === run.id)!
    expect(spec.job.mode).toBe('claude')
    expect(spec.job.claude?.toolProfile?.tools).toEqual(['WebSearch', 'WebFetch', 'Read'])
    expect(spec.job.claude?.expectedFormatId).toBe('research-report')
  })
})

describe('公司暫停', () => {
  it('暫停中的公司，排隊的工作不會開始；恢復後才開始', async () => {
    dir.add('beta', { status: 'paused' })
    await start('beta', 0)
    await start('alpha', 0)
    await flush()
    expect(launcher.launched.map((l) => l.job.runId)).toEqual(['r-2'])
    const s = statusOf((await manager.listAgents()).agents, 'beta', 0)
    expect(s).toMatchObject({ state: 'paused', pausedReason: 'company', queuePosition: null })
    dir.add('beta', { status: 'active' })
    await manager.resumeCompany('beta')
    await flush()
    expect(launcher.launched.map((l) => l.job.runId)).toEqual(['r-2', 'r-1'])
  })

  it('暫停公司時，正在跑的工作被優雅取消並標成 paused（company），恢復後重新開新對話', async () => {
    await start('alpha', 0)
    await flush()
    await manager.pauseCompany('alpha')
    dir.add('alpha', { status: 'paused' })
    expect(launcher.handle('r-1').cancelRequested).toBe(true)
    expect(manager.getRun('r-1')).toMatchObject({ status: 'paused', pausedReason: 'company' })
    expect(manager.slots().used).toBe(0)
    dir.add('alpha', { status: 'active' })
    await manager.resumeCompany('alpha')
    await flush()
    expect(launcher.launched).toHaveLength(2)
    expect(manager.getRun('r-1')).toMatchObject({ status: 'running', attempt: 2 })
  })
})

describe('額度', () => {
  it('任一額度 ≤ 20%：暫停正在跑的、不再開始新的、發 quota.paused；額度還低不能恢復', async () => {
    for (let i = 0; i < 4; i++) await start('alpha', i)
    await flush()
    quota.set({ fiveHour: 15 })
    const status = await manager.checkQuota()
    await flush()
    expect(status.paused?.windows).toEqual(['fiveHour'])
    expect(status.paused?.interruptedRunIds).toEqual(['r-1', 'r-2', 'r-3'])
    const paused = events.find((e) => e.type === 'quota.paused')
    expect(paused).toBeDefined()
    expect(manager.slots().used).toBe(0)
    for (const id of ['r-1', 'r-2', 'r-3']) {
      expect(manager.getRun(id)).toMatchObject({ status: 'paused', pausedReason: 'quota' })
    }
    // 排隊的不會開始，新的也不會開始
    expect(manager.getRun('r-4').status).toBe('queued')
    await start('beta', 0)
    await flush()
    expect(launcher.launched).toHaveLength(3)
    const list = (await manager.listAgents()).agents
    expect(statusOf(list, 'alpha', 0)).toMatchObject({ state: 'paused', pausedReason: 'quota' })

    // 額度還在暫停線以下 → 不能恢復
    await expect(manager.resumeAfterQuota()).rejects.toMatchObject({ code: 'QUOTA_STILL_LOW' })
    // 額度回來了也不會自己恢復，要使用者按
    quota.set({ fiveHour: 90 })
    await manager.checkQuota()
    await flush()
    expect(launcher.launched).toHaveLength(3)
    await manager.resumeAfterQuota()
    await flush()
    expect(events.some((e) => e.type === 'quota.resumed')).toBe(true)
    // 被中斷的三件先回來（排得比較早），從頭開新對話
    expect(launcher.launched.slice(3).map((l) => l.job.runId)).toEqual(['r-1', 'r-2', 'r-3'])
    expect(manager.getRun('r-1').attempt).toBe(2)
  })

  it('每週額度也算；剛好 20% 也暫停；開始新工作前會先查額度', async () => {
    quota.set({ weekly: 20 })
    await start('alpha', 0)
    await flush()
    expect(launcher.launched).toHaveLength(0)
    expect(manager.quotaStatus().paused?.windows).toEqual(['weekly'])
  })

  it('PAO_QUOTA_WEEKLY_PAUSE_PERCENT：每週額度另外的暫停線（0 = 只有用完才停），5 小時照原本的 20%', async () => {
    await manager.close()
    manager = await makeManager({ quotaWeeklyPausePercent: 0 })
    quota.set({ weekly: 5 })
    await start('alpha', 0)
    await flush()
    expect(launcher.launched).toHaveLength(1)
    expect(manager.quotaStatus().paused).toBeNull()
    await manager.close()
    manager = await makeManager({ quotaWeeklyPausePercent: 0 })
    quota.set({ weekly: 50, fiveHour: 20 })
    await start('beta', 0)
    await flush()
    expect(manager.quotaStatus().paused?.windows).toEqual(['fiveHour'])
  })

  it('沒有暫停時按恢復 → 409', async () => {
    await expect(manager.resumeAfterQuota()).rejects.toMatchObject({ code: 'QUOTA_NOT_PAUSED' })
  })
})

describe('取消與異常', () => {
  it('取消排隊中的與執行中的', async () => {
    for (let i = 0; i < 4; i++) await start('alpha', i)
    await flush()
    expect((await manager.cancelRun('r-4')).status).toBe('cancelled')
    await manager.cancelRun('r-1')
    await flush()
    expect(launcher.handle('r-1').cancelRequested).toBe(true)
    expect(manager.getRun('r-1').status).toBe('cancelled')
    await expect(manager.cancelRun('r-1')).rejects.toMatchObject({ code: 'RUN_FINISHED' })
  })

  it('runner 不理取消 → 時間到強制結束', async () => {
    await start('alpha', 0)
    await flush()
    const h = launcher.handle('r-1')
    h.autoCancel = false
    await manager.cancelRun('r-1')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(h.killed).toBe(true)
    expect(manager.getRun('r-1').status).toBe('cancelled')
  })

  it('stdout 有亂碼、半行、格式錯的行：不會壞掉，合法事件照收，亂的寫進 .log', async () => {
    await start('alpha', 0)
    await flush()
    const h = launcher.handle('r-1')
    h.raw('npm WARN 這不是 JSON\n')
    h.raw('{"v":1,"seq":99,"ts":"bad","type":"turn.finished","turn":1}\n')
    h.raw('{"v":1,"seq":2,"ts":"2026-11-18T00:00:00.000Z","type":"tool.sta')
    h.raw('rted","toolUseId":"t1","tool":"Edit","kind":"typing","detail":"a.ts"}\n')
    h.stderr('一些 stderr 訊息\n')
    await flush()
    const s = statusOf((await manager.listAgents()).agents, 'alpha', 0)
    expect(s.activity).toEqual({ tool: 'Edit', kind: 'typing', detail: 'a.ts' })
    h.finish('ok')
    await flush(10)
    expect(manager.getRun('r-1')).toMatchObject({ status: 'succeeded', eventCount: 3 })
    await waitFor(async () => {
      const log = await readFile(join(tmp, 'data', 'companies', 'alpha', 'runs', 'r-1.log'), 'utf8')
      expect(log).toMatch(/看不懂的輸出.*不是 JSON/)
      expect(log).toMatch(/事件格式不對/)
      expect(log).toMatch(/stderr 訊息/)
    })
    await waitFor(async () => {
      const evs = await manager.runEvents('r-1')
      expect(evs.map((e) => e.type)).toEqual([
        'session.started',
        'tool.started',
        'session.finished',
      ])
    })
  })

  it('runner 沒有回報結果就結束 → failed，錯誤訊息帶 stderr', async () => {
    await start('alpha', 0)
    await flush()
    const h = launcher.handle('r-1')
    h.stderr('Error: No such container: pao-company-alpha\n')
    h.exit(1)
    await flush()
    const run = manager.getRun('r-1')
    expect(run.status).toBe('failed')
    expect(run.error).toMatch(/結束代碼 1.*No such container/)
  })
})

describe('存檔', () => {
  /** 等存檔寫到磁碟（「執行中」已經存下來，才像真的被砍掉的平台） */
  const runningSaved = (runId: string) =>
    waitFor(async () => {
      const saved = JSON.parse(
        await readFile(join(tmp, 'data', 'agent-runtime', 'state.json'), 'utf8'),
      ) as { runs: Array<{ id: string; status: string }> }
      if (saved.runs.find((r) => r.id === runId)?.status !== 'running') throw new Error('還沒存')
    }, 20_000)

  it('狀態存到資料目錄；重新啟動後執行中的工作重新排隊、等使用者的狀態保留', async () => {
    await start('alpha', 0)
    await start('alpha', 1)
    await flush()
    launcher.handle('r-2').askUser('哪一種？')
    launcher.handle('r-2').finish('ok')
    await flush(10)
    await manager.close()
    const saved = JSON.parse(
      await readFile(join(tmp, 'data', 'agent-runtime', 'state.json'), 'utf8'),
    ) as {
      runs: Array<{ id: string; status: string }>
    }
    expect(saved.runs.find((r) => r.id === 'r-2')?.status).toBe('waiting_user')

    launcher = new FakeLauncher()
    manager = await makeManager()
    await flush()
    // r-1 被關機中斷 → 重新排隊並開始（新 runner）
    expect(launcher.launched.map((l) => l.job.runId)).toEqual(['r-1'])
    const s = statusOf((await manager.listAgents()).agents, 'alpha', 1)
    expect(s).toMatchObject({ state: 'waiting_user', question: '哪一種？' })
  })

  it(
    '平台被直接砍掉（沒有走 close）：重新啟動後，中斷的工作先清掉上一次在容器裡留下的，再重新開始',
    { timeout: 30_000 },
    async () => {
      await start('alpha', 0)
      await flush()
      expect(launcher.handle('r-1').exited).toBe(false)
      await runningSaved('r-1')
      // 不呼叫 close：直接用同一個資料目錄開新的 manager（像主機上的程序被砍掉）
      const order: string[] = []
      class CleaningLauncher extends FakeLauncher {
        readonly leftovers: LeftoverSpec[] = []
        async cleanupLeftovers(spec: LeftoverSpec) {
          this.leftovers.push(spec)
          order.push(`cleanup ${spec.runId}`)
          return { killed: 2, note: `容器裡帶 PAO_RUN_ID=${spec.runId} 的程序結束了 2 個` }
        }
        override launch(spec: Parameters<FakeLauncher['launch']>[0]) {
          order.push(`launch ${spec.job.runId}`)
          return super.launch(spec)
        }
      }
      const cleaning = new CleaningLauncher()
      launcher = cleaning
      const logs: string[] = []
      manager = new AgentRunManager({
        directory: dir,
        launcher,
        quota,
        store: new RuntimeStore(join(tmp, 'data')),
        bus,
        settings: SETTINGS,
        newRunId: () => `r-${++n}`,
        log: (_level, msg) => logs.push(msg),
      })
      await manager.init({ startPolling: false })
      await flush()
      expect(order).toEqual(['cleanup r-1', 'launch r-1'])
      expect(cleaning.leftovers[0]).toMatchObject({ runId: 'r-1' })
      expect(cleaning.leftovers[0]!.containerName).toBeTruthy()
      expect(logs.some((m) => m.includes('r-1 重跑前清掉上一次留下的'))).toBe(true)
    },
  )

  it('重跑前清不掉（容器沒在跑等）：記下來，工作照樣重新開始', { timeout: 30_000 }, async () => {
    await start('alpha', 0)
    await flush()
    await runningSaved('r-1')
    class BrokenLauncher extends FakeLauncher {
      async cleanupLeftovers(): Promise<never> {
        throw new Error('No such container')
      }
    }
    launcher = new BrokenLauncher()
    const logs: string[] = []
    manager = new AgentRunManager({
      directory: dir,
      launcher,
      quota,
      store: new RuntimeStore(join(tmp, 'data')),
      bus,
      settings: SETTINGS,
      newRunId: () => `r-${++n}`,
      log: (_level, msg) => logs.push(msg),
    })
    await manager.init({ startPolling: false })
    await flush()
    expect(launcher.launched.map((l) => l.job.runId)).toEqual(['r-1'])
    expect(
      logs.some((m) => m.includes('重跑前清不掉上一次留下的') && m.includes('No such container')),
    ).toBe(true)
  })
})
