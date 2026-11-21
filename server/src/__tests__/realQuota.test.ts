import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeJobOptionsSchema, quotaPauseSchema } from '@pixel-ai-office/shared'
import type { AgentKey, PlatformEvent, QuotaResponse, QuotaSnapshot } from '@pixel-ai-office/shared'
import { AgentRunManager } from '../agents/agentRunManager.ts'
import type { CompanyDirectory } from '../agents/agentRunManager.ts'
import { EventBus } from '../agents/eventBus.ts'
import {
  ClaudeEventsQuotaProvider,
  FakeQuotaProvider,
  claudeQuotaFile,
  quotaProblems,
  remainingFromUtilization,
} from '../agents/quota.ts'
import { registerAgentRoutes } from '../agents/routes.ts'
import { RuntimeStore } from '../agents/runtimeStore.ts'
import { ServiceError } from '../companies/companyService.ts'
import { loadServerConfig, resolveQuotaProvider } from '../config.ts'
import { formatQuotaPaused } from '../telegram/format.ts'
import { FakeDirectory, FakeLauncher, flush, waitFor } from './fakeAgents.ts'

/**
 * 真的額度（claude-events）：用錄下來的／合成的 rate_limit 事件測，不連網、不呼叫 Claude。
 * 2026-11-19 第一次實測收到的事件：status=allowed_warning、window=seven_day、utilization=0.88、
 * resetsAt=1795082400（Unix 秒）
 */
const RECORDED = {
  status: 'allowed_warning',
  window: 'seven_day',
  utilization: 0.88,
  resetsAt: 1795082400,
} as const
/** 實測那天（重置之前） */
const T0 = new Date('2026-11-19T04:00:00.000Z')

let tmp: string
let clock: Date
const now = () => clock

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'pao-real-quota-'))
  clock = T0
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

function provider(file = claudeQuotaFile(join(tmp, 'data'))): ClaudeEventsQuotaProvider {
  return new ClaudeEventsQuotaProvider({ file, now })
}

