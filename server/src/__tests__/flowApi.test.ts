import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { AddressInfo } from 'node:net'
import type {
  CaseResponse,
  FlowCase,
  InboxResponse,
  QuestionListResponse,
  RequirementVersionsResponse,
} from '@pixel-ai-office/shared'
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
import { CaseStore } from '../flow/caseStore.ts'
import { StoreFlowDirectory } from '../flow/flowDirectory.ts'
import { FlowEngine } from '../flow/flowEngine.ts'
import { waitFor } from './fakeAgents.ts'
import { FakeDocker } from './fakeDocker.ts'

/**
 * 流程引擎 API 整合測試：真的 CompanyService（假 docker）＋真的 runner 程序（agent-runner/src/main.ts，fake 模式），
 * 走 HTTP 開公司、開案、回答問題、確認規劃、結案，並用 SSE 收事件。
 */
// #88 之前的舊版設定（規劃書確認關卡）：舊公司照常運作；新部門的流程見 departmentRoles.test.ts
const templateDir = join(REPO_ROOT, 'server', 'src', '__tests__', 'fixtures', 'legacy-config')
const RUNNER = join(REPO_ROOT, 'agent-runner', 'src', 'main.ts')

let tmp: string
let app: FastifyInstance
let manager: AgentRunManager
let engine: FlowEngine

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'pao-flow-api-'))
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
  manager = new AgentRunManager({
    directory: new StoreCompanyDirectory(store, (id) => docker.containerName(id)),
    launcher: new LocalLauncher({ runnerPath: RUNNER }),
    quota: new FakeQuotaProvider(),
    store: new RuntimeStore(join(tmp, 'data')),
    bus,
    settings: {
      maxConcurrent: 3,
      quotaPausePercent: 20,
      quotaPollMs: 60_000,
      cancelGraceMs: 3000,
      defaultMode: 'fake',
      auth: 'none',
      containerWorkspace: '/workspace',
    },
  })
  engine = new FlowEngine({
    manager,
    bus,
    directory: new StoreFlowDirectory(store),
    store: new CaseStore(join(tmp, 'data')),
    settings: { maxRejects: 3, stuckMinutes: 30, reminderHours: 24, tickMs: 0, mode: 'fake' },
  })
  const service = new CompanyService({
    store,
    docker,
    template: await loadCompanyConfigDir(templateDir),
    templateDir,
    generateId: () => 'c-flow',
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
    flow: { engine, devRoutes: true },
  })
  await manager.init({ startPolling: false })
  await engine.init()
})

afterEach(async () => {
  await engine.close()
  await manager.close()
  await app.close()
  await rm(tmp, { recursive: true, force: true })
})

async function getCase(id: string): Promise<FlowCase> {
  return (await app.inject({ method: 'GET', url: `/api/cases/${id}` })).json<CaseResponse>().case
}

async function post(url: string, payload?: object) {
  return app.inject({ method: 'POST', url, ...(payload ? { payload } : {}) })
}

