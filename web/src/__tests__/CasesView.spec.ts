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
  settings: { requireUserConfirmPlan: true, escalationPolicy: 'reassign-then-ask-user' },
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
  choices: [],
  choice: null,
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
  changeRequestId: null,
  skillId: null,
  skillVersion: null,
  detail: null,
  createdAt: T,
  resolvedAt: null,
  lastReminderAt: null,
  reminderCount: 0,
  companyName: '測試公司',
  caseTitle: '記帳',
}

const escalation: CaseQuestion & { companyName: string; caseTitle: string } = {
  ...question,
  id: 'case-1-q5',
  kind: 'escalation-reject',
  askedBy: { departmentId: 'pm', agentId: 'pm-1' },
  via: null,
  text: '工作項目「登入」已經被退件 3 次',
  choices: [
    { id: 'reassign', label: '改派給「工程師 2」（development-2）', agentId: 'development-2' },
    { id: 'restart', label: '用新的對話重做', agentId: null },
    { id: 'cancel-item', label: '取消這個工作項目', agentId: null },
    { id: 'instruct', label: '文字指示（寫在回答裡）', agentId: null },
  ],
}

const changeGate: CaseGate & { companyName: string; caseTitle: string } = {
  ...gate,
  id: 'case-1-g12',
  kind: 'change',
  nodeId: null,
  options: [],
  changeRequestId: 'case-1-cr7',
  detail: '要改：要匯出 Excel\n估計多花：4 小時、2000 TWD',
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
  requirementVersions: [
    {
      version: 1,
      status: 'superseded',
      createdAt: T,
      reason: '初版需求文件',
      departmentId: 'requirements',
      agentId: 'requirements-1',
      diffSummary: '第一版',
      handoffId: 'case-1-h3',
      changeRequestId: null,
      decidedAt: null,
    },
    {
      version: 2,
      status: 'current',
      createdAt: T,
      reason: '需求變更：要匯出 Excel',
      departmentId: 'requirements',
      agentId: 'requirements-1',
      diffSummary: '跟 v1 比，改了：要做什麼',
      handoffId: 'case-1-h9',
      changeRequestId: 'case-1-cr7',
      decidedAt: T,
    },
  ],
  changeRequests: [],
  reassignments: [],
  mismatches: [],
  holisticPasses: [],
  acceptanceRounds: [],
  kind: 'standard',
  goals: null,
  existingProject: false,
  baseline: null,
  pullRequest: null,
  scheduleHandoffId: null,
  scheduleStartedAt: null,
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
  const inbox: InboxResponse = {
    questions: [question, escalation],
    gates: [gate, changeGate],
  }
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
            requirementVersion: 2,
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

describe('CasesView（#100、#101 接手現有專案）', () => {
  const SOURCE = {
    provider: 'github',
    repo: 'my-org/shop',
    baseBranch: 'main',
    baseCommit: 'abcdef1234567890abcdef1234567890abcdef12',
    defaultBranch: 'main',
    importedAt: T,
    fileCount: 12,
    commitCount: 4,
  }
  const PREVIEW = {
    repo: 'my-org/shop',
    baseBranch: 'main',
    baseCommit: SOURCE.baseCommit,
    headCommit: '1234567890abcdef1234567890abcdef12345678',
    branch: 'pao/case-1-case',
    partial: true,
    commits: [
      {
        commit: '1234567890abcdef1234567890abcdef12345678',
        subject: '修正：加總',
        author: '後端',
        at: T,
      },
    ],
    commitsTruncated: false,
    files: [{ status: 'M', path: 'src/sum.js' }],
    filesTruncated: false,
    canPush: true,
    reason: null,
    secretFindings: [],
    platformDocs: [],
    platformDocsTruncated: false,
    pullRequest: null,
  }

  /** 在原本的假後端前面多接幾條路徑 */
  function route(extra: (url: string, method: string, init?: RequestInit) => Response | null) {
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input, init) => {
      const hit = extra(String(input), init?.method ?? 'GET', init)
      return hit ?? base(input, init)
    })
  }

  it('開案可以選「優化」：送 kind=optimize 與目標、範圍（不送 idea）', async () => {
    const wrapper = mount(CasesView)
    await flushPromises()
    expect(wrapper.find('input[name="goals"]').exists()).toBe(false)
    await wrapper.find('[data-test="case-kind"]').setValue('optimize')
    expect(wrapper.find('input[name="idea"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="optimize-hint"]').text()).toContain('要有現成的專案')
    await wrapper.find('input[name="title"]').setValue('加快報表')
    await wrapper.find('[data-test="case-goals"]').setValue('報表產生時間減半')
    const boxes = wrapper.findAll('[data-test="case-scopes"] input')
    await boxes[0]!.setValue(true)
    await boxes[3]!.setValue(true)
    await wrapper
      .find('[data-test="case-kind"]')
      .element.closest('form')!
      .dispatchEvent(new Event('submit'))
    await flushPromises()
    const post = calls('POST', '/api/companies/acme/cases')
    expect(JSON.parse(String(post[0]?.[1]?.body))).toEqual({
      kind: 'optimize',
      goals: { text: '報表產生時間減半', scopes: ['performance', 'tests'] },
      title: '加快報表',
    })
  })

  it('案件頁顯示基準：每個指令的結果、基準就失敗的測試、這個環境無法驗證的；優化案件顯示目標', async () => {
    const fc = flowCase as FlowCase
    const saved = { kind: fc.kind, goals: fc.goals, baseline: fc.baseline }
    fc.kind = 'optimize'
    fc.goals = { text: '報表產生時間減半', scopes: ['performance'] }
    fc.baseline = {
      status: 'done',
      commit: SOURCE.baseCommit,
      stepId: 's0',
      handoffId: 'h0',
      commands: [
        {
          kind: 'install',
          command: 'npm ci',
          result: 'pass',
          durationSeconds: 12,
          summary: '',
          failingTests: [],
        },
        {
          kind: 'test',
          command: 'npm test',
          result: 'fail',
          durationSeconds: 3,
          summary: '5 個測試 1 個失敗',
          failingTests: ['test/old.test.js > 舊的壞測試'],
        },
        {
          kind: 'other',
          command: 'npm run e2e',
          result: 'not-runnable',
          durationSeconds: 0,
          summary: '要 PostgreSQL',
          failingTests: [],
        },
      ],
      testsRunnable: true,
      failingTests: ['test/old.test.js > 舊的壞測試'],
      notVerifiable: ['端對端測試要 PostgreSQL，容器裡沒有'],
      stack: 'Node.js',
      note: '',
      notifiedUser: true,
      startedAt: T,
      finishedAt: T,
    }
    try {
      const wrapper = mount(CasesView)
      await flushPromises()
      await wrapper.find('[data-test="case-row"]').trigger('click')
      await flushPromises()
      expect(wrapper.find('[data-test="case-goals-view"]').text()).toContain('報表產生時間減半')
      const b = wrapper.find('[data-test="baseline"]')
      expect(b.text()).toContain('跑完了')
      const rows = b.findAll('[data-test="baseline-commands"] tbody tr').map((r) => r.text())
      expect(rows).toHaveLength(3)
      expect(rows[1]).toContain('npm test')
      expect(rows[1]).toContain('失敗')
      expect(rows[2]).toContain('這個環境跑不起來')
      expect(b.find('[data-test="baseline-failing"]').text()).toContain('舊的壞測試')
      expect(b.find('[data-test="baseline-failing"]').text()).toContain('不算在這個案件上')
      expect(b.find('[data-test="baseline-not-verifiable"]').text()).toContain('PostgreSQL')
      // 不是從 GitHub 匯入的公司：沒有推回的區塊
      expect(wrapper.find('[data-test="pr-panel"]').exists()).toBe(false)
    } finally {
      Object.assign(fc, saved)
    }
  })

  it('匯入的公司：按「開 PR 推回 GitHub」先看預覽；還沒完成的要勾選才推；推完顯示 PR 網址', async () => {
    const fc = flowCase as FlowCase
    const saved = fc.pullRequest
    const pr = {
      url: 'https://github.example.invalid/my-org/shop/pull/7',
      repo: 'my-org/shop',
      branch: 'pao/case-1-case',
      baseBranch: 'main',
      commit: PREVIEW.headCommit,
      partial: true,
      createdAt: T,
      pushedAt: T,
      pushes: 1,
      excludedFiles: 0,
      includePlatformDocs: false,
    }
    route((url, method) => {
      if (url === '/api/companies')
        return json({ companies: [{ ...company, source: SOURCE, timeline: [] }] })
      if (url === '/api/cases/case-1/pr/preview') return json(PREVIEW)
      if (url === '/api/cases/case-1/pr' && method === 'POST') {
        fc.pullRequest = pr
        return json({ pullRequest: pr, pushed: true, created: true }, 201)
      }
      return null
    })
    try {
      const wrapper = mount(CasesView)
      await flushPromises()
      await wrapper.find('[data-test="case-row"]').trigger('click')
      await flushPromises()
      const panel = wrapper.find('[data-test="pr-panel"]')
      expect(panel.text()).toContain('my-org/shop')
      expect(panel.text()).toContain('不會強制推')
      expect(panel.find('[data-test="pr-state"]').text()).toBe('還沒有推過。')
      expect(calls('GET', '/api/cases/case-1/pr/preview')).toHaveLength(0)
      await panel.find('[data-test="pr-open"]').trigger('click')
      await flushPromises()
      const pv = wrapper.find('[data-test="pr-preview"]')
      expect(pv.text()).toContain('pao/case-1-case')
      expect(pv.text()).toContain('修正：加總')
      expect(pv.text()).toContain('src/sum.js')
      expect(pv.find('[data-test="pr-partial"]').text()).toContain('還沒完成的版本')
      const go = pv.find('[data-test="pr-push"]')
      expect((go.element as HTMLButtonElement).disabled).toBe(true)
      expect(calls('POST', '/api/cases/case-1/pr')).toHaveLength(0)
      await pv.find('[data-test="pr-allow-partial"]').setValue(true)
      await go.trigger('click')
      await flushPromises()
      const post = calls('POST', '/api/cases/case-1/pr')
      expect(post).toHaveLength(1)
      expect(JSON.parse(String(post[0]?.[1]?.body))).toEqual({ partial: true })
      expect(wrapper.find('[data-test="pr-done"]').text()).toContain('PR 開好了')
      expect(wrapper.find('[data-test="pr-url"]').attributes('href')).toBe(pr.url)
      expect(wrapper.find('[data-test="pr-state"]').text()).toContain('推的時候案件還沒完成')
    } finally {
      fc.pullRequest = saved
    }
  })

  it('#103 預覽列出不會推的平台文件；預設不帶 includePlatformDocs，勾了才帶；推過的 PR 提醒不要改分支名稱', async () => {
    const fc = flowCase as FlowCase
    const saved = fc.pullRequest
    const pr = {
      url: 'https://github.example.invalid/my-org/shop/pull/7',
      repo: 'my-org/shop',
      branch: 'pao/case-1-case',
      baseBranch: 'main',
      commit: 'c'.repeat(40),
      branchTip: 'd'.repeat(40),
      partial: false,
      createdAt: T,
      pushedAt: T,
      pushes: 1,
      excludedFiles: 2,
      includePlatformDocs: false,
    }
    const docs = ['docs/requirements/speed-up.md', 'verification/baseline.md']
    route((url, method) => {
      if (url === '/api/companies')
        return json({ companies: [{ ...company, source: SOURCE, timeline: [] }] })
      if (url === '/api/cases/case-1/pr/preview')
        return json({ ...PREVIEW, partial: false, platformDocs: docs })
      if (url === '/api/cases/case-1/pr' && method === 'POST') {
        fc.pullRequest = pr
        return json({ pullRequest: pr, pushed: true, created: true }, 201)
      }
      return null
    })
    try {
      const wrapper = mount(CasesView)
      await flushPromises()
      await wrapper.find('[data-test="case-row"]').trigger('click')
      await flushPromises()
      expect(wrapper.find('[data-test="pr-rename-hint"]').exists()).toBe(false)
      await wrapper.find('[data-test="pr-open"]').trigger('click')
      await flushPromises()
      const box = wrapper.find('[data-test="pr-platform-docs"]')
      expect(box.text()).toContain('平台自己的文件（2 個）預設不會推進你的倉庫')
      expect(box.text()).toContain('下面這些不會出現在 PR 裡')
      const list = wrapper.find('[data-test="pr-platform-docs-list"]').text()
      for (const d of docs) expect(list).toContain(d)
      const include = wrapper.find('[data-test="pr-include-docs"]')
      expect((include.element as HTMLInputElement).checked).toBe(false)
      await wrapper.find('[data-test="pr-push"]').trigger('click')
      await flushPromises()
      expect(JSON.parse(String(calls('POST', '/api/cases/case-1/pr')[0]?.[1]?.body))).toEqual({})
      expect(wrapper.find('[data-test="pr-excluded"]').text()).toContain(
        '平台自己的文件 2 個沒有推',
      )
      const hint = wrapper.find('[data-test="pr-rename-hint"]').text()
      expect(hint).toContain('改 PR 的標題')
      expect(hint).toContain('不要改分支 pao/case-1-case 的名稱')
      expect(hint).toContain('GitHub 會把這個 PR 關掉')
      // 再推一次、這次勾「連平台文件一起推」
      await wrapper.find('[data-test="pr-open"]').trigger('click')
      await flushPromises()
      await wrapper.find('[data-test="pr-include-docs"]').setValue(true)
      expect(wrapper.find('[data-test="pr-platform-docs"]').text()).toContain(
        '下面這些會出現在 PR 裡',
      )
      await wrapper.find('[data-test="pr-push"]').trigger('click')
      await flushPromises()
      expect(JSON.parse(String(calls('POST', '/api/cases/case-1/pr')[1]?.[1]?.body))).toEqual({
        includePlatformDocs: true,
      })
    } finally {
      fc.pullRequest = saved
    }
  })

  it('推回被機密掃描擋下：顯示哪個檔案、哪條規則、哪個 commit，不顯示內容', async () => {
    route((url, method) => {
      if (url === '/api/companies')
        return json({ companies: [{ ...company, source: SOURCE, timeline: [] }] })
      if (url === '/api/cases/case-1/pr/preview') return json({ ...PREVIEW, partial: false })
      if (url === '/api/cases/case-1/pr' && method === 'POST')
        return json(
          {
            error: {
              code: 'PR_BLOCKED_SECRETS',
              message: '這次要推的新 commit 裡有 1 個地方看起來是機密，沒有推',
              details: {
                findings: [
                  {
                    path: 'src/config.js',
                    rule: 'claude-token',
                    where: 'history',
                    commit: '1234567890ab',
                  },
                ],
              },
            },
          },
          409,
        )
      return null
    })
    const wrapper = mount(CasesView)
    await flushPromises()
    await wrapper.find('[data-test="case-row"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-test="pr-open"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-test="pr-push"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="pr-error"]').text()).toContain('沒有推')
    const f = wrapper.find('[data-test="pr-findings"]').text()
    expect(f).toContain('src/config.js')
    expect(f).toContain('Claude 的 token')
    expect(f).toContain('1234567890ab')
  })
})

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

