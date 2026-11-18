import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { CaseGate, CaseQuestion, FlowCase, InboxResponse } from '@pixel-ai-office/shared'
import CasesView from '../views/CasesView.vue'

const T = '2026-11-26T01:00:00.000Z'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const company = {
  schemaVersion: 1,
  id: 'acme',
  name: '測試公司',
  floor: 1,
  status: 'active',
  priority: false,
  settings: { requireUserConfirmPlan: true },
  templateId: 'default',
  createdAt: T,
  updatedAt: T,
  container: { name: 'pao-company-acme', state: 'running', lastError: null },
}

const question: CaseQuestion & { companyName: string; caseTitle: string } = {
  id: 'case-1-q3',
  caseId: 'case-1',
  companyId: 'acme',
  kind: 'agent',
  askedBy: { departmentId: 'development', agentId: 'development-1' },
  via: { departmentId: 'pm', agentId: 'pm-1' },
  text: '金額要不要含稅？',
  status: 'open',
  answer: null,
  stepId: 's1',
  workItemId: 'wi-1',
  note: null,
  createdAt: T,
  answeredAt: null,
  lastReminderAt: null,
  reminderCount: 0,
  companyName: '測試公司',
  caseTitle: '記帳',
}

const gate: CaseGate & { companyName: string; caseTitle: string } = {
  id: 'case-1-g9',
  caseId: 'case-1',
  companyId: 'acme',
  kind: 'plan',
  flowId: 'requirement-to-plan',
  nodeId: 'confirm-plan',
  handoffId: 'case-1-h8',
  options: [
    { id: 'option-1', title: '方案 A', summary: '簡單', recommended: false },
    { id: 'option-2', title: '方案 B', summary: '平衡', recommended: true },
  ],
  status: 'open',
  chosenOptionId: null,
  comment: null,
  auto: false,
  createdAt: T,
  resolvedAt: null,
  lastReminderAt: null,
  reminderCount: 0,
  companyName: '測試公司',
  caseTitle: '記帳',
}

const flowCase = {
  schemaVersion: 1,
  id: 'case-1',
  companyId: 'acme',
  title: '記帳',
  idea: '做記帳',
  status: 'waiting_plan_approval',
  flowId: 'requirement-to-plan',
  needsUi: true,
  chosenOptionId: null,
  approvedPlanHandoffId: null,
  mode: 'fake',
  fake: null,
  steps: [],
  workItems: [],
  handoffs: [],
  questions: [],
  gates: [],
  timeline: [
    {
      at: T,
      type: 'case.created',
      message: '使用者提出想法：「記帳」，交給「專案經理」開案',
      handoffId: null,
      questionId: null,
      gateId: null,
      stepId: null,
      runId: null,
    },
  ],
  rejectCounts: {},
  dispatchCounts: {},
  nextSeq: 2,
  createdAt: T,
  updatedAt: T,
  closedAt: null,
} satisfies FlowCase

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>

beforeEach(() => {
  setActivePinia(createPinia())
  fetchMock = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetchMock)
  const inbox: InboxResponse = { questions: [question], gates: [gate] }
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url === '/api/companies') return json({ companies: [company] })
    if (url === '/api/inbox') return json(inbox)
    if (url === '/api/companies/acme/cases' && method === 'GET') {
      return json({
        cases: [
          {
            id: 'case-1',
            companyId: 'acme',
            title: '記帳',
            status: 'waiting_plan_approval',
            flowId: 'requirement-to-plan',
            openQuestions: 1,
            openGates: 1,
            workItems: { total: 0, done: 0 },
            createdAt: T,
            updatedAt: T,
          },
        ],
      })
    }
    if (url === '/api/companies/acme/cases' && method === 'POST')
      return json({ case: flowCase }, 201)
    if (url === '/api/cases/case-1') return json({ case: flowCase })
    if (method === 'POST') return json({ case: flowCase })
    return json({ error: { code: 'NOT_FOUND', message: '沒有' } }, 404)
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function calls(method: string, url: string) {
  return fetchMock.mock.calls.filter(
    ([u, i]) => String(u) === url && (i?.method ?? 'GET') === method,
  )
}

describe('CasesView', () => {
  it('待你處理清單：問題（標明由專案經理轉）與規劃書方案（預設選建議）', async () => {
    const wrapper = mount(CasesView)
    await flushPromises()
    const q = wrapper.find('[data-test="question"]')
    expect(q.text()).toContain('金額要不要含稅？')
    expect(q.text()).toContain('由 pm 轉')
    const g = wrapper.find('[data-test="gate"]')
    expect(g.text()).toContain('方案 B（建議）')
    const checked = g
      .findAll('input[type="radio"]')
      .map((r) => (r.element as HTMLInputElement).checked)
    expect(checked).toEqual([false, true])
  })

  it('回答問題、確認規劃都打對的 API', async () => {
    const wrapper = mount(CasesView)
    await flushPromises()
    await wrapper.find('[data-test="question"] input[name="answer"]').setValue('要含稅')
    await wrapper.find('[data-test="question"] form').trigger('submit')
    await flushPromises()
    const ans = calls('POST', '/api/questions/case-1-q3/answer')
    expect(JSON.parse(String(ans[0]?.[1]?.body))).toEqual({ answer: '要含稅' })

    await wrapper.find('[data-test="approve-plan"]').trigger('click')
    await flushPromises()
    const ap = calls('POST', '/api/cases/case-1/plan/approve')
    expect(JSON.parse(String(ap[0]?.[1]?.body))).toEqual({ optionId: 'option-2' })
  })

  it('開案後顯示案件時間軸', async () => {
    const wrapper = mount(CasesView)
    await flushPromises()
    await wrapper.find('input[name="idea"]').setValue('做記帳')
    const form = wrapper.findAll('form').find((f) => f.find('select[name="company"]').exists())!
    await form.trigger('submit')
    await flushPromises()
    expect(calls('POST', '/api/companies/acme/cases')).toHaveLength(1)
    expect(wrapper.find('[data-test="timeline"]').text()).toContain('交給「專案經理」開案')
  })
})
