import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { AgentListResponse, AgentStatus } from '@pixel-ai-office/shared'
import AgentsView from '../views/AgentsView.vue'
import { useAgentsStore } from '../stores/agents'

const T = '2026-11-18T00:00:00.000Z'

function agent(over: Partial<AgentStatus> = {}): AgentStatus {
  return {
    companyId: 'acme',
    departmentId: 'pm',
    agentId: 'pm-1',
    departmentName: '專案經理',
    agentName: '專案經理',
    toolProfile: 'pm',
    promptFile: 'prompts/pm.md',
    sdkTools: ['Read', 'Glob', 'Grep'],
    state: 'idle',
    queuePosition: null,
    runId: null,
    activity: null,
    question: null,
    waitingFor: null,
    pausedReason: null,
    lastOutcome: null,
    updatedAt: T,
    ...over,
  }
}

function listResponse(agents: AgentStatus[]): AgentListResponse {
  return {
    agents,
    slots: { used: 1, max: 3, queued: 1 },
    quota: {
      snapshot: {
        source: 'fake',
        fiveHour: { remainingPercent: 80, resetsAt: null },
        weekly: { remainingPercent: 90, resetsAt: null },
        updatedAt: T,
      },
      pauseAtPercent: 20,
      paused: null,
    },
    defaultMode: 'fake',
    auth: 'none',
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>

beforeEach(() => {
  setActivePinia(createPinia())
  fetchMock = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** 依網址回應：公司清單與 agent 清單 */
function route(agents: AgentStatus[]) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input)
    if (url === '/api/companies') return json({ companies: [] })
    if (url === '/api/agents') return json(listResponse(agents))
    if (url.endsWith('/runs') && init?.method === 'POST') return json({ run: { id: 'r-1' } }, 202)
    return json({ error: { code: 'NOT_FOUND', message: '沒有' } }, 404)
  })
}

describe('AgentsView', () => {
  it('列出 agent 狀態、排隊位置、等使用者的問題、名額與額度', async () => {
    route([
      agent(),
      agent({ agentId: 'a2', agentName: '乙', state: 'queued', queuePosition: 2, runId: 'r-2' }),
      agent({
        agentId: 'a3',
        agentName: '丙',
        state: 'waiting_user',
        question: '要手機版嗎？',
        runId: 'r-3',
      }),
      agent({
        agentId: 'a4',
        agentName: '丁',
        state: 'running',
        runId: 'r-4',
        activity: { tool: 'Edit', kind: 'typing', detail: 'src/a.ts' },
      }),
    ])
    const wrapper = mount(AgentsView)
    await flushPromises()
    const rows = wrapper.findAll('tbody tr')
    expect(rows).toHaveLength(4)
    expect(rows[0]?.text()).toContain('閒置')
    // #65：部門的工具與工作說明檔
    expect(rows[0]?.text()).toContain('Read、Glob、Grep')
    expect(rows[0]?.text()).toContain('prompts/pm.md')
    expect(rows[1]?.text()).toContain('第 2 位')
    expect(rows[2]?.text()).toContain('等你回答')
    expect(rows[2]?.text()).toContain('要手機版嗎？')
    expect(rows[3]?.text()).toContain('Edit（typing）')
    expect(wrapper.find('[data-test="slots"]').text()).toBe('1 / 3')
    expect(wrapper.find('[data-test="quota"]').text()).toContain('5 小時剩 80%')
  })

  it('按「開始假工作」送 fake 模式與選的結果', async () => {
    route([agent()])
    const wrapper = mount(AgentsView)
    await flushPromises()
    await wrapper.find('select[name="outcome"]').setValue('needs-user-input')
    const btn = wrapper.findAll('button').find((b) => b.text() === '開始假工作')
    await btn?.trigger('click')
    await flushPromises()
    const call = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/runs'))
    expect(call?.[0]).toBe('/api/companies/acme/departments/pm/agents/pm-1/runs')
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      mode: 'fake',
      fake: { outcome: 'needs-user-input' },
    })
  })

  it('即時事件：agent.status 更新畫面、quota.paused 顯示暫停原因與恢復按鈕', async () => {
    route([agent()])
    const wrapper = mount(AgentsView)
    await flushPromises()
    const store = useAgentsStore()
    store.apply({ type: 'agent.status', agent: agent({ state: 'running', runId: 'r-9' }) })
    store.apply({
      type: 'quota.paused',
      pause: {
        reason: '額度不足（5 小時額度剩 15%）',
        windows: ['fiveHour'],
        at: T,
        snapshot: listResponse([]).quota.snapshot!,
        interruptedRunIds: ['r-9'],
      },
    })
    await flushPromises()
    expect(wrapper.find('tbody tr').text()).toContain('工作中')
    const paused = wrapper.find('[data-test="quota-paused"]')
    expect(paused.text()).toContain('額度不足')
    expect(paused.find('button').text()).toBe('恢復')
  })
})