describe('CasesView：需求變更、改派選項、版本紀錄', () => {
  it('找使用者的問題有選項按鈕：按「改派」送 choice 與 agentId', async () => {
    const wrapper = mount(CasesView)
    await flushPromises()
    const q = wrapper.findAll('[data-test="question"]')[1]!
    expect(q.findAll('[data-test="choices"] button').map((b) => b.text())).toEqual([
      '改派給「工程師 2」（development-2）',
      '用新的對話重做',
      '取消這個工作項目',
    ])
    await q.find('[data-test="choice-reassign"]').trigger('click')
    await flushPromises()
    const ans = calls('POST', '/api/questions/case-1-q5/answer')
    expect(JSON.parse(String(ans[0]?.[1]?.body))).toEqual({
      choice: 'reassign',
      agentId: 'development-2',
    })
  })

  it('需求變更關卡顯示影響評估，按同意打 approve API', async () => {
    const wrapper = mount(CasesView)
    await flushPromises()
    const g = wrapper.findAll('[data-test="gate"]')[1]!
    expect(g.find('[data-test="change-detail"]').text()).toContain('4 小時、2000 TWD')
    await g.find('[data-test="approve-change"]').trigger('click')
    await flushPromises()
    expect(calls('POST', '/api/change-requests/case-1-cr7/approve')).toHaveLength(1)
    await g.find('[data-test="decline-change"]').trigger('click')
    await flushPromises()
    expect(calls('POST', '/api/change-requests/case-1-cr7/decline')).toHaveLength(1)
  })

  it('#88 架構文件核准：顯示架構摘要；核准打 architecture/approve，要求修改要寫意見；進度落後通知', async () => {
    const archGate: CaseGate & { companyName: string; caseTitle: string } = {
      ...gate,
      id: 'case-1-g20',
      kind: 'architecture',
      nodeId: 'confirm-architecture',
      options: [],
      detail: '系統架構：Vue＋Node.js＋SQLite',
    }
    const inbox: InboxResponse = {
      questions: [],
      gates: [archGate],
      late: [
        {
          companyId: 'acme',
          companyName: '測試公司',
          caseId: 'case-1',
          caseTitle: '記帳',
          workItemId: 'wi-3',
          title: '資料表與 migration',
          role: 'db',
          dueAt: '2026-11-26T03:00:00.000Z',
          notifiedAt: '2026-11-26T03:10:00.000Z',
        },
      ],
    }
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input, init) =>
      String(input) === '/api/inbox' ? json(inbox) : base(input, init),
    )
    const wrapper = mount(CasesView)
    await flushPromises()
    const g = wrapper.find('[data-test="gate"]')
    expect(g.text()).toContain('架構文件等你核准')
    expect(wrapper.find('[data-test="architecture-detail"]').text()).toContain('SQLite')
    expect(wrapper.find('[data-test="late"]').text()).toContain('資料表與 migration')
    // 要求修改沒寫意見不能按
    const ret = wrapper.find('[data-test="return-architecture"]')
    expect((ret.element as HTMLButtonElement).disabled).toBe(true)
    await wrapper.find('[data-test="approve-architecture"]').trigger('click')
    await flushPromises()
    const ap = calls('POST', '/api/cases/case-1/architecture/approve')
    expect(JSON.parse(String(ap[0]?.[1]?.body))).toEqual({})
    await g.find('input[size="30"]').setValue('資料庫改用 PostgreSQL')
    await wrapper.find('[data-test="return-architecture"]').trigger('click')
    await flushPromises()
    const rt = calls('POST', '/api/cases/case-1/architecture/return')
    expect(JSON.parse(String(rt[0]?.[1]?.body))).toEqual({ comment: '資料庫改用 PostgreSQL' })
  })

  it('案件頁顯示需求文件版本，並可以提出需求變更', async () => {
    const wrapper = mount(CasesView)
    await flushPromises()
    await wrapper.find('[data-test="case-row"]').trigger('click')
    await flushPromises()
    const rows = wrapper.findAll('[data-test="version-row"]')
    expect(rows.map((r) => r.text())).toEqual([
      expect.stringContaining('v1已被取代'),
      expect.stringContaining('v2現行'),
    ])
    expect(rows[1]!.text()).toContain('需求變更：要匯出 Excel')
    await wrapper.find('input[name="change"]').setValue('加上月報')
    await wrapper.find('input[name="changeReason"]').setValue('老闆要看')
    await wrapper.find('[data-test="change-form"]').trigger('submit')
    await flushPromises()
    const cr = calls('POST', '/api/cases/case-1/change-requests')
    expect(JSON.parse(String(cr[0]?.[1]?.body))).toEqual({ change: '加上月報', reason: '老闆要看' })
  })

  it('#92 優化工作項目顯示從哪來、優化前後數據與有沒有改善', async () => {
    const fc = flowCase as FlowCase
    const saved = fc.workItems
    fc.workItems = [
      {
        id: 'wi-4',
        title: '優化（驗證提出）：清單 API 200 ms 內',
        doneWhen: '200 ms 內',
        status: 'open',
        rejects: 1,
        fromUserReturn: false,
        source: 'optimization',
        redoCount: 0,
        worktree: null,
        mergedCommit: null,
        role: 'optimization',
        dependsOn: ['wi-2'],
        priority: null,
        estimateHours: null,
        estimateMinutes: 12,
        scaffold: true,
        covers: ['ac-1', 'ac-2'],
        mergeConflict: {
          files: ['src/shared.ts'],
          withWorkItemIds: ['wi-2'],
          at: '2026-11-20T01:00:00.000Z',
        },
        syncedMain: null,
        dueAt: null,
        lateNotifiedAt: null,
        skipReason: null,
        optimization: {
          trigger: 'verification',
          key: 'performance|清單api200ms內',
          target: '清單 API 200 ms 內',
          evidence: '量到 840 ms',
          scope: ['performance'],
          ui: false,
          sourceWorkItemId: 'wi-2',
          requestedBy: 'test-engineer',
          group: null,
          metrics: [
            {
              name: '回應時間',
              unit: 'ms',
              before: 840,
              after: 120,
              betterWhen: 'lower',
              method: 'curl 20 次中位數',
            },
          ],
          improved: true,
        },
        createdAt: T,
        updatedAt: T,
      },
    ]
    try {
      const wrapper = mount(CasesView)
      await flushPromises()
      await wrapper.find('[data-test="case-row"]').trigger('click')
      await flushPromises()
      const row = wrapper.find('[data-test="work-item-row"]')
      expect(row.text()).toContain('optimization')
      expect(wrapper.find('[data-test="work-item-optimization"]').text()).toBe(
        '驗證提出的優化：清單 API 200 ms 內（有改善：回應時間 840→120 ms）',
      )
      // 專案骨架、涵蓋的驗收條件、估計分鐘、合併衝突都看得到
      expect(wrapper.find('[data-test="work-item-scaffold"]').exists()).toBe(true)
      expect(wrapper.find('[data-test="work-item-covers"]').text()).toBe('驗收條件：ac-1、ac-2')
      expect(row.text()).toContain('估 12 分鐘')
      expect(wrapper.find('[data-test="work-item-conflict"]').text()).toContain('src/shared.ts')
    } finally {
      fc.workItems = saved
    }
  })
  it('#94 結案確認顯示整體驗收的結果；案件頁列出每一輪逐項的結果', async () => {
    const fc = flowCase as FlowCase
    const savedRounds = fc.acceptanceRounds
    const detail =
      '整體驗收通過（第 2 輪）：2 項驗收條件，1 項通過、0 項不過、1 項無法驗證\n無法驗證、請你自己確認的項目：\n- ac-2 用信用卡付款：要真的金流'
    const inbox: InboxResponse = {
      questions: [],
      gates: [{ ...gate, id: 'case-1-g20', kind: 'close', options: [], detail }],
      late: [],
    }
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input, init) =>
      String(input) === '/api/inbox' ? json(inbox) : base(input, init),
    )
    fc.acceptanceRounds = [
      {
        round: 1,
        status: 'failed',
        requirementVersion: 1,
        criteria: [{ id: 'ac-1', text: '可以新增一筆支出' }],
        criteriaHandoffId: null,
        verifiers: [],
        results: [
          {
            id: 'ac-1',
            text: '可以新增一筆支出',
            result: 'fail',
            evidence: '清單沒有多一筆',
            howVerified: '實際新增一筆',
            fixRole: 'backend',
            fixHint: '',
            by: ['test-engineer'],
          },
        ],
        fullTests: [{ agentId: 'test-engineer', command: 'npm test', passed: true, summary: '' }],
        fixWorkItemIds: ['wi-3'],
        summaryHandoffId: null,
        startedAt: T,
        finishedAt: T,
      },
    ]
    try {
      const wrapper = mount(CasesView)
      await flushPromises()
      expect(wrapper.find('[data-test="close-detail"]').text()).toContain('1 項無法驗證')
      expect(wrapper.find('[data-test="close-detail"]').text()).toContain('- ac-2 用信用卡付款')
      expect(wrapper.find('[data-test="approve-close"]').exists()).toBe(true)
      await wrapper.find('[data-test="case-row"]').trigger('click')
      await flushPromises()
      const round = wrapper.find('[data-test="acceptance-round"]')
      expect(round.text()).toContain('第 1 輪：沒過（修正中）')
      expect(round.text()).toContain('修正工作項目 wi-3')
      expect(round.find('tr[data-result="fail"]').text()).toContain('（交給 backend）')
      expect(round.text()).toContain('完整測試（test-engineer）：npm test → 通過')
    } finally {
      fc.acceptanceRounds = savedRounds
    }
  })
})

describe('CasesView：匯出成品（#93）', () => {
  it('選了案件才有「匯出成品」按鈕；按下去開對話框並讀這個案件的匯出清單', async () => {
    const wrapper = mount(CasesView, { attachTo: document.body })
    await flushPromises()
    expect(wrapper.find('[data-test="export-open"]').exists()).toBe(false)
    await wrapper.find('[data-test="case-row"]').trigger('click')
    await flushPromises()
    const button = wrapper.find('[data-test="export-open"]')
    expect(button.text()).toBe('匯出成品')
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input, init) =>
      String(input) === '/api/cases/case-1/exports'
        ? json({
            caseId: 'case-1',
            companyId: 'acme',
            caseStatus: 'waiting_plan_approval',
            partialNow: true,
            keepLatest: 5,
            exports: [],
            lastFailure: null,
          })
        : base(input, init),
    )
    await button.trigger('click')
    await flushPromises()
    expect(calls('GET', '/api/cases/case-1/exports')).toHaveLength(1)
    const dialog = wrapper.find('[data-testid="export-dialog"]')
    expect(dialog.exists()).toBe(true)
    expect(dialog.find('[data-testid="export-partial-now"]').exists()).toBe(true)
    wrapper.unmount()
  })
})
