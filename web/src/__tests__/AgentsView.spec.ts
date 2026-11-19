import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { AgentListResponse, AgentStatus, QuotaStatus } from '@pixel-ai-office/shared'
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

function listResponse(agents: AgentStatus[], quota?: QuotaStatus): AgentListResponse {
  return {
    agents,
    slots: { used: 1, max: 3, queued: 1 },
    quota: quota ?? {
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

/** 2026-11-19 實測收到的 rate_limit（每週用了 88%，1795082400 = 11/19 18:00 台灣時間）＋合成的 Opus 已達上限 */
const REAL_QUOTA: QuotaStatus = {
  provider: 'claude-events',
  snapshot: {
    source: 'claude-events',
    fiveHour: null,
    weekly: {
      remainingPercent: 12,
      resetsAt: new Date(1795082400 * 1000).toISOString(),
      status: 'allowed_warning',
      updatedAt: '2026-11-19T04:00:00.000Z',
    },
    others: [
      {
        id: 'seven_day_opus',
        remainingPercent: 60,
        resetsAt: null,
        status: 'rejected',
        updatedAt: '2026-11-19T04:00:00.000Z',
      },
    ],
    lastEventAt: '2026-11-19T04:00:00.000Z',
    updatedAt: '2026-11-19T04:00:00.000Z',
  },
  pauseAtPercent: 20,
  paused: null,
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
function route(agents: AgentStatus[], quota?: QuotaStatus) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input)
    if (url === '/api/companies') return json({ companies: [] })
    if (url === '/api/agents') return json(listResponse(agents, quota))
    if (url === '/api/dev/quota/rate-limit' && init?.method === 'POST') {
      return json({ quota: REAL_QUOTA })
    }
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
    const q = wrapper.find('[data-test="quota"]').text()
    expect(q).toContain('額度來源：假')
    expect(q).toContain('5 小時額度：剩 80%')
    expect(q).toContain('每週額度：剩 90%')
    // 假額度才有「設定假額度」，沒有合成 rate_limit 的表單
    expect(wrapper.find('[data-test="rate-limit-form"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('設定假額度')
  })

  it('真的額度（claude-events）還沒有資料：來源未知＋「還沒有額度資料（跑過一次才會知道）」', async () => {
    route([agent()], {
      provider: 'claude-events',
      snapshot: {
        source: 'claude-events',
        fiveHour: null,
        weekly: null,
        others: [],
        lastEventAt: null,
        updatedAt: T,
      },
      pauseAtPercent: 20,
      paused: null,
    })
    const wrapper = mount(AgentsView)
    await flushPromises()
    const q = wrapper.find('[data-test="quota"]').text()
    expect(q).toContain('額度來源：未知')
    expect(q).toContain('還沒有額度資料（跑過一次才會知道）')
    expect(q).toContain('5 小時額度：不知道')
    expect(wrapper.text()).not.toContain('設定假額度')
  })

  it('真的額度：列出各額度、重置時間（台灣時間）、最後更新；可送合成 rate_limit 事件', async () => {
    route([agent()], REAL_QUOTA)
    const wrapper = mount(AgentsView)
    await flushPromises()
    const q = wrapper.find('[data-test="quota"]').text()
    expect(q).toContain('額度來源：實際')
    expect(q).toContain('最後更新 11/19 12:00')
    expect(wrapper.find('[data-quota="weekly"]').text()).toContain('每週額度：剩 12%')
    expect(wrapper.find('[data-quota="weekly"]').text()).toContain('快到上限')
    expect(wrapper.find('[data-quota="weekly"]').text()).toContain('11/19 18:00 重置（台灣時間）')
    expect(wrapper.find('[data-quota="seven_day_opus"]').text()).toContain(
      '每週 Opus 額度：已達上限',
    )
    const form = wrapper.find('[data-test="rate-limit-form"]')
    expect(form.exists()).toBe(true)
    await form.find('select[name="rlStatus"]').setValue('rejected')
    await form.trigger('submit')
    await flushPromises()
    const call = fetchMock.mock.calls.find(([u]) => String(u) === '/api/dev/quota/rate-limit')
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      status: 'rejected',
      window: 'seven_day',
      utilization: 0.88,
    })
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

  it('agent 的額度暫停標籤：目前的暫停是已達上限寫「額度已達上限（重置 …）」，否則「額度不足」', async () => {
    const snapshot = {
      source: 'claude-events' as const,
      fiveHour: null,
      // 1795082400 = 11/19 18:00 台灣時間
      weekly: { remainingPercent: 0, resetsAt: new Date(1795082400 * 1000).toISOString() },
      updatedAt: '2026-11-19T04:00:00.000Z',
    }
    const pausedAgent = agent({ state: 'paused', pausedReason: 'quota', runId: 'r-1' })
    route([pausedAgent], {
      provider: 'claude-events',
      snapshot,
      pauseAtPercent: 20,
      paused: {
        reason: '每週額度剩 12%',
        windows: ['weekly'],
        hardLimit: [],
        at: T,
        snapshot,
        interruptedRunIds: [],
      },
    })
    const wrapper = mount(AgentsView)
    await flushPromises()
    const row = () => wrapper.find('tbody tr').text()
    expect(row()).toContain('額度不足')
    expect(row()).not.toContain('已達上限')
    // 暫停中又收到已達上限（後端更新暫停紀錄並再推 quota.paused）→ 標籤馬上改
    useAgentsStore().apply({
      type: 'quota.paused',
      pause: {
        reason: '每週額度已達上限',
        windows: ['weekly'],
        hardLimit: ['weekly'],
        at: T,
        snapshot,
        interruptedRunIds: [],
      },
    })
    await flushPromises()
    expect(row()).toContain('額度已達上限（重置 每週額度 11/19 18:00（台灣時間））')
    expect(row()).not.toContain('額度不足')
    // 公司暫停的 agent 不受影響
    useAgentsStore().apply({
      type: 'agent.status',
      agent: agent({
        state: 'paused',
        pausedReason: 'company',
        updatedAt: '2026-11-18T01:00:00.000Z',
      }),
    })
    await flushPromises()
    expect(row()).toContain('公司暫停')
  })
})
