import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import type {
  AgentStatus,
  CompanyRecord,
  QuotaStatus,
  UpgradeStatusResponse,
} from '@pixel-ai-office/shared'

// 大樓總覽頁（#67）：用假 API 測公司管理、待你處理、額度暫停與恢復、即時事件（Canvas 用替身）

vi.mock('@/office/sprites', async (orig) => {
  const real = await orig<typeof import('@/office/sprites')>()
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const pack = JSON.parse(
    readFileSync(join(process.cwd(), 'public/assets/packs/default/pack.json'), 'utf8'),
  ) as unknown
  return {
    ...real,
    loadAssetPack: async () => ({ pack, baseUrl: '/', images: {} }),
  }
})

import BuildingView from '../views/BuildingView.vue'
import { upgradePreview } from './upgradeFixtures'

const T0 = '2026-11-19T00:00:00.000Z'

function company(id: string, over: Partial<CompanyRecord> = {}): CompanyRecord {
  return {
    schemaVersion: 1,
    id,
    name: `公司${id}`,
    floor: 1,
    status: 'active',
    priority: false,
    settings: { requireUserConfirmPlan: true, escalationPolicy: 'reassign-then-ask-user' },
    templateId: 'default',
    createdAt: T0,
    updatedAt: T0,
    container: { name: `pao-company-${id}`, state: 'running', lastError: null },
    source: null,
    timeline: [],
    environment: { envs: [], image: null, probe: null, detected: null },
    ...over,
  }
}

function agent(companyId: string, agentId: string, state: AgentStatus['state']): AgentStatus {
  return {
    companyId,
    departmentId: 'dev',
    agentId,
    departmentName: '開發',
    agentName: agentId,
    toolProfile: null,
    promptFile: null,
    sdkTools: [],
    state,
    queuePosition: null,
    runId: null,
    activity: null,
    question: null,
    waitingFor: null,
    pausedReason: null,
    lastOutcome: null,
    updatedAt: T0,
  }
}

const QUOTA_PAUSED: QuotaStatus = {
  pauseAtPercent: 20,
  snapshot: {
    source: 'fake',
    fiveHour: { remainingPercent: 12, resetsAt: null },
    weekly: { remainingPercent: 80, resetsAt: null },
    updatedAt: T0,
  },
  paused: {
    reason: '額度不足',
    windows: ['fiveHour'],
    at: T0,
    snapshot: {
      source: 'fake',
      fiveHour: { remainingPercent: 12, resetsAt: null },
      weekly: { remainingPercent: 80, resetsAt: null },
      updatedAt: T0,
    },
    interruptedRunIds: [],
  },
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** 假 EventSource：測試裡手動送事件 */
class FakeEventSource {
  static last: FakeEventSource | null = null
  readyState = 1
  onerror: (() => void) | null = null
  listeners = new Map<string, Array<(ev: MessageEvent<string>) => void>>()
  constructor(public url: string) {
    FakeEventSource.last = this
  }
  addEventListener(type: string, fn: (ev: MessageEvent<string>) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
  }
  emit(type: string, data: unknown): void {
    for (const fn of this.listeners.get(type) ?? [])
      fn({ data: JSON.stringify(data) } as MessageEvent<string>)
  }
  close(): void {
    this.readyState = 2
  }
}

interface ServerState {
  companies: CompanyRecord[]
  agents: AgentStatus[]
  quota: QuotaStatus
  /** 部門分工升級狀態（#89） */
  upgrade?: UpgradeStatusResponse['companies']
}

let server: ServerState
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>
const calls: Array<{ method: string; url: string; body: unknown }> = []

function routeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input)
  const method = init?.method ?? 'GET'
  const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined
  calls.push({ method, url, body })
  // 部門分工升級狀態（#89）
  if (method === 'GET' && url === '/api/companies/upgrade-status')
    return Promise.resolve(json({ templateVersion: 'cfg-new', companies: server.upgrade ?? [] }))
  if (method === 'GET' && url === '/api/companies/a/upgrade/preview')
    return Promise.resolve(json(upgradePreview()))
  if (method === 'GET' && url.startsWith('/api/companies'))
    return Promise.resolve(json({ companies: server.companies }))
  if (method === 'GET' && url === '/api/agents')
    return Promise.resolve(
      json({
        agents: server.agents,
        slots: { used: 1, max: 3, queued: 2 },
        quota: server.quota,
        defaultMode: 'fake',
        auth: 'none',
      }),
    )
  if (method === 'GET' && url === '/api/inbox')
    return Promise.resolve(
      json({
        questions: [
          {
            id: 'q1',
            caseId: 'case-a',
            companyId: 'a',
            kind: 'agent',
            askedBy: { departmentId: 'requirements', agentId: 'r1' },
            via: null,
            text: '要不要做手機版？',
            status: 'open',
            answer: null,
            stepId: null,
            workItemId: null,
            note: null,
            choices: [],
            createdAt: T0,
            companyName: '公司a',
            caseTitle: '甲案',
          },
        ],
        gates: [],
      }),
    )
  if (method === 'GET' && url === '/api/cases')
    return Promise.resolve(
      json({
        cases: [
          {
            id: 'case-a',
            companyId: 'a',
            title: '甲案',
            status: 'active',
            flowId: 'requirement-to-plan',
            openQuestions: 1,
            openGates: 0,
            workItems: { total: 0, done: 0 },
            requirementVersion: null,
            createdAt: T0,
            updatedAt: T0,
          },
        ],
      }),
    )
  if (method === 'POST' && url === '/api/companies') {
    const c = company('n', {
      name: (body as { name: string }).name,
      createdAt: '2026-11-19T05:00:00.000Z',
    })
    server.companies = [...server.companies, c]
    return Promise.resolve(json({ company: c }, 201))
  }
  const act = /^\/api\/companies\/([^/]+)\/(pause|resume|archive)$/.exec(url)
  if (method === 'POST' && act) {
    const [, id, a] = act
    server.companies = server.companies.map((c) =>
      c.id === id
        ? { ...c, status: a === 'pause' ? 'paused' : a === 'resume' ? 'active' : 'archived' }
        : c,
    )
    return Promise.resolve(json({ company: server.companies.find((c) => c.id === id) }))
  }
  const prio = /^\/api\/companies\/([^/]+)\/priority$/.exec(url)
  if (method === 'PUT' && prio) {
    server.companies = server.companies.map((c) =>
      c.id === prio[1] ? { ...c, priority: (body as { priority: boolean }).priority } : c,
    )
    return Promise.resolve(json({ company: server.companies.find((c) => c.id === prio[1]) }))
  }
  if (method === 'POST' && url === '/api/quota/resume') {
    if (server.quota.snapshot!.fiveHour!.remainingPercent <= 20)
      return Promise.resolve(
        json({ error: { code: 'QUOTA_STILL_LOW', message: '額度還是太低，不能恢復' } }, 409),
      )
    server.quota = { ...server.quota, paused: null }
    return Promise.resolve(json({ quota: server.quota }))
  }
  return Promise.resolve(json({ error: { code: 'NOT_FOUND', message: `沒有 ${url}` } }, 404))
}

