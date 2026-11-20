import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { AgentListResponse, AgentRun, QuotaResponse } from '@pixel-ai-office/shared'
import { AgentRunManager } from '../agents/agentRunManager.ts'
import { StoreCompanyDirectory } from '../agents/companyDirectory.ts'
import { EventBus } from '../agents/eventBus.ts'
import { FakeQuotaProvider } from '../agents/quota.ts'
import { LocalLauncher } from '../agents/runnerLauncher.ts'
import { RuntimeStore } from '../agents/runtimeStore.ts'
import { buildApp } from '../app.ts'
import { CompanyService } from '../companies/companyService.ts'
import { CompanyStore } from '../companies/companyStore.ts'
import { REPO_ROOT } from '../config.ts'
import { loadCompanyConfigDir } from '../configLoader.ts'
import { DockerManager } from '../docker/dockerManager.ts'
import { waitFor } from './fakeAgents.ts'
import { FakeDocker } from './fakeDocker.ts'

/**
 * API 整合測試：真的 CompanyService（假 docker）＋真的 runner 程序（agent-runner/src/main.ts，fake 模式，
 * 在主機上用 LocalLauncher 跑），走 HTTP 開公司、派工作、看狀態、SSE、額度暫停。
 */
const templateDir = join(REPO_ROOT, 'config', 'defaults')
const RUNNER = join(REPO_ROOT, 'agent-runner', 'src', 'main.ts')

let tmp: string
let app: FastifyInstance
let manager: AgentRunManager
let quota: FakeQuotaProvider

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'pao-agent-api-'))
  const fake = new FakeDocker()
  const docker = new DockerManager(
    {
      enabled: true,
      bin: 'docker',
      image: 'pixel-ai-office/company-base:dev',
      namePrefix: 'pao',
      credentialsFile: null,
      containerHome: '/home/node',
      containerWorkspace: '/workspace',
    },
    fake.runner,
  )
  const store = new CompanyStore(join(tmp, 'data'))
  const bus = new EventBus()
  quota = new FakeQuotaProvider()
  manager = new AgentRunManager({
    directory: new StoreCompanyDirectory(store, (id) => docker.containerName(id)),
    launcher: new LocalLauncher({ runnerPath: RUNNER }),
    quota,
    store: new RuntimeStore(join(tmp, 'data')),
    bus,
    settings: {
      maxConcurrent: 2,
      quotaPausePercent: 20,
      quotaPollMs: 60_000,
      cancelGraceMs: 3000,
      defaultMode: 'fake',
      auth: 'none',
      containerWorkspace: '/workspace',
    },
  })
  const service = new CompanyService({
    store,
    docker,
    template: await loadCompanyConfigDir(templateDir),
    templateDir,
    generateId: () => 'c-api',
    bus,
    hooks: {
      beforePause: (id) => manager.pauseCompany(id),
      afterResume: (id) => manager.resumeCompany(id),
      beforeArchive: (id) => manager.archiveCompany(id),
    },
  })
  app = buildApp({
    service,
    version: '0.0.0-test',
    dockerEnabled: true,
    agents: { manager, bus, devRoutes: true, heartbeatMs: 1000 },
  })
  await manager.init({ startPolling: false })
})

afterEach(async () => {
  await manager.close()
  await app.close()
  await rm(tmp, { recursive: true, force: true })
})

const runUrl = (dept: string, agent: string) =>
  `/api/companies/c-api/departments/${dept}/agents/${agent}/runs`

async function startRun(dept: string, agent: string, fake: object): Promise<AgentRun> {
  const res = await app.inject({
    method: 'POST',
    url: runUrl(dept, agent),
    payload: { prompt: '測試工作', fake },
  })
  expect(res.statusCode, res.body).toBe(202)
  return res.json<{ run: AgentRun }>().run
}

async function agents(): Promise<AgentListResponse> {
  return (
    await app.inject({ method: 'GET', url: '/api/companies/c-api/agents' })
  ).json<AgentListResponse>()
}

