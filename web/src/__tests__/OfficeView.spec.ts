import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import type { AgentStatus, CompanyRecord, QuotaPause } from '@pixel-ai-office/shared'

// 辦公室畫面（#66）：自己這家公司被別的分頁暫停／封存時，經 SSE 公司事件馬上顯示

vi.mock('@/office/sprites', async (orig) => {
  const real = await orig<typeof import('@/office/sprites')>()
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const pack = JSON.parse(
    readFileSync(join(process.cwd(), 'public/assets/packs/default/pack.json'), 'utf8'),
  ) as unknown
  return { ...real, loadAssetPack: async () => ({ pack, baseUrl: '/', images: {} }) }
})

import OfficeView from '../views/OfficeView.vue'

const T0 = '2026-11-19T00:00:00.000Z'
const T1 = '2026-11-19T01:00:00.000Z'
const T2 = '2026-11-19T02:00:00.000Z'

function company(over: Partial<CompanyRecord> = {}): CompanyRecord {
  return {
    schemaVersion: 1,
    id: 'acme',
    name: '甲公司',
    floor: 1,
    status: 'active',
    priority: false,
    settings: { requireUserConfirmPlan: true, escalationPolicy: 'reassign-then-ask-user' },
    templateId: 'default',
    createdAt: T0,
    updatedAt: T0,
    container: { name: 'pao-company-acme', state: 'disabled', lastError: null },
    source: null,
    timeline: [],
    environment: { envs: [], image: null, probe: null, detected: null },
    ...over,
  }
}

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

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

let serverCompany: CompanyRecord
let serverAgents: AgentStatus[]
let serverPause: QuotaPause | null
let serverDepartments: Array<{
  id: string
  name: string
  agents: Array<{ id: string; name: string }>
}>
let officeFetches = 0

function agent(over: Partial<AgentStatus> = {}): AgentStatus {
  return {
    companyId: 'acme',
    departmentId: 'requirements',
    agentId: 'requirements-1',
    departmentName: '需求部門',
    agentName: '需求分析',
    toolProfile: null,
    promptFile: null,
    sdkTools: [],
    state: 'paused',
    queuePosition: null,
    runId: null,
    activity: null,
    question: null,
    waitingFor: null,
    pausedReason: 'quota',
    lastOutcome: null,
    updatedAt: T0,
    ...over,
  }
}

const SNAP = {
  source: 'claude-events' as const,
  fiveHour: null,
  // 1795082400 = 11/19 18:00 台灣時間
  weekly: { remainingPercent: 12, resetsAt: new Date(1795082400 * 1000).toISOString() },
  updatedAt: T0,
}

function pause(hardLimit: string[]): QuotaPause {
  return {
    reason: hardLimit.length ? '每週額度已達上限' : '每週額度剩 12%',
    windows: ['weekly'],
    hardLimit,
    at: T0,
    snapshot: SNAP,
    interruptedRunIds: [],
  }
}

beforeEach(async () => {
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const layout = JSON.parse(
    readFileSync(join(process.cwd(), '../config/defaults/layout.json'), 'utf8'),
  ) as unknown
  serverCompany = company()
  serverAgents = []
  serverPause = null
  serverDepartments = []
  officeFetches = 0
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>((input) => {
      const url = String(input)
      if (url === '/api/companies/acme/office') {
        officeFetches++
        return Promise.resolve(
          json({
            companyId: 'acme',
            companyName: '甲公司',
            layout,
            departments: serverDepartments,
          }),
        )
      }
      if (url === '/api/companies/acme/agents')
        return Promise.resolve(
          json({
            agents: serverAgents,
            slots: { used: 0, max: 3, queued: 0 },
            quota: { pauseAtPercent: 20, snapshot: null, paused: serverPause },
            defaultMode: 'fake',
            auth: 'none',
          }),
        )
      if (url === '/api/companies/acme') return Promise.resolve(json({ company: serverCompany }))
      if (url.startsWith('/api/questions')) return Promise.resolve(json({ questions: [] }))
      if (url === '/api/companies/acme/cases') return Promise.resolve(json({ cases: [] }))
      return Promise.resolve(json({ error: { code: 'NOT_FOUND', message: url } }, 404))
    }),
  )
  vi.stubGlobal('EventSource', FakeEventSource)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function mountView() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/companies/:id/office', component: OfficeView },
      { path: '/:p(.*)*', component: { template: '<div />' } },
    ],
  })
  await router.push('/companies/acme/office')
  const w = mount(OfficeView, {
    global: {
      plugins: [router],
      stubs: { OfficeCanvas: { template: '<div class="canvas-stub" />' } },
    },
  })
  await flushPromises()
  return w
}