async function mountView(): Promise<VueWrapper> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: BuildingView },
      { path: '/:p(.*)*', component: { template: '<div />' } },
    ],
  })
  await router.push('/')
  const w = mount(BuildingView, {
    global: {
      plugins: [router],
      stubs: {
        BuildingCanvas: {
          template: '<div class="canvas-stub" :data-label="label" />',
          props: ['label'],
        },
      },
    },
  })
  await flushPromises()
  return w
}

beforeEach(() => {
  setActivePinia(createPinia())
  calls.length = 0
  server = {
    companies: [
      company('a', { createdAt: '2026-11-19T01:00:00.000Z' }),
      company('b', { createdAt: '2026-11-19T02:00:00.000Z', priority: true }),
      company('c', { createdAt: '2026-11-19T03:00:00.000Z', status: 'paused' }),
    ],
    agents: [
      agent('a', 'a1', 'waiting_user'),
      agent('b', 'b1', 'running'),
      agent('b', 'b2', 'queued'),
      agent('c', 'c1', 'idle'),
    ],
    quota: QUOTA_PAUSED,
  }
  fetchMock = vi.fn<typeof fetch>(routeFetch)
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('BuildingView', () => {
  it('文字版清單：最上層在前，各層狀態、驚嘆號、暫停；畫布的說明文字', async () => {
    const w = await mountView()
    const rows = w.findAll('[data-floor]')
    expect(rows.map((r) => r.attributes('data-floor'))).toEqual(['c', 'b', 'a'])
    expect(rows[0]!.text()).toContain('3F')
    expect(rows[0]!.text()).toContain('暫停中')
    expect(rows[1]!.text()).toContain('優先')
    expect(rows[1]!.text()).toContain('1 位工作中、1 位排隊')
    expect(rows[2]!.text()).toContain('！等你 1')
    expect(rows[2]!.text()).toContain('等你回答問題（甲案）')
    expect(w.find('.canvas-stub').attributes('data-label')).toContain(
      '1 樓 公司a：額度不足暫停中、有 1 件等你處理',
    )
  })

  it('待你處理清單連到案件頁；額度暫停橫幅；名額 x／3', async () => {
    const w = await mountView()
    const item = w.find('[data-inbox="q1"] a')
    expect(item.attributes('href')).toBe('/cases?company=a&case=case-a')
    expect(item.text()).toContain('公司a・甲案')
    expect(w.find('[data-testid="quota-banner"]').text()).toContain('5 小時額度剩 20% 以下')
    expect(w.find('[data-quota="fiveHour"]').text()).toContain('剩 12%')
    expect(w.find('[data-testid="slots"]').text()).toContain('1／3')
  })

  it('額度還低時按恢復 → 顯示後端的中文錯誤；回升後恢復成功、橫幅消失', async () => {
    const w = await mountView()
    const btn = () => w.find('[data-testid="quota-banner"] button')
    await btn().trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="quota-banner"]').text()).toContain('額度還是太低，不能恢復')
    server.quota = {
      ...QUOTA_PAUSED,
      snapshot: { ...QUOTA_PAUSED.snapshot!, fiveHour: { remainingPercent: 60, resetsAt: null } },
    }
    await btn().trigger('click')
    await flushPromises()
    expect(calls.filter((c) => c.url === '/api/quota/resume')).toHaveLength(2)
    expect(w.find('[data-testid="quota-banner"]').exists()).toBe(false)
  })

  it('開新公司：對話框填名稱＋優先 → POST，關掉對話框、多一層', async () => {
    const w = await mountView()
    await w.find('[data-testid="open-new"]').trigger('click')
    const dialog = w.find('[role="dialog"]')
    expect(dialog.attributes('aria-modal')).toBe('true')
    await dialog.find('input[name="name"]').setValue('丁公司')
    await dialog.find('input[name="priority"]').setValue(true)
    await dialog.find('form').trigger('submit')
    await flushPromises()
    expect(calls.find((c) => c.method === 'POST' && c.url === '/api/companies')?.body).toEqual({
      name: '丁公司',
      priority: true,
    })
    expect(w.find('[role="dialog"]').exists()).toBe(false)
    expect(w.findAll('[data-floor]')[0]!.text()).toContain('丁公司')
  })

  it('暫停、恢復、設為優先、結束公司（要先在對話框確認）', async () => {
    const w = await mountView()
    const row = (id: string) => w.find(`[data-floor="${id}"]`)
    const button = (id: string, text: string) =>
      row(id)
        .findAll('button')
        .find((b) => b.text() === text)!

    await button('a', '暫停').trigger('click')
    await flushPromises()
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/companies/a/pause')).toBe(true)
    expect(row('a').text()).toContain('暫停中')

    await button('c', '恢復').trigger('click')
    await flushPromises()
    expect(calls.some((c) => c.url === '/api/companies/c/resume')).toBe(true)

    await button('a', '設為優先').trigger('click')
    await flushPromises()
    expect(calls.find((c) => c.method === 'PUT')).toMatchObject({
      url: '/api/companies/a/priority',
      body: { priority: true },
    })
    expect(button('a', '取消優先').attributes('aria-pressed')).toBe('true')

    await button('b', '結束公司').trigger('click')
    const dialog = w.find('[role="dialog"]')
    expect(dialog.text()).toContain('公司b')
    // 取消：不呼叫 API
    await dialog
      .findAll('button')
      .find((b) => b.text() === '取消')!
      .trigger('click')
    expect(calls.some((c) => c.url.endsWith('/archive'))).toBe(false)
    await button('b', '結束公司').trigger('click')
    await w
      .find('[role="dialog"]')
      .findAll('button')
      .find((b) => b.text() === '確定結束')!
      .trigger('click')
    await flushPromises()
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/companies/b/archive')).toBe(
      true,
    )
    expect(row('b').exists()).toBe(false)
  })

  it('SSE：連上後重抓快照；即時事件讓樓層與清單更新', async () => {
    const w = await mountView()
    const es = FakeEventSource.last!
    expect(es.url).toBe('/api/agents/stream')
    const before = calls.filter((c) => c.url === '/api/agents').length
    es.emit('ready', { at: T0 })
    await flushPromises()
    expect(calls.filter((c) => c.url === '/api/agents').length).toBe(before + 1)

    es.emit('agent.status', {
      type: 'agent.status',
      agent: { ...agent('c', 'c1', 'waiting_user'), updatedAt: '2026-11-19T09:00:00.000Z' },
    })
    es.emit('gate.opened', {
      type: 'gate.opened',
      gate: {
        id: 'g9',
        caseId: 'case-c',
        companyId: 'c',
        kind: 'close',
        flowId: null,
        nodeId: null,
        handoffId: null,
        options: [],
        status: 'open',
        chosenOptionId: null,
        comment: null,
        auto: false,
        changeRequestId: null,
        skillId: null,
        skillVersion: null,
        detail: null,
        createdAt: '2026-11-19T09:00:00.000Z',
        resolvedAt: null,
        lastReminderAt: null,
        reminderCount: 0,
      },
    })
    es.emit('quota.resumed', { type: 'quota.resumed', at: T0 })
    await flushPromises()
    expect(w.find('[data-floor="c"]').text()).toContain('！等你 1')
    expect(w.find('[data-inbox="g9"]').text()).toContain('確認結案')
    expect(w.find('[data-testid="quota-banner"]').exists()).toBe(false)
    expect(w.find('[aria-live="polite"]').text()).toContain('公司c：確認結案')
  })

  it('SSE 公司事件：別的分頁開公司、暫停、改優先、封存 → 不用重抓清單就馬上更新', async () => {
    const w = await mountView()
    const es = FakeEventSource.last!
    es.emit('ready', { at: T0 })
    await flushPromises()
    const listCalls = () =>
      calls.filter((c) => c.url.startsWith('/api/companies') && !c.url.includes('upgrade')).length
    const before = listCalls()
    const T1 = '2026-11-19T10:00:00.000Z'
    es.emit('company.updated', {
      type: 'company.updated',
      change: 'created',
      company: company('d', { name: '丁公司', createdAt: T1, updatedAt: T1 }),
    })
    es.emit('company.updated', {
      type: 'company.updated',
      change: 'paused',
      company: company('a', {
        createdAt: '2026-11-19T01:00:00.000Z',
        updatedAt: T1,
        status: 'paused',
      }),
    })
    es.emit('company.updated', {
      type: 'company.updated',
      change: 'priority',
      company: company('c', {
        createdAt: '2026-11-19T03:00:00.000Z',
        updatedAt: T1,
        status: 'paused',
        priority: true,
      }),
    })
    es.emit('company.archived', {
      type: 'company.archived',
      company: company('b', {
        createdAt: '2026-11-19T02:00:00.000Z',
        updatedAt: T1,
        status: 'archived',
      }),
    })
    await flushPromises()
    expect(w.findAll('[data-floor]').map((r) => r.attributes('data-floor'))).toEqual([
      'd',
      'c',
      'a',
    ])
    expect(w.find('[data-floor="d"]').text()).toContain('丁公司')
    expect(w.find('[data-floor="a"]').text()).toContain('暫停中')
    expect(
      w
        .find('[data-floor="c"]')
        .findAll('button')
        .some((b) => b.text() === '取消優先'),
    ).toBe(true)
    // 晚到的舊事件不會讓封存的公司回來
    es.emit('company.updated', {
      type: 'company.updated',
      change: 'resumed',
      company: company('b', { createdAt: '2026-11-19T02:00:00.000Z', updatedAt: T0 }),
    })
    await flushPromises()
    expect(w.find('[data-floor="b"]').exists()).toBe(false)
    // 新公司的事件已經知道是誰，不用再當成「不認得的公司」重抓清單
    expect(listCalls()).toBe(before)
  })

  it('後端斷線讓 EventSource 放棄（CLOSED）→ 自己重連', async () => {
    vi.useFakeTimers()
    try {
      await mountView()
      const first = FakeEventSource.last!
      first.readyState = 2
      first.onerror?.()
      await vi.advanceTimersByTimeAsync(1100)
      expect(FakeEventSource.last).not.toBe(first)
      expect(first.readyState).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('#89 有新版部門分工可升級：橫幅列出公司，按「看差異並升級」打開預覽對話框', async () => {
    server.upgrade = [
      {
        companyId: 'a',
        state: 'available',
        companyVersion: null,
        rollbackAvailable: false,
        error: null,
      },
      {
        companyId: 'b',
        state: 'current',
        companyVersion: 'cfg-new',
        rollbackAvailable: true,
        error: null,
      },
      {
        companyId: 'c',
        state: 'current',
        companyVersion: 'cfg-new',
        rollbackAvailable: false,
        error: null,
      },
    ]
    const w = await mountView()
    const banner = w.find('[data-testid="upgrade-banner"]')
    expect(banner.exists()).toBe(true)
    expect(banner.text()).toContain('有新版部門分工可升級')
    expect(banner.text()).toContain('公司a')
    expect(banner.text()).toContain('已升級（可以還原成升級前的設定）')
    expect(banner.text()).toContain('公司b')
    expect(banner.text()).not.toContain('公司c')
    await banner.findAll('button')[0]!.trigger('click')
    await flushPromises()
    const dialog = w.find('[data-testid="upgrade-dialog"]')
    expect(dialog.exists()).toBe(true)
    expect(dialog.text()).toContain('11 個 agent → 16 個')
    expect(calls.some((c) => c.url === '/api/companies/a/upgrade/preview')).toBe(true)
  })

  it('#89 都是新版也沒有可還原的：不顯示升級橫幅', async () => {
    server.upgrade = [
      {
        companyId: 'a',
        state: 'current',
        companyVersion: 'cfg-new',
        rollbackAvailable: false,
        error: null,
      },
    ]
    const w = await mountView()
    expect(w.find('[data-testid="upgrade-banner"]').exists()).toBe(false)
  })
})