describe('ClaudeEventsQuotaProvider：rate_limit 事件 → 額度', () => {
  it('還沒有任何資料：來源 claude-events、兩個額度都不知道、不暫停', async () => {
    const p = provider()
    await p.load()
    const snap = await p.get()
    expect(snap).toMatchObject({
      source: 'claude-events',
      fiveHour: null,
      weekly: null,
      others: [],
      lastEventAt: null,
    })
    expect(quotaProblems(snap, 20)).toEqual({ windows: [], hardLimit: [] })
    // 沒有資料時每次查到的都一樣（不會因為時間變了就一直發 quota.updated）
    clock = new Date(T0.getTime() + 60_000)
    expect(await p.get()).toEqual(snap)
  })

  it('實測的事件：每週用了 88% → 剩 12%、重置時間換成 ISO、狀態與更新時間都記下', async () => {
    const p = provider()
    await p.observeRateLimit(RECORDED)
    const snap = await p.get()
    expect(snap.weekly).toEqual({
      remainingPercent: 12,
      resetsAt: new Date(1795082400 * 1000).toISOString(),
      status: 'allowed_warning',
      updatedAt: T0.toISOString(),
    })
    expect(snap.fiveHour).toBeNull()
    expect(snap.lastEventAt).toBe(T0.toISOString())
    expect(quotaProblems(snap, 20).windows).toEqual(['weekly'])
    // 每週另外的暫停線：0 = 剩 12% 也不停
    expect(quotaProblems(snap, 20, { weeklyPausePercent: 0 }).windows).toEqual([])
    expect(quotaProblems(snap, 20, { weeklyPausePercent: null }).windows).toEqual(['weekly'])
    expect(remainingFromUtilization(0.2)).toBe(80)
    expect(remainingFromUtilization(1.3)).toBe(0)
  })

  it('five_hour → fiveHour；seven_day_opus／sonnet 等放在 others；沒說是哪個額度 → unspecified', async () => {
    const p = provider()
    await p.observeRateLimit({
      status: 'allowed',
      window: 'five_hour',
      utilization: 0.3,
      resetsAt: 1795070000,
    })
    await p.observeRateLimit({
      status: 'allowed',
      window: 'seven_day_sonnet',
      utilization: 0.5,
      resetsAt: 1795082400,
    })
    await p.observeRateLimit({
      status: 'allowed_warning',
      window: 'seven_day_opus',
      utilization: 0.95,
      resetsAt: 1795082400,
    })
    await p.observeRateLimit({ status: 'allowed', window: null, utilization: null, resetsAt: null })
    const snap = await p.get()
    expect(snap.fiveHour?.remainingPercent).toBe(70)
    expect(snap.others?.map((w) => [w.id, w.remainingPercent, w.status])).toEqual([
      ['seven_day_opus', 5, 'allowed_warning'],
      ['seven_day_sonnet', 50, 'allowed'],
      ['unspecified', null, 'allowed'],
    ])
    // 其他額度的 % 只顯示，不拿來暫停（只有 5 小時與每週）
    expect(quotaProblems(snap, 20)).toEqual({ windows: [], hardLimit: [] })
  })

  it('這次沒給使用比例：同一個重置週期沿用上次的；換了週期就變不知道', async () => {
    const p = provider()
    await p.observeRateLimit(RECORDED)
    await p.observeRateLimit({ ...RECORDED, status: 'allowed', utilization: null })
    expect((await p.get()).weekly).toMatchObject({ remainingPercent: 12, status: 'allowed' })
    await p.observeRateLimit({
      ...RECORDED,
      utilization: null,
      resetsAt: RECORDED.resetsAt + 604800,
    })
    expect((await p.get()).weekly).toBeNull()
  })

  it('存到資料目錄：重新啟動（新的 provider 讀同一個檔）還在', async () => {
    const file = claudeQuotaFile(join(tmp, 'data'))
    const a = provider(file)
    await a.observeRateLimit(RECORDED)
    const saved = JSON.parse(await readFile(file, 'utf8'))
    expect(saved.windows.weekly).toMatchObject({ utilization: 0.88, resetsAt: 1795082400 })
    const b = provider(file)
    await b.load()
    expect((await b.get()).weekly?.remainingPercent).toBe(12)
  })

  it('壞掉的存檔：改名備份，從「還沒有額度資料」開始', async () => {
    const file = join(tmp, 'quota.json')
    await writeFile(file, '{ 不是 json', 'utf8')
    const warns: string[] = []
    const p = new ClaudeEventsQuotaProvider({ file, now, onWarn: (m) => warns.push(m) })
    await p.load()
    expect((await p.get()).weekly).toBeNull()
    expect(warns[0]).toMatch(/格式不對/)
    expect((await readdir(tmp)).some((f) => f.startsWith('quota.json.broken-'))).toBe(true)
  })

  it('過了重置時間：那個額度變成不知道（不會一直用舊資料暫停），存檔也拿掉', async () => {
    const file = claudeQuotaFile(join(tmp, 'data'))
    const p = provider(file)
    await p.observeRateLimit(RECORDED)
    await p.observeRateLimit({
      status: 'allowed',
      window: 'five_hour',
      utilization: 0.1,
      resetsAt: 1795100000,
    })
    clock = new Date(RECORDED.resetsAt * 1000 + 1000)
    const snap = await p.get()
    expect(snap.weekly).toBeNull()
    expect(snap.fiveHour?.remainingPercent).toBe(90)
    expect(quotaProblems(snap, 20).windows).toEqual([])
    const saved = JSON.parse(await readFile(file, 'utf8'))
    expect(Object.keys(saved.windows)).toEqual(['fiveHour'])
  })

  it('沒有重置時間的資料 5 小時後當成過期', async () => {
    const p = provider()
    await p.observeRateLimit({
      status: 'rejected',
      window: null,
      utilization: null,
      resetsAt: null,
    })
    expect(quotaProblems(await p.get(), 20).hardLimit).toEqual(['unspecified'])
    clock = new Date(T0.getTime() + 5 * 60 * 60 * 1000)
    expect(quotaProblems(await p.get(), 20).hardLimit).toEqual([])
  })

  it('status=rejected（已達上限）：不管 % 都要暫停；5 小時沒給比例當成剩 0%', async () => {
    const p = provider()
    await p.observeRateLimit({
      status: 'rejected',
      window: 'five_hour',
      utilization: null,
      resetsAt: 1795070000,
    })
    await p.observeRateLimit({
      status: 'rejected',
      window: 'seven_day_opus',
      utilization: 0.5,
      resetsAt: 1795082400,
    })
    const snap = await p.get()
    expect(snap.fiveHour).toMatchObject({ remainingPercent: 0, status: 'rejected' })
    expect(quotaProblems(snap, 20)).toEqual({
      windows: ['fiveHour'],
      hardLimit: ['fiveHour', 'seven_day_opus'],
    })
    // 每週 50% 但 rejected → 也暫停
    const q = provider(join(tmp, 'b.json'))
    await q.observeRateLimit({ ...RECORDED, status: 'rejected', utilization: 0.5 })
    expect(quotaProblems(await q.get(), 20)).toEqual({ windows: ['weekly'], hardLimit: ['weekly'] })
  })
})

