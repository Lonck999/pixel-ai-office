import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import type { AgentStatus, CaseQuestion } from '@pixel-ai-office/shared'
import AgentList from '../components/office/AgentList.vue'
import AgentPanel from '../components/office/AgentPanel.vue'
import AgentTooltip from '../components/office/AgentTooltip.vue'
import { emptyFeed, reduceFeed } from '../office/officeFeed'
import { listItems, tooltipInfo } from '../office/viewModel'

// 辦公室畫面的提示、側邊面板、清單元件（#66）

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
    state: 'waiting_user',
    queuePosition: null,
    runId: 'run-1',
    activity: null,
    question: '這個功能主要是給誰用的？',
    waitingFor: null,
    pausedReason: null,
    lastOutcome: null,
    updatedAt: '2026-11-19T00:00:00.000Z',
    ...over,
  }
}

const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: '/:p(.*)*', component: { template: '<div />' } }],
})

describe('AgentTooltip', () => {
  it('顯示名字、部門、狀態、工作與最後事件', () => {
    let s = reduceFeed(emptyFeed('acme'), { type: 'agent.status', agent: agent() })
    s = reduceFeed(s, {
      type: 'run.event',
      runId: 'run-1',
      companyId: 'acme',
      departmentId: 'requirements',
      agentId: 'requirements-1',
      event: {
        v: 1,
        seq: 1,
        ts: '2026-11-19T00:00:01.000Z',
        type: 'waiting.user',
        question: '給誰用？',
      },
    } as never)
    const info = tooltipInfo(s, 'requirements-1', (id) => id)!
    const w = mount(AgentTooltip, { props: { info, x: 10, y: 10 } })
    const text = w.text()
    expect(text).toContain('需求分析')
    expect(text).toContain('需求部門')
    expect(text).toContain('等你回答：這個功能主要是給誰用的？')
    expect(text).toContain('最後事件：等使用者回答：給誰用？')
    expect(w.attributes('role')).toBe('tooltip')
  })

  it('額度暫停：已達上限寫「額度已達上限（重置 …）」，% 暫停寫「額度不足」（提示與清單一樣）', () => {
    const s = reduceFeed(emptyFeed('acme'), {
      type: 'agent.status',
      agent: agent({ state: 'paused', pausedReason: 'quota', question: null }),
    })
    const snapshot = {
      source: 'claude-events' as const,
      fiveHour: null,
      // 1795082400 = 11/19 18:00 台灣時間
      weekly: { remainingPercent: 0, resetsAt: new Date(1795082400 * 1000).toISOString() },
      updatedAt: '2026-11-19T04:00:00.000Z',
    }
    const hard = tooltipInfo(s, 'requirements-1', (id) => id, { hardLimit: ['weekly'], snapshot })!
    expect(hard.stateText).toBe('暫停：額度已達上限（重置 每週額度 11/19 18:00（台灣時間））')
    expect(mount(AgentTooltip, { props: { info: hard, x: 0, y: 0 } }).text()).toContain(
      '額度已達上限（重置 每週額度 11/19 18:00（台灣時間））',
    )
    expect(listItems(s, [], (id) => id, { hardLimit: ['weekly'], snapshot })[0]?.stateText).toBe(
      hard.stateText,
    )
    const soft = tooltipInfo(s, 'requirements-1', (id) => id, { hardLimit: [], snapshot })!
    expect(soft.stateText).toBe('暫停（額度不足）')
    expect(tooltipInfo(s, 'requirements-1', (id) => id)!.stateText).toBe('暫停（額度不足）')
  })

  it('沒有這個 agent 時沒有提示', () => {
    expect(tooltipInfo(emptyFeed('acme'), 'nope', (id) => id)).toBeNull()
  })
})

describe('AgentPanel', () => {
  const q = {
    id: 'q1',
    caseId: 'case-1',
    companyId: 'acme',
    text: '這個功能主要是給誰用的？',
    status: 'open',
  } as CaseQuestion

  async function mountPanel(over: Partial<AgentStatus> = {}, questions: CaseQuestion[] = [q]) {
    await router.push('/')
    return mount(AgentPanel, {
      props: {
        agent: agent(over),
        stateText: '等你回答：這個功能主要是給誰用的？',
        color: '#d9634c',
        work: { caseId: 'case-1', caseTitle: '記帳工具', workItem: null },
        events: [
          { key: 'run-1:2', at: '2026-11-19T00:00:02.000Z', text: '等使用者回答：給誰用？' },
          { key: 'run-1:1', at: '2026-11-19T00:00:01.000Z', text: '開始新對話（fake）' },
        ],
        questions,
        companyId: 'acme',
      },
      global: { plugins: [router] },
      attachTo: document.body,
    })
  }

  it('等使用者回答：顯示問題與「到案件頁回答」連結（帶公司與案件）', async () => {
    const w = await mountPanel()
    expect(w.find('[data-test="panel-question"]').text()).toContain('這個功能主要是給誰用的？')
    const href = w.find('[data-test="answer-link"]').attributes('href')!
    expect(href).toContain('/cases?')
    expect(href).toContain('company=acme')
    expect(href).toContain('case=case-1')
    expect(w.text()).toContain('案件：記帳工具')
    expect(w.findAll('[data-test="panel-events"] li')).toHaveLength(2)
    w.unmount()
  })

  it('不是等使用者時不顯示問題區；Esc 與關閉鈕會關閉', async () => {
    const w = await mountPanel({ state: 'running', question: null }, [])
    expect(w.find('[data-test="panel-question"]').exists()).toBe(false)
    await w.find('[data-test="agent-panel"]').trigger('keydown', { key: 'Escape' })
    await w.find('button.close').trigger('click')
    expect(w.emitted('close')).toHaveLength(2)
    w.unmount()
  })
})

describe('AgentList（無障礙清單）', () => {
  it('每個 agent 一個按鈕，顯示狀態，點了送出 select；選取中的 aria-pressed', async () => {
    let s = emptyFeed('acme')
    s = reduceFeed(s, { type: 'agent.status', agent: agent() })
    s = reduceFeed(s, {
      type: 'agent.status',
      agent: agent({
        departmentId: 'pm',
        agentId: 'pm-1',
        agentName: '專案經理',
        departmentName: '專案經理',
        state: 'idle',
        question: null,
      }),
    })
    const items = listItems(s, ['pm', 'requirements'], (id) => id)
    expect(items.map((i) => i.agentId)).toEqual(['pm-1', 'requirements-1'])
    const w = mount(AgentList, { props: { items, selectedId: 'pm-1' } })
    const buttons = w.findAll('button')
    expect(buttons).toHaveLength(2)
    expect(buttons[0]!.attributes('aria-pressed')).toBe('true')
    expect(buttons[1]!.text()).toContain('等你回答')
    await buttons[1]!.trigger('click')
    expect(w.emitted('select')).toEqual([['requirements-1']])
  })
})