describe('OfficeView（公司狀態）', () => {
  it('一開始營運中沒有橫幅；別的分頁暫停 → 暫停橫幅；恢復 → 消失；封存 → 已結束', async () => {
    const w = await mountView()
    const banner = () => w.find('[data-testid="company-banner"]')
    expect(banner().exists()).toBe(false)
    const es = FakeEventSource.last!
    es.emit('company.updated', {
      type: 'company.updated',
      change: 'paused',
      company: company({ status: 'paused', updatedAt: T1 }),
    })
    await flushPromises()
    expect(banner().text()).toContain('這家公司暫停中')
    // 別家公司的事件不影響
    es.emit('company.archived', {
      type: 'company.archived',
      company: company({ id: 'other', status: 'archived', updatedAt: T2 }),
    })
    await flushPromises()
    expect(banner().text()).toContain('這家公司暫停中')
    es.emit('company.updated', {
      type: 'company.updated',
      change: 'resumed',
      company: company({ updatedAt: T2 }),
    })
    await flushPromises()
    expect(banner().exists()).toBe(false)
    es.emit('company.archived', {
      type: 'company.archived',
      company: company({ status: 'archived', updatedAt: '2026-11-19T03:00:00.000Z' }),
    })
    await flushPromises()
    expect(banner().text()).toContain('已結束（封存）')
    expect(banner().find('a').attributes('href')).toBe('/')
  })

  it('打開時公司已經暫停：快照就顯示暫停橫幅', async () => {
    serverCompany = company({ status: 'paused', updatedAt: T1 })
    const w = await mountView()
    expect(w.find('[data-testid="company-banner"]').text()).toContain('這家公司暫停中')
  })
})

describe('OfficeView（agent 的額度暫停標籤）', () => {
  it('% 暫停寫「額度不足」；收到已達上限的 quota.paused → 清單與側邊面板改「額度已達上限（重置 …）」', async () => {
    serverAgents = [agent()]
    serverPause = pause([])
    const w = await mountView()
    const item = () => w.find('[data-test="agent-item-requirements-1"]')
    expect(item().text()).toContain('暫停（額度不足）')
    await item().trigger('click')
    await flushPromises()
    expect(w.find('[data-test="panel-state"]').text()).toBe('暫停（額度不足）')
    FakeEventSource.last!.emit('quota.paused', { type: 'quota.paused', pause: pause(['weekly']) })
    await flushPromises()
    const hard = '暫停：額度已達上限（重置 每週額度 11/19 18:00（台灣時間））'
    expect(item().text()).toContain(hard)
    expect(w.find('[data-test="panel-state"]').text()).toBe(hard)
    expect(w.text()).not.toContain('額度不足')
    FakeEventSource.last!.emit('quota.resumed', { type: 'quota.resumed' })
    await flushPromises()
    expect(item().text()).toContain('暫停（額度不足）')
  })

  it('打開時已經是已達上限：快照就顯示「額度已達上限」', async () => {
    serverAgents = [agent()]
    serverPause = pause(['weekly'])
    const w = await mountView()
    expect(w.find('[data-test="agent-item-requirements-1"]').text()).toContain(
      '額度已達上限（重置 每週額度 11/19 18:00（台灣時間））',
    )
  })
})

describe('OfficeView（#89 部門分工升級）', () => {
  it('收到這家公司的 config-upgraded：重抓格局與 agent，拿掉的 agent 不留在畫面上', async () => {
    serverDepartments = [
      { id: 'planning', name: '規劃', agents: [{ id: 'planning-1', name: '規劃' }] },
    ]
    serverAgents = [
      agent({
        departmentId: 'planning',
        agentId: 'planning-1',
        agentName: '老規劃',
        state: 'idle',
        pausedReason: null,
      }),
    ]
    const w = await mountView()
    expect(officeFetches).toBe(1)
    expect(w.text()).toContain('老規劃')
    serverDepartments = [
      {
        id: 'planning',
        name: '規劃',
        agents: [
          { id: 'architect', name: '架構師' },
          { id: 'scheduler', name: '排程規劃師' },
        ],
      },
    ]
    serverAgents = [
      agent({
        departmentId: 'planning',
        agentId: 'architect',
        agentName: '架構師',
        state: 'idle',
        pausedReason: null,
        updatedAt: T1,
      }),
      agent({
        departmentId: 'planning',
        agentId: 'scheduler',
        agentName: '排程規劃師',
        state: 'idle',
        pausedReason: null,
        updatedAt: T1,
      }),
    ]
    // 別家公司升級不影響
    FakeEventSource.last!.emit('company.updated', {
      type: 'company.updated',
      change: 'config-upgraded',
      company: company({ id: 'other', updatedAt: T1 }),
    })
    await flushPromises()
    expect(officeFetches).toBe(1)
    FakeEventSource.last!.emit('company.updated', {
      type: 'company.updated',
      change: 'config-upgraded',
      company: company({ updatedAt: T1 }),
    })
    await flushPromises()
    expect(officeFetches).toBe(2)
    expect(w.find('[data-testid="config-notice"]').text()).toContain(
      '部門分工已升級，座位重新載入（2 個 agent）',
    )
    expect(w.text()).toContain('架構師')
    expect(w.text()).toContain('排程規劃師')
    expect(w.text()).not.toContain('老規劃')
  })
})