describe('設定：PAO_QUOTA_PROVIDER', () => {
  it('auto（預設）：PAO_AGENT_MODE=claude → claude-events，其他 → fake；明確設定就照設定', () => {
    expect(resolveQuotaProvider('auto', 'claude')).toBe('claude-events')
    expect(resolveQuotaProvider('auto', 'fake')).toBe('fake')
    expect(resolveQuotaProvider('fake', 'claude')).toBe('fake')
    expect(resolveQuotaProvider('claude-events', 'fake')).toBe('claude-events')
    expect(loadServerConfig({}).agents).toMatchObject({
      quotaProvider: 'fake',
      quotaProviderSetting: 'auto',
    })
    expect(loadServerConfig({ PAO_AGENT_MODE: 'claude' }).agents.quotaProvider).toBe(
      'claude-events',
    )
    expect(
      loadServerConfig({ PAO_AGENT_MODE: 'claude', PAO_QUOTA_PROVIDER: 'fake' }).agents
        .quotaProvider,
    ).toBe('fake')
    expect(loadServerConfig({ PAO_QUOTA_PROVIDER: 'claude-events' }).agents.quotaProvider).toBe(
      'claude-events',
    )
    expect(() => loadServerConfig({ PAO_QUOTA_PROVIDER: 'usage-api' })).toThrow(
      /PAO_QUOTA_PROVIDER/,
    )
  })
})

