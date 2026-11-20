import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { platformEventSchema } from '@pixel-ai-office/shared'
import type { CompanyRecord, OfficeLayoutResponse, PlatformEvent } from '@pixel-ai-office/shared'
import { EventBus } from '../agents/eventBus.ts'
import { buildApp } from '../app.ts'
import { CompanyService } from '../companies/companyService.ts'
import { CompanyStore } from '../companies/companyStore.ts'
import { REPO_ROOT } from '../config.ts'
import type { DockerSettings } from '../config.ts'
import { loadCompanyConfigDir } from '../configLoader.ts'
import { DockerManager } from '../docker/dockerManager.ts'
import { FakeDocker } from './fakeDocker.ts'

const templateDir = join(REPO_ROOT, 'config', 'defaults')

let tmp: string
let fake: FakeDocker
let app: FastifyInstance
let store: CompanyStore

async function setup(dockerOver: Partial<DockerSettings> = {}): Promise<void> {
  const credentialsFile = join(tmp, 'dummy-credentials.json')
  await writeFile(credentialsFile, '{"dummy":true}')
  const docker = new DockerManager(
    {
      enabled: true,
      bin: 'docker',
      image: 'pixel-ai-office/company-base:dev',
      namePrefix: 'pao',
      credentialsFile,
      containerHome: '/home/node',
      containerWorkspace: '/workspace',
      ...dockerOver,
    },
    fake.runner,
  )
  store = new CompanyStore(join(tmp, 'data'))
  let n = 0
  const service = new CompanyService({
    store,
    docker,
    template: await loadCompanyConfigDir(templateDir),
    templateDir,
    generateId: () => `c-test${++n}`,
  })
  app = buildApp({ service, version: '0.0.0-test', dockerEnabled: docker.enabled })
}

async function create(body: unknown): Promise<CompanyRecord> {
  const res = await app.inject({ method: 'POST', url: '/api/companies', payload: body as object })
  expect(res.statusCode).toBe(201)
  return res.json<{ company: CompanyRecord }>().company
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'pao-api-test-'))
  await mkdir(tmp, { recursive: true })
  fake = new FakeDocker()
})

afterEach(async () => {
  await app.close()
  await rm(tmp, { recursive: true, force: true })
})