describe('流程引擎 API（真的 runner 程序，fake 模式）', () => {
  it('開案 → 需求問一題 → 回答 → 確認規劃（含一次驗證退件）→ 結案；SSE 收到案件事件', async () => {
    expect((await post('/api/companies', { name: '流程測試公司' })).statusCode).toBe(201)

    // SSE：用真的 HTTP 連線收事件
    await app.listen({ host: '127.0.0.1', port: 0 })
    const port = (app.server.address() as AddressInfo).port
    const controller = new AbortController()
    const sse: string[] = []
    const res = await fetch(`http://127.0.0.1:${port}/api/agents/stream`, {
      signal: controller.signal,
    })
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          sse.push(decoder.decode(value, { stream: true }))
        }
      } catch {
        // 中止
      }
    })()

    const bad = await post('/api/companies/c-flow/cases', { idea: '' })
    expect(bad.statusCode).toBe(400)
    expect(bad.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect((await post('/api/companies/nope/cases', { idea: 'x' })).statusCode).toBe(404)

    const created = await post('/api/companies/c-flow/cases', {
      title: '記帳小工具',
      idea: '做一個記帳的小工具',
      fake: {
        steps: 1,
        stepMs: 0,
        rules: [
          {
            department: 'requirements',
            nth: 1,
            decision: 'question',
            question: '這個功能給誰用？',
          },
          {
            department: 'verification',
            workItem: 1,
            nth: 1,
            decision: 'reject',
            rejectReason: '登出按鈕沒反應',
          },
        ],
      },
    })
    expect(created.statusCode, created.body).toBe(201)
    const caseId = created.json<CaseResponse>().case.id

    // 待你處理清單出現需求部門的問題
    const inbox = await waitFor(async () => {
      const r = (await app.inject({ method: 'GET', url: '/api/inbox' })).json<InboxResponse>()
      expect(r.questions).toHaveLength(1)
      return r
    }, 20_000)
    expect(inbox.questions[0]).toMatchObject({
      companyName: '流程測試公司',
      caseTitle: '記帳小工具',
      askedBy: { departmentId: 'requirements' },
      via: null,
      text: '這個功能給誰用？',
    })
    const qs = (
      await app.inject({ method: 'GET', url: '/api/questions' })
    ).json<QuestionListResponse>()
    expect(qs.questions.map((q) => q.id)).toEqual([inbox.questions[0]!.id])

    // 還沒到確認關卡就按確認 → 409
    expect((await post(`/api/cases/${caseId}/plan/approve`, {})).statusCode).toBe(409)

    const ans = await post(`/api/questions/${inbox.questions[0]!.id}/answer`, {
      answer: '給家裡的人用',
    })
    expect(ans.statusCode, ans.body).toBe(200)
    expect(
      (await post(`/api/questions/${inbox.questions[0]!.id}/answer`, { answer: '再答' }))
        .statusCode,
    ).toBe(409)

    await waitFor(
      async () => expect((await getCase(caseId)).status).toBe('waiting_plan_approval'),
      30_000,
    )
    const atGate = await getCase(caseId)
    const gate = atGate.gates.find((g) => g.status === 'open')!
    expect(gate.options).toHaveLength(3)
    const inbox2 = (await app.inject({ method: 'GET', url: '/api/inbox' })).json<InboxResponse>()
    expect(inbox2.gates.map((g) => g.id)).toEqual([gate.id])

    expect(
      (await post(`/api/cases/${caseId}/plan/approve`, { optionId: 'option-9' })).statusCode,
    ).toBe(400)
    expect(
      (await post(`/api/cases/${caseId}/plan/approve`, { optionId: 'option-1' })).statusCode,
    ).toBe(200)

    await waitFor(
      async () => expect((await getCase(caseId)).status).toBe('waiting_close_approval'),
      60_000,
    )
    const done = await getCase(caseId)
    const wi1 = done.steps
      .filter((s) => s.kind === 'main' && s.workItemId === 'wi-1')
      .map((s) => s.nodeId)
    expect(wi1).toEqual(['dev', 'verify', 'dev', 'verify', 'review'])
    // 真的 runner 交出的交付內容
    const report = done.handoffs.find(
      (h) => h.from.departmentId === 'verification' && h.kind === 'reject',
    )!
    expect(report.rejectReason).toBe('登出按鈕沒反應')
    expect(report.formatId).toBe('verification-report')

    expect((await post(`/api/cases/${caseId}/close/approve`)).statusCode).toBe(200)
    expect((await getCase(caseId)).status).toBe('closed')
    const list = (await app.inject({ method: 'GET', url: '/api/companies/c-flow/cases' })).json<{
      cases: Array<{ id: string; status: string }>
    }>()
    expect(list.cases).toEqual([expect.objectContaining({ id: caseId, status: 'closed' })])

    await waitFor(() => expect(sse.join('')).toContain('event: gate.resolved'), 5000)
    const text = sse.join('')
    for (const t of [
      'case.updated',
      'case.timeline',
      'handoff.created',
      'question.opened',
      'gate.opened',
    ]) {
      expect(text).toContain(`event: ${t}`)
    }
    controller.abort()
  }, 120_000)

  it('需求變更（圖 2，只影響工作項目 2）與文件對不上（文件錯）：HTTP 走完，版本紀錄看得到', async () => {
    expect((await post('/api/companies', { name: '規則測試公司' })).statusCode).toBe(201)
    const created = await post('/api/companies/c-flow/cases', {
      title: '記帳小工具',
      idea: '做一個記帳的小工具',
      fake: {
        steps: 1,
        stepMs: 0,
        rules: [
          {
            department: 'pm',
            stepKind: 'change-impact',
            impact: { workItems: [2], hours: 5, cost: 2500 },
          },
          {
            department: 'documentation',
            stepKind: 'copy',
            flow: 'dispatch-to-done',
            once: true,
            mismatches: [
              {
                document: '操作說明 第 1 節',
                says: '有匯出按鈕',
                reality: '沒有匯出按鈕',
                evidence: 'docs/manual.md',
              },
            ],
          },
          { department: 'pm', stepKind: 'mismatch-triage', classify: 'doc-wrong' },
        ],
      },
    })
    expect(created.statusCode, created.body).toBe(201)
    const caseId = created.json<CaseResponse>().case.id
    await waitFor(
      async () => expect((await getCase(caseId)).status).toBe('waiting_plan_approval'),
      30_000,
    )
    expect((await post(`/api/cases/${caseId}/plan/approve`, {})).statusCode).toBe(200)
    await waitFor(
      async () => expect((await getCase(caseId)).status).toBe('waiting_close_approval'),
      60_000,
    )
    expect((await post(`/api/cases/${caseId}/change-requests`, { change: '' })).statusCode).toBe(
      400,
    )
    const cr = await post(`/api/cases/${caseId}/change-requests`, {
      change: '報表要能依月份篩選',
      reason: '要看月報',
    })
    expect(cr.statusCode, cr.body).toBe(201)
    expect(
      (await post(`/api/cases/${caseId}/change-requests`, { change: '再改' })).statusCode,
    ).toBe(409)
    const crId = cr.json<CaseResponse>().case.changeRequests[0]!.id
    expect((await post(`/api/change-requests/${crId}/approve`, {})).statusCode).toBe(409)
    expect((await post('/api/change-requests/nope/approve', {})).statusCode).toBe(404)
    await waitFor(async () => {
      const r = (await app.inject({ method: 'GET', url: '/api/inbox' })).json<InboxResponse>()
      // 還沒決定前結案確認照舊開著，另外多一個需求變更關卡
      expect(r.gates.map((g) => g.kind).sort()).toEqual(['change', 'close'])
      expect(r.gates.find((g) => g.kind === 'change')!.detail).toContain('5 小時、2500 TWD')
    }, 30_000)
    expect((await post(`/api/change-requests/${crId}/approve`, { comment: '好' })).statusCode).toBe(
      200,
    )
    await waitFor(
      async () => expect((await getCase(caseId)).status).toBe('waiting_close_approval'),
      60_000,
    )
    const done = await getCase(caseId)
    const path = (wi: string) =>
      done.steps.filter((s) => s.kind === 'main' && s.workItemId === wi).map((s) => s.nodeId)
    expect(path('wi-1')).toEqual(['dev', 'verify', 'review'])
    expect(path('wi-2')).toEqual(['dev', 'verify', 'review', 'dev', 'verify', 'review'])
    const versions = (
      await app.inject({ method: 'GET', url: `/api/cases/${caseId}/requirements` })
    ).json<RequirementVersionsResponse>()
    expect(versions.current).toBe(2)
    expect(versions.versions.map((v) => [v.version, v.status])).toEqual([
      [1, 'superseded'],
      [2, 'current'],
    ])
    expect(versions.versions[1]!.reason).toContain('要看月報')
    expect(versions.changeRequests[0]).toMatchObject({ status: 'approved' })
    // 文件對不上：文件部門回報 → 專案經理判斷文件錯 → 文件部門改好
    await waitFor(async () => {
      const c = await getCase(caseId)
      expect(c.mismatches.map((m) => [m.document, m.classification, m.status])).toEqual([
        ['操作說明 第 1 節', 'doc-wrong', 'resolved'],
      ])
    }, 30_000)
    expect(
      (await app.inject({ method: 'GET', url: '/api/cases/nope/requirements' })).statusCode,
    ).toBe(404)
  }, 120_000)
})