describe('agent 執行層＋真的額度（假 launcher，不連網）', () => {
  let launcher: FakeLauncher
  let bus: EventBus
  let events: PlatformEvent[]
  let manager: AgentRunManager
  let quota: ClaudeEventsQuotaProvider
  let n: number
  const KEYS: AgentKey[] = [
    { companyId: 'alpha', departmentId: 'research', agentId: 'requirement-research' },
    { companyId: 'alpha', departmentId: 'research', agentId: 'tech-research' },
    { companyId: 'alpha', departmentId: 'development', agentId: 'developer' },
  ]

  beforeEach(async () => {
    const dir = new FakeDirectory()
    dir.add('alpha')
    ;(dir as CompanyDirectory).claudeOptions = async () =>
      claudeJobOptionsSchema.parse({
        appendSystemPrompt: '工作說明',
        expectedFormatId: 'research-report',
        toolProfile: { id: 'research', name: '資料蒐集', tools: ['Read'] },
      })
    launcher = new FakeLauncher()
    bus = new EventBus()
    events = []
    bus.subscribe((m) => events.push(m.event))
    n = 0
    quota = provider()
    await quota.load()
    manager = new AgentRunManager({
      directory: dir,
      launcher,
      quota,
      store: new RuntimeStore(join(tmp, 'data')),
      bus,
      settings: {
        maxConcurrent: 3,
        quotaPausePercent: 20,
        quotaPollMs: 60_000,
        cancelGraceMs: 200,
        defaultMode: 'claude',
        auth: 'oauth-token-env',
        containerWorkspace: '/workspace',
      },
      now,
      newRunId: () => `r-${++n}`,
    })
    await manager.init({ startPolling: false })
  })

  afterEach(async () => {
    await manager.close()
  })

  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await flush()
  }

  it('沒有資料時照常開始工作；quotaStatus 標出來源 claude-events', async () => {
    await manager.startRun(KEYS[0]!, { prompt: 'x' })
    await settle()
    expect(launcher.launched).toHaveLength(1)
    const st = manager.quotaStatus()
    expect(st.provider).toBe('claude-events')
    expect(st.snapshot).toMatchObject({ source: 'claude-events', weekly: null, lastEventAt: null })
    expect(st.paused).toBeNull()
  })

  it('claude 工作回報每週剩 12%：正在跑的全部暫停、發 quota.paused；還低不能恢復；重置後才能恢復', async () => {
    for (const k of KEYS) await manager.startRun(k, { prompt: 'x' })
    await settle()
    expect(manager.slots().used).toBe(3)
    launcher.handle('r-1').emit({ type: 'rate_limit', ...RECORDED })
    await waitFor(() => expect(manager.quotaStatus().paused).not.toBeNull())
    await settle()
    const st = manager.quotaStatus()
    expect(st.paused?.windows).toEqual(['weekly'])
    expect(st.paused?.hardLimit).toEqual([])
    expect(st.paused?.reason).toMatch(/每週額度剩 12%/)
    expect(st.paused?.interruptedRunIds).toEqual(['r-1', 'r-2', 'r-3'])
    expect(events.filter((e) => e.type === 'quota.paused')).toHaveLength(1)
    for (const id of ['r-1', 'r-2', 'r-3']) {
      expect(manager.getRun(id)).toMatchObject({ status: 'paused', pausedReason: 'quota' })
    }
    // 新的不會開始
    await manager.cancelRun('r-1')
    await manager.startRun(KEYS[0]!, { prompt: 'y' })
    await settle()
    expect(launcher.launched).toHaveLength(3)
    await expect(manager.resumeAfterQuota()).rejects.toMatchObject({ code: 'QUOTA_STILL_LOW' })
    // 過了重置時間：資料變成不知道，可以恢復（不會自動恢復）
    clock = new Date(RECORDED.resetsAt * 1000 + 1)
    await manager.checkQuota()
    expect(manager.quotaStatus().paused).not.toBeNull()
    const resumed = await manager.resumeAfterQuota()
    expect(resumed.paused).toBeNull()
    expect(resumed.snapshot?.weekly).toBeNull()
  })

  it('status=rejected（硬上限）就算還剩 60% 也馬上暫停，原因寫已達上限；重置前不能恢復', async () => {
    await manager.startRun(KEYS[0]!, { prompt: 'x' })
    await settle()
    launcher.handle('r-1').emit({
      type: 'rate_limit',
      status: 'rejected',
      window: 'seven_day_opus',
      utilization: 0.4,
      resetsAt: RECORDED.resetsAt,
    })
    await waitFor(() => expect(manager.quotaStatus().paused).not.toBeNull())
    await settle()
    const st = manager.quotaStatus()
    expect(st.paused?.hardLimit).toEqual(['seven_day_opus'])
    expect(st.paused?.windows).toEqual([])
    expect(st.paused?.reason).toMatch(/已達上限（每週 Opus 額度）/)
    expect(manager.getRun('r-1')).toMatchObject({ status: 'paused', pausedReason: 'quota' })
    await expect(manager.resumeAfterQuota()).rejects.toMatchObject({
      code: 'QUOTA_STILL_LOW',
      message: expect.stringMatching(/已達上限/),
    })
  })

  it('先因每週剩 12% 暫停、之後才收到 rejected：暫停紀錄改成已達上限（含台灣時間重置時間），原本的原因留在 history', async () => {
    for (const k of KEYS) await manager.startRun(k, { prompt: 'x' })
    await settle()
    launcher.handle('r-1').emit({ type: 'rate_limit', ...RECORDED })
    await waitFor(() => expect(manager.quotaStatus().paused).not.toBeNull())
    await settle()
    const first = manager.quotaStatus().paused!
    expect(first.reason).toMatch(/^額度不足/)
    expect(first.hardLimit).toEqual([])
    clock = new Date(T0.getTime() + 60_000)
    // 開發用入口（跟 claude 工作的 rate_limit 事件同一條路）
    await manager.observeRateLimit({ ...RECORDED, status: 'rejected', utilization: 0.9 })
    const st = manager.quotaStatus().paused!
    expect(st.hardLimit).toEqual(['weekly'])
    expect(st.windows).toEqual(['weekly'])
    expect(st.reason).toMatch(/^額度已達上限（每週額度）/)
    expect(st.reason).toContain('每週額度 11/19 18:00（台灣時間）重置')
    expect(st.at).toBe(first.at)
    expect(st.updatedAt).toBe(clock.toISOString())
    expect(st.interruptedRunIds).toEqual(first.interruptedRunIds)
    expect(st.history).toEqual([
      { at: first.at, reason: first.reason, windows: ['weekly'], hardLimit: [] },
    ])
    expect(st.snapshot.weekly?.status).toBe('rejected')
    expect(quotaPauseSchema.safeParse(st).success).toBe(true)
    // 畫面與 Telegram 會再收到一次 quota.paused（已達上限）
    const paused = events.filter((e) => e.type === 'quota.paused')
    expect(paused).toHaveLength(2)
    expect(paused[1]).toMatchObject({ pause: { hardLimit: ['weekly'] } })
    // 同樣的 rejected 再來一次：不再改、不再發
    await manager.observeRateLimit({ ...RECORDED, status: 'rejected', utilization: 0.9 })
    expect(events.filter((e) => e.type === 'quota.paused')).toHaveLength(2)
    // 存檔：重開後還是已達上限＋history
    await manager.close()
    const m2 = new AgentRunManager({
      directory: new FakeDirectory(),
      launcher: new FakeLauncher(),
      quota,
      store: new RuntimeStore(join(tmp, 'data')),
      bus: new EventBus(),
      settings: {
        maxConcurrent: 3,
        quotaPausePercent: 20,
        quotaPollMs: 60_000,
        cancelGraceMs: 200,
        defaultMode: 'claude',
        auth: 'oauth-token-env',
        containerWorkspace: '/workspace',
      },
      now,
    })
    await m2.init({ startPolling: false })
    expect(m2.quotaStatus().paused).toMatchObject({
      hardLimit: ['weekly'],
      history: [{ reason: first.reason }],
    })
    await m2.close()
  })

  it('fake 模式的工作送 rate_limit 事件不會改真的額度', async () => {
    await manager.startRun(KEYS[0]!, { prompt: 'x', mode: 'fake' })
    await settle()
    launcher.handle('r-1').emit({ type: 'rate_limit', ...RECORDED, utilization: 0.99 })
    await settle()
    await new Promise((r) => setTimeout(r, 100))
    expect(manager.quotaStatus().paused).toBeNull()
    expect((await quota.get()).weekly).toBeNull()
    expect(manager.getRun('r-1').status).toBe('running')
  })

  it('開發用 API：POST /api/dev/quota/rate-limit 送合成事件 → 暫停；額度來源是 fake 時 404', async () => {
    const app = Fastify()
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof ServiceError) {
        void reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } })
        return
      }
      void reply.code(500).send({ error: String(err) })
    })
    registerAgentRoutes(app, { manager, bus, devRoutes: true })
    const bad = await app.inject({
      method: 'POST',
      url: '/api/dev/quota/rate-limit',
      payload: { status: 'allowed', utilization: 88 },
    })
    expect(bad.statusCode).toBe(400)
    const res = await app.inject({
      method: 'POST',
      url: '/api/dev/quota/rate-limit',
      payload: {
        status: 'allowed_warning',
        window: 'seven_day',
        utilization: 0.88,
        resetsAt: RECORDED.resetsAt,
      },
    })
    expect(res.statusCode).toBe(200)
    const q = res.json<QuotaResponse>().quota
    expect(q.snapshot?.weekly?.remainingPercent).toBe(12)
    expect(q.paused?.windows).toEqual(['weekly'])
    const resume = await app.inject({ method: 'POST', url: '/api/quota/resume' })
    expect(resume.statusCode).toBe(409)
    // fake 額度不能送 rate_limit；claude-events 不能用 PUT /api/dev/quota
    const put = await app.inject({
      method: 'PUT',
      url: '/api/dev/quota',
      payload: { weeklyRemainingPercent: 50 },
    })
    expect(put.statusCode).toBe(404)
    await app.close()

    const fakeApp = Fastify()
    fakeApp.setErrorHandler((err, _req, reply) => {
      void reply.code(err instanceof ServiceError ? err.statusCode : 500).send({})
    })
    const m2 = new AgentRunManager({
      directory: new FakeDirectory(),
      launcher,
      quota: new FakeQuotaProvider(),
      store: new RuntimeStore(join(tmp, 'data2')),
      bus,
      settings: { ...manager.settings },
    })
    await m2.init({ startPolling: false })
    registerAgentRoutes(fakeApp, { manager: m2, bus, devRoutes: true })
    const notReal = await fakeApp.inject({
      method: 'POST',
      url: '/api/dev/quota/rate-limit',
      payload: { status: 'rejected' },
    })
    expect(notReal.statusCode).toBe(404)
    await fakeApp.close()
    await m2.close()
  })
})