describe('agent API（真的 runner 程序，fake 模式）', () => {
  beforeEach(async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/companies',
      payload: { name: '測試公司' },
    })
    expect(res.statusCode).toBe(201)
  })

  it('列出公司的 17 個 agent（#88、#92），一開始都閒置', async () => {
    const res = await agents()
    expect(res.agents).toHaveLength(17)
    expect(res.agents.every((a) => a.state === 'idle')).toBe(true)
    expect(res.slots).toEqual({ used: 0, max: 2, queued: 0 })
    expect(res).toMatchObject({ defaultMode: 'fake', auth: 'none' })
  })

  it('派 3 件（名額 2）：2 件跑、1 件排隊；做完都成功；事件可查', async () => {
    const fake = { steps: 2, stepMs: 80, jitter: false }
    const a = await startRun('research', 'requirement-research', fake)
    await startRun('research', 'tech-research', fake)
    const c = await startRun('development', 'backend-engineer', {
      ...fake,
      outcome: 'needs-user-input',
      question: '用哪個資料庫？',
    })
    let list = await agents()
    expect(list.slots).toMatchObject({ used: 2, queued: 1 })
    expect(list.agents.find((x) => x.agentId === 'backend-engineer')).toMatchObject({
      state: 'queued',
      queuePosition: 1,
    })

    await waitFor(async () => {
      const r = (await app.inject({ method: 'GET', url: `/api/runs/${c.id}` })).json<{
        run: AgentRun
      }>().run
      expect(r.status).toBe('waiting_user')
    }, 10_000)
    list = await agents()
    expect(list.agents.find((x) => x.agentId === 'backend-engineer')).toMatchObject({
      state: 'waiting_user',
      question: '用哪個資料庫？',
    })
    const ra = (await app.inject({ method: 'GET', url: `/api/runs/${a.id}` })).json<{
      run: AgentRun
    }>().run
    expect(ra).toMatchObject({ status: 'succeeded', outcome: 'ok' })
    expect(ra.usage.inputTokens).toBeGreaterThan(0)
    const evs = (await app.inject({ method: 'GET', url: `/api/runs/${a.id}/events` })).json<{
      events: Array<{ type: string }>
    }>().events
    expect(evs[0]?.type).toBe('session.started')
    expect(evs.at(-1)?.type).toBe('session.finished')
    const runs = (await app.inject({ method: 'GET', url: '/api/runs?companyId=c-api' })).json<{
      runs: AgentRun[]
    }>()
    expect(runs.runs).toHaveLength(3)
  })

  it('錯誤：空 prompt 400、沒有的 agent 404、claude 模式（沒登入）409、同一個 agent 重複 409', async () => {
    expect(
      (await app.inject({ method: 'POST', url: runUrl('pm', 'pm-1'), payload: { prompt: '' } }))
        .statusCode,
    ).toBe(400)
    expect(
      (await app.inject({ method: 'POST', url: runUrl('pm', 'nobody'), payload: { prompt: 'x' } }))
        .statusCode,
    ).toBe(404)
    const claude = await app.inject({
      method: 'POST',
      url: runUrl('pm', 'pm-1'),
      payload: { prompt: 'x', mode: 'claude' },
    })
    expect(claude.statusCode).toBe(409)
    expect(claude.json<{ error: { code: string } }>().error.code).toBe('CLAUDE_NOT_LOGGED_IN')
    await startRun('pm', 'pm-1', { steps: 5, stepMs: 200 })
    expect(
      (await app.inject({ method: 'POST', url: runUrl('pm', 'pm-1'), payload: { prompt: 'x' } }))
        .statusCode,
    ).toBe(409)
  })

  it('額度：設 15% → 暫停（正在跑的停掉）；額度回來後按恢復才繼續', async () => {
    const run = await startRun('pm', 'pm-1', { steps: 20, stepMs: 200 })
    await waitFor(async () => {
      expect((await agents()).agents.find((x) => x.agentId === 'pm-1')?.state).toBe('running')
    })
    const set = await app.inject({
      method: 'PUT',
      url: '/api/dev/quota',
      payload: { fiveHourRemainingPercent: 15 },
    })
    expect(set.statusCode).toBe(200)
    expect(set.json<QuotaResponse>().quota.paused?.windows).toEqual(['fiveHour'])
    await waitFor(async () => {
      const r = (await app.inject({ method: 'GET', url: `/api/runs/${run.id}` })).json<{
        run: AgentRun
      }>().run
      expect(r).toMatchObject({ status: 'paused', pausedReason: 'quota' })
    }, 10_000)
    const still = await app.inject({ method: 'POST', url: '/api/quota/resume' })
    expect(still.statusCode).toBe(409)
    await app.inject({
      method: 'PUT',
      url: '/api/dev/quota',
      payload: { fiveHourRemainingPercent: 90 },
    })
    const ok = await app.inject({ method: 'POST', url: '/api/quota/resume' })
    expect(ok.statusCode).toBe(200)
    expect(ok.json<QuotaResponse>().quota.paused).toBeNull()
    await waitFor(async () => {
      const r = (await app.inject({ method: 'GET', url: `/api/runs/${run.id}` })).json<{
        run: AgentRun
      }>().run
      expect(r).toMatchObject({ status: 'running', attempt: 2 })
    })
    await app.inject({ method: 'POST', url: `/api/runs/${run.id}/cancel` })
    await waitFor(async () => {
      const r = (await app.inject({ method: 'GET', url: `/api/runs/${run.id}` })).json<{
        run: AgentRun
      }>().run
      expect(r.status).toBe('cancelled')
    }, 10_000)
  })

  it('暫停公司：正在跑的停掉並標成 paused（company）；恢復後重新開始', async () => {
    const run = await startRun('pm', 'pm-1', { steps: 20, stepMs: 200 })
    await waitFor(async () => {
      expect((await agents()).agents.find((x) => x.agentId === 'pm-1')?.state).toBe('running')
    })
    expect(
      (await app.inject({ method: 'POST', url: '/api/companies/c-api/pause' })).statusCode,
    ).toBe(200)
    const r1 = (await app.inject({ method: 'GET', url: `/api/runs/${run.id}` })).json<{
      run: AgentRun
    }>().run
    expect(r1).toMatchObject({ status: 'paused', pausedReason: 'company' })
    expect(
      (await app.inject({ method: 'POST', url: '/api/companies/c-api/resume' })).statusCode,
    ).toBe(200)
    await waitFor(async () => {
      const r = (await app.inject({ method: 'GET', url: `/api/runs/${run.id}` })).json<{
        run: AgentRun
      }>().run
      expect(r).toMatchObject({ status: 'running', attempt: 2 })
    })
  })

  it('SSE：收到 ready、agent.status、run.event、slots.updated', async () => {
    await app.listen({ host: '127.0.0.1', port: 0 })
    const addr = app.server.address()
    if (addr === null || typeof addr === 'string') throw new Error('沒有位址')
    const controller = new AbortController()
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/agents/stream`, {
      signal: controller.signal,
    })
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let text = ''
    const seen = new Set<string>()
    const read = (async () => {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
        for (const m of text.matchAll(/^event: (.+)$/gm)) seen.add(m[1] ?? '')
        if (
          ['ready', 'agent.status', 'run.event', 'slots.updated', 'run.updated'].every((e) =>
            seen.has(e),
          ) &&
          text.includes('"type":"session.finished"')
        )
          break
      }
    })()
    await waitFor(() => expect(seen.has('ready')).toBe(true))
    await startRun('pm', 'pm-1', { steps: 1, stepMs: 20 })
    await Promise.race([read, new Promise((resolve) => setTimeout(resolve, 8000))])
    controller.abort()
    expect([...seen]).toEqual(
      expect.arrayContaining([
        'ready',
        'agent.status',
        'run.event',
        'slots.updated',
        'run.updated',
      ]),
    )
    expect(text).toMatch(/"type":"tool.started"/)
  })

  it('SSE：暫停／恢復／改優先／封存公司都推 company.updated／company.archived（帶完整公司資料）', async () => {
    await app.listen({ host: '127.0.0.1', port: 0 })
    const addr = app.server.address()
    if (addr === null || typeof addr === 'string') throw new Error('沒有位址')
    const controller = new AbortController()
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/agents/stream`, {
      signal: controller.signal,
    })
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let text = ''
    const events: Array<{
      type: string
      change?: string
      company: { id: string; status: string; priority: boolean }
    }> = []
    const read = (async () => {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
        const blocks = text.split('\n\n')
        text = blocks.pop() ?? ''
        for (const b of blocks) {
          const ev = /^event: (.+)$/m.exec(b)?.[1]
          const data = /^data: (.+)$/m.exec(b)?.[1]
          if (ev === 'ready')
            events.push({ type: 'ready', company: { id: '', status: '', priority: false } })
          if (data && (ev === 'company.updated' || ev === 'company.archived'))
            events.push(JSON.parse(data))
        }
        if (events.some((e) => e.type === 'company.archived')) break
      }
    })()
    await waitFor(() => expect(events.some((e) => e.type === 'ready')).toBe(true))
    await app.inject({ method: 'POST', url: '/api/companies/c-api/pause' })
    await app.inject({ method: 'POST', url: '/api/companies/c-api/resume' })
    await app.inject({
      method: 'PUT',
      url: '/api/companies/c-api/priority',
      payload: { priority: true },
    })
    await app.inject({ method: 'DELETE', url: '/api/companies/c-api' })
    await Promise.race([read, new Promise((resolve) => setTimeout(resolve, 5000))])
    controller.abort()
    const got = events.filter((e) => e.type !== 'ready')
    expect(got.map((e) => `${e.type}:${e.change ?? ''}:${e.company.status}`)).toEqual([
      'company.updated:paused:paused',
      'company.updated:resumed:active',
      'company.updated:priority:active',
      'company.archived::archived',
    ])
    expect(got[2]?.company).toMatchObject({ id: 'c-api', priority: true })
  })
})