describe('REST API', () => {
  it('GET /api/health', async () => {
    await setup()
    const res = await app.inject({ method: 'GET', url: '/api/health' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      status: 'ok',
      version: '0.0.0-test',
      docker: { enabled: true },
    })
  })

  it('一開始沒有公司', async () => {
    await setup()
    const res = await app.inject({ method: 'GET', url: '/api/companies' })
    expect(res.json()).toEqual({ companies: [] })
  })

  it('開公司：從範本建立、複製設定、建立並啟動容器、自動排樓層', async () => {
    await setup()
    const a = await create({ name: '甲公司' })
    expect(a).toMatchObject({
      id: 'c-test1',
      name: '甲公司',
      floor: 1,
      status: 'active',
      priority: false,
      settings: { requireUserConfirmPlan: true },
      templateId: 'default',
      container: { name: 'pao-company-c-test1', state: 'running', lastError: null },
    })
    const b = await create({
      name: '乙公司',
      id: 'beta',
      priority: true,
      settings: { requireUserConfirmPlan: false },
    })
    expect(b).toMatchObject({
      id: 'beta',
      floor: 2,
      priority: true,
      settings: { requireUserConfirmPlan: false },
    })

    const files = await readdir(store.configDir('beta'))
    // fake-scenario.json 是選用的假 agent 劇本（#64），範本有就一起複製；
    // config-version.json 記錄部門分工是哪一版（#89 一鍵升級用）
    expect(files.sort()).toEqual([
      'company.json',
      'config-version.json',
      'departments.json',
      'fake-scenario.json',
      'flows.json',
      'layout.json',
      'prompts',
    ])
    // 部門工作說明（#65）整個 prompts/ 一起複製
    expect(await readdir(join(store.configDir('beta'), 'prompts'))).toEqual(
      expect.arrayContaining(['_preamble.md', 'pm.md', 'tech-research.md', 'documentation.md']),
    )
    expect(await readdir(store.companyDir('beta'))).toEqual(
      expect.arrayContaining(['company.json', 'workspace']),
    )

    const list = (await app.inject({ method: 'GET', url: '/api/companies' })).json<{
      companies: CompanyRecord[]
    }>()
    expect(list.companies.map((c) => c.id)).toEqual(['c-test1', 'beta'])
  })

  it('開公司時把工作區初始化成 git 倉庫（main＋初始提交，#70）；失敗不讓開公司失敗、記在 lastError', async () => {
    await setup()
    const a = await create({ name: '甲公司' })
    expect(a.container).toMatchObject({ state: 'running', lastError: null })
    expect(fake.execs).toHaveLength(1)
    const args = fake.execs[0]!
    expect(args.slice(0, 4)).toEqual(['exec', '--workdir', '/workspace', 'pao-company-c-test1'])
    const script = args.at(-1)!
    expect(script).toContain('if [ -e .git ]; then echo exists; exit 0; fi')
    expect(script).toContain('init -q -b main')
    expect(script).toContain('commit -q --allow-empty')
    // 恢復時也會檢查（已經是倉庫就不動，由指令本身判斷）
    await app.inject({ method: 'POST', url: '/api/companies/c-test1/pause' })
    await app.inject({ method: 'POST', url: '/api/companies/c-test1/resume' })
    expect(fake.execs).toHaveLength(2)

    fake.execFails = true
    const b = await create({ name: '乙公司' })
    expect(b.status).toBe('active')
    expect(b.container.state).toBe('running')
    expect(b.container.lastError).toContain('工作區沒有初始化成 git 倉庫')
  })

  it('暫停 → 恢復 → 封存（DELETE = 封存，資料保留、預設不顯示）', async () => {
    await setup()
    const c = await create({ name: '甲公司', id: 'acme' })

    let res = await app.inject({ method: 'POST', url: `/api/companies/${c.id}/pause` })
    expect(res.json()).toMatchObject({
      company: { status: 'paused', container: { state: 'exited' } },
    })

    res = await app.inject({ method: 'POST', url: `/api/companies/${c.id}/resume` })
    expect(res.json()).toMatchObject({
      company: { status: 'active', container: { state: 'running' } },
    })

    res = await app.inject({ method: 'DELETE', url: `/api/companies/${c.id}` })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      company: { status: 'archived', container: { state: 'missing' } },
    })
    // 容器刪了，家目錄 volume 與工作區保留
    expect(fake.containers.size).toBe(0)
    expect(fake.volumes.has('pao-company-acme-home')).toBe(true)
    expect(await readdir(store.companyDir('acme'))).toContain('workspace')

    const visible = (await app.inject({ method: 'GET', url: '/api/companies' })).json<{
      companies: unknown[]
    }>()
    expect(visible.companies).toHaveLength(0)
    const all = (
      await app.inject({ method: 'GET', url: '/api/companies?includeArchived=true' })
    ).json<{ companies: CompanyRecord[] }>()
    expect(all.companies.map((x) => x.status)).toEqual(['archived'])

    res = await app.inject({ method: 'POST', url: `/api/companies/${c.id}/resume` })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: { code: 'COMPANY_ARCHIVED' } })
  })

  it('Docker 沒開：公司照樣建立，容器標成 error；Docker 好了按恢復會補建容器', async () => {
    await setup()
    fake.daemonDown = true
    const c = await create({ name: '甲公司', id: 'acme' })
    expect(c.container.state).toBe('error')
    expect(c.container.lastError).toMatch(/連不到 Docker/)

    fake.daemonDown = false
    const res = await app.inject({ method: 'POST', url: '/api/companies/acme/resume' })
    expect(res.json()).toMatchObject({
      company: { status: 'active', container: { state: 'running', lastError: null } },
    })
  })

  it('關掉 Docker：容器狀態 disabled，不呼叫 docker', async () => {
    await setup({ enabled: false })
    const c = await create({ name: '甲公司' })
    expect(c.container.state).toBe('disabled')
    expect(fake.calls).toHaveLength(0)
  })

  it('錯誤請求：中文訊息', async () => {
    await setup()
    let res = await app.inject({ method: 'POST', url: '/api/companies', payload: { name: '' } })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST', message: '開公司的資料不對' },
    })

    res = await app.inject({
      method: 'POST',
      url: '/api/companies',
      payload: { name: 'x', id: '../evil' },
    })
    expect(res.statusCode).toBe(400)

    await create({ name: '甲', id: 'acme' })
    res = await app.inject({
      method: 'POST',
      url: '/api/companies',
      payload: { name: '乙', id: 'acme' },
    })
    expect(res.statusCode).toBe(409)

    res = await app.inject({ method: 'POST', url: '/api/companies/nobody/pause' })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toMatchObject({
      error: { code: 'COMPANY_NOT_FOUND', message: '找不到公司「nobody」' },
    })

    res = await app.inject({ method: 'POST', url: '/api/companies/acme/explode' })
    expect(res.statusCode).toBe(404)

    res = await app.inject({ method: 'GET', url: '/api/nothing' })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toMatchObject({ error: { code: 'NOT_FOUND' } })
  })

  it('PUT /api/companies/:id/priority：設定／取消優先（#67），格式錯 400、封存後 409', async () => {
    await setup()
    const c = await create({ name: '甲公司', id: 'acme' })
    let res = await app.inject({
      method: 'PUT',
      url: '/api/companies/acme/priority',
      payload: { priority: true },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json<{ company: CompanyRecord }>().company).toMatchObject({
      id: 'acme',
      priority: true,
      status: 'active',
      container: { state: 'running' },
    })
    expect((await store.get('acme'))?.priority).toBe(true)
    // 不動容器：沒有停止或刪除容器
    expect(fake.calls.filter((a) => a.includes('stop') || a.includes('rm'))).toHaveLength(0)

    res = await app.inject({
      method: 'PUT',
      url: '/api/companies/acme/priority',
      payload: { priority: false },
    })
    expect(res.json<{ company: CompanyRecord }>().company.priority).toBe(false)

    res = await app.inject({
      method: 'PUT',
      url: '/api/companies/acme/priority',
      payload: { priority: 'yes' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } })

    res = await app.inject({
      method: 'PUT',
      url: '/api/companies/nope/priority',
      payload: { priority: true },
    })
    expect(res.statusCode).toBe(404)

    await app.inject({ method: 'POST', url: `/api/companies/${c.id}/archive` })
    res = await app.inject({
      method: 'PUT',
      url: '/api/companies/acme/priority',
      payload: { priority: true },
    })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: { code: 'COMPANY_ARCHIVED' } })
  })

  it('改優先後通知 agent 執行層重排隊伍（沒變就不通知）', async () => {
    const calls: string[] = []
    const service = new CompanyService({
      store: new CompanyStore(join(tmp, 'data2')),
      docker: new DockerManager(
        {
          enabled: false,
          bin: 'docker',
          image: 'x',
          namePrefix: 'pao',
          credentialsFile: null,
          containerHome: '/home/node',
          containerWorkspace: '/workspace',
        },
        fake.runner,
      ),
      template: await loadCompanyConfigDir(templateDir),
      templateDir,
      hooks: { afterPriorityChange: async (id) => void calls.push(id) },
    })
    app = buildApp({ service, version: 't', dockerEnabled: false })
    await create({ name: '甲公司', id: 'acme' })
    await service.setPriority('acme', { priority: true })
    await service.setPriority('acme', { priority: true })
    expect(calls).toEqual(['acme'])
  })

  it('每個改公司的動作都發事件：開公司、暫停、恢復、設／取消優先、封存（POST archive 與 DELETE）；沒變、失敗不發', async () => {
    const events: PlatformEvent[] = []
    const bus = new EventBus()
    bus.subscribe((m) => events.push(m.event))
    let n = 0
    const service = new CompanyService({
      store: new CompanyStore(join(tmp, 'data3')),
      docker: new DockerManager(
        {
          enabled: false,
          bin: 'docker',
          image: 'x',
          namePrefix: 'pao',
          credentialsFile: null,
          containerHome: '/home/node',
          containerWorkspace: '/workspace',
        },
        fake.runner,
      ),
      template: await loadCompanyConfigDir(templateDir),
      templateDir,
      generateId: () => `c-ev${++n}`,
      bus,
    })
    app = buildApp({ service, version: 't', dockerEnabled: false })
    const a = await create({ name: '甲公司' })
    const b = await create({ name: '乙公司', priority: true })
    await app.inject({ method: 'POST', url: `/api/companies/${a.id}/pause` })
    await app.inject({ method: 'POST', url: `/api/companies/${a.id}/resume` })
    await app.inject({
      method: 'PUT',
      url: `/api/companies/${a.id}/priority`,
      payload: { priority: true },
    })
    await app.inject({
      method: 'PUT',
      url: `/api/companies/${a.id}/priority`,
      payload: { priority: true },
    })
    await app.inject({
      method: 'PUT',
      url: `/api/companies/${a.id}/priority`,
      payload: { priority: false },
    })
    await app.inject({ method: 'POST', url: `/api/companies/${a.id}/archive` })
    await app.inject({ method: 'DELETE', url: `/api/companies/${b.id}` })
    // 已封存的再暫停 → 409，不發事件
    expect(
      (await app.inject({ method: 'POST', url: `/api/companies/${b.id}/pause` })).statusCode,
    ).toBe(409)
    const summary = events.map((e) =>
      e.type === 'company.updated'
        ? `${e.change}:${e.company.id}:${e.company.status}:${e.company.priority}`
        : e.type === 'company.archived'
          ? `archived:${e.company.id}:${e.company.status}`
          : e.type,
    )
    expect(summary).toEqual([
      `created:${a.id}:active:false`,
      `created:${b.id}:active:true`,
      `paused:${a.id}:paused:false`,
      `resumed:${a.id}:active:false`,
      `priority:${a.id}:active:true`,
      `priority:${a.id}:active:false`,
      `archived:${a.id}:archived`,
      `archived:${b.id}:archived`,
    ])
    // 事件格式符合共用 schema（畫面直接拿來換掉那一筆）
    for (const e of events) expect(platformEventSchema.safeParse(e).success).toBe(true)
    if (events[0]?.type === 'company.updated') {
      expect(events[0].company).toMatchObject({ name: '甲公司', container: { state: 'disabled' } })
    }
  })

  it('GET /api/companies/:id/office：回傳這家公司的格局與部門（#66）', async () => {
    await setup()
    const c = await create({ name: '辦公室測試' })
    const res = await app.inject({ method: 'GET', url: `/api/companies/${c.id}/office` })
    expect(res.statusCode).toBe(200)
    const body = res.json<OfficeLayoutResponse>()
    expect(body.companyId).toBe(c.id)
    expect(body.companyName).toBe('辦公室測試')
    expect(body.layout.grid).toEqual({ width: 41, height: 23 })
    expect(body.layout.zones.map((z) => z.kind)).toEqual(
      expect.arrayContaining(['department', 'pantry', 'meeting', 'catBed']),
    )
    expect(body.departments.find((d) => d.id === 'research')?.agents.map((a) => a.id)).toEqual([
      'requirement-research',
      'tech-research',
    ])

    const missing = await app.inject({ method: 'GET', url: '/api/companies/nope/office' })
    expect(missing.statusCode).toBe(404)
    expect(missing.json()).toMatchObject({ error: { code: 'COMPANY_NOT_FOUND' } })
  })
})