describe('Telegram 額度暫停通知（真的額度）', () => {
  it('列出已達上限的額度與剩幾 %', () => {
    const snapshot: QuotaSnapshot = {
      source: 'claude-events',
      fiveHour: { remainingPercent: 70, resetsAt: null },
      weekly: { remainingPercent: 12, resetsAt: null },
      updatedAt: T0.toISOString(),
    }
    const text = formatQuotaPaused(
      {
        reason: 'x',
        windows: ['weekly'],
        hardLimit: ['seven_day_opus'],
        at: T0.toISOString(),
        snapshot,
        interruptedRunIds: ['r-1'],
      },
      'http://127.0.0.1:5173',
    )
    expect(text).toContain('已達上限：每週 Opus 額度')
    expect(text).toContain('每週額度剩 12%')
    expect(text.split('\n')[0]).toBe('⏸ 額度已達上限，所有 agent 已暫停')
    expect(text).not.toContain('額度不足')
  })

  it('已達上限：標題寫「已達上限」、重置時間用台灣時間；% 暫停才寫「額度不足」', () => {
    const resets = new Date(RECORDED.resetsAt * 1000).toISOString()
    const snapshot: QuotaSnapshot = {
      source: 'claude-events',
      fiveHour: null,
      weekly: { remainingPercent: 10, resetsAt: resets, status: 'rejected' },
      updatedAt: T0.toISOString(),
    }
    const base = {
      reason: 'x',
      windows: ['weekly' as const],
      at: T0.toISOString(),
      snapshot,
      interruptedRunIds: [],
    }
    const hard = formatQuotaPaused({ ...base, hardLimit: ['weekly'] }, 'http://x')
    expect(hard).toContain('⏸ 額度已達上限，所有 agent 已暫停')
    expect(hard).toContain('重置時間：每週額度 11/19 18:00（台灣時間）')
    expect(hard).toContain('重置後也不會自動繼續')
    expect(hard).not.toContain('額度不足')
    const low = formatQuotaPaused(
      {
        ...base,
        hardLimit: [],
        snapshot: { ...snapshot, weekly: { remainingPercent: 12, resetsAt: resets } },
      },
      'http://x',
    )
    expect(low.split('\n')[0]).toBe('⏸ 額度不足，所有 agent 已暫停')
    expect(low).not.toContain('重置時間')
  })

  it('暫停原因更新成已達上限：標成「暫停原因更新」並寫出原本的原因', () => {
    const resets = new Date(RECORDED.resetsAt * 1000).toISOString()
    const text = formatQuotaPaused(
      {
        reason: '額度已達上限（每週額度），全部暫停',
        windows: ['weekly'],
        hardLimit: ['weekly'],
        at: T0.toISOString(),
        updatedAt: T0.toISOString(),
        snapshot: {
          source: 'claude-events',
          fiveHour: null,
          weekly: { remainingPercent: 10, resetsAt: resets, status: 'rejected' },
          updatedAt: T0.toISOString(),
        },
        interruptedRunIds: ['r-1'],
        history: [
          {
            at: T0.toISOString(),
            reason: '額度不足（每週額度剩 12%，暫停線 20%），全部暫停，等使用者恢復',
            windows: ['weekly'],
            hardLimit: [],
          },
        ],
      },
      'http://x',
    )
    expect(text.split('\n')[0]).toBe('⏸ 額度已達上限（暫停原因更新），所有 agent 仍暫停中')
    expect(text).toContain('重置時間：每週額度 11/19 18:00（台灣時間）')
    expect(text).toContain('原本的暫停原因：額度不足（每週額度剩 12%')
  })
})
