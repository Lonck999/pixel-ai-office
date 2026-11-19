import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import type {
  CaseDocumentsResponse,
  RecordsResponse,
  SkillRecord,
  UsageResponse,
} from '@pixel-ai-office/shared'
import { summarizeSkill } from '@pixel-ai-office/shared'
import SkillsView from '../views/SkillsView.vue'
import DocsView from '../views/DocsView.vue'
import RecordsView from '../views/RecordsView.vue'
import UsageView from '../views/UsageView.vue'

/** #69 的四個頁面：技能庫（含外來技能點頭）、文件（HTML 安全）、工作紀錄（篩選）、用量（估算／訂閱） */

const T = '2026-11-19T01:00:00.000Z'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const createdBy = {
  companyId: 'alpha',
  caseId: 'case-1',
  departmentId: 'skills',
  agentId: 'skills-1',
  runId: 'r1',
  handoffId: 'h1',
  requestedBy: 'planning',
}

const skill: SkillRecord = {
  schemaVersion: 1,
  id: 'excel-export',
  name: '匯出 Excel',
  origin: 'external',
  sourceUrl: 'https://example.com/x',
  license: 'MIT',
  whenToUse: '要匯出 Excel 時',
  status: 'awaiting_approval',
  publishedVersion: null,
  latestVersion: '1.0.0',
  versions: [
    {
      version: '1.0.0',
      status: 'awaiting_approval',
      contentMd: '# 匯出 Excel',
      details: {},
      createdAt: T,
      createdBy,
      approvals: [
        {
          stage: 'review',
          decision: 'pass',
          by: { kind: 'department', companyId: 'alpha', departmentId: 'review', agentId: null },
          at: T,
          comment: '',
          caseId: 'case-1',
          handoffId: null,
          runId: null,
        },
      ],
      rejectedReason: null,
      publishedAt: null,
      gateId: 'case-1-g9',
    },
  ],
  createdAt: T,
  updatedAt: T,
}

const company = {
  schemaVersion: 1,
  id: 'alpha',
  name: '甲公司',
  floor: 1,
  status: 'active',
  priority: false,
  settings: {},
  templateId: 'default',
  createdAt: T,
  updatedAt: T,
  container: { name: 'pao-company-alpha', state: 'running', lastError: null },
}

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>
let billing: 'subscription' | 'api' = 'subscription'

beforeEach(() => {
  setActivePinia(createPinia())
  billing = 'subscription'
  fetchMock = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url === '/api/companies') return json({ companies: [company] })
    if (url === '/api/skills')
      return json({
        skills: [summarizeSkill(skill)],
        mount: { target: '/opt/skills', readonly: true, enabled: true },
      })
    if (url === '/api/skills/excel-export') return json({ skill, summary: summarizeSkill(skill) })
    if (url === '/api/skills/excel-export/versions/1.0.0')
      return json({
        version: skill.versions[0],
        html: '<h1>匯出 Excel</h1><img src=x onerror="alert(1)"><script>alert(2)</script>',
      })
    if (url.startsWith('/api/skills/excel-export/') && method === 'POST') return json({ case: {} })
    if (url === '/api/companies/alpha/docs')
      return json({
        companyId: 'alpha',
        cases: [
          {
            caseId: 'case-1',
            caseTitle: '報表',
            versions: 1,
            latestAt: T,
            latestSummary: '做到規劃',
          },
        ],
      })
    if (url === '/api/companies/alpha/docs/case-1') {
      const body: CaseDocumentsResponse = {
        companyId: 'alpha',
        caseId: 'case-1',
        documents: [
          {
            id: 'case-1-doc1',
            companyId: 'alpha',
            caseId: 'case-1',
            caseTitle: '報表',
            version: 1,
            handoffId: 'h1',
            runId: 'r1',
            departmentId: 'documentation',
            agentId: null,
            createdAt: T,
            agentDoc: {
              path: 'docs/a.md',
              status: '規劃中',
              next: ['確認'],
              cautions: [],
              decisions: [],
            },
            userSummary: '做到規劃',
            updatedFiles: [],
            sourceHandoffIds: [],
            handoverMd: '',
            summaryMd: '',
            workspaceFiles: ['docs/cases/case-1/白話摘要.md'],
            handoverHtml: '<h2>現在做到哪</h2><a href="javascript:alert(1)">壞連結</a>',
            summaryHtml: '<h1>白話摘要</h1><p>做到規劃</p><iframe src="https://evil"></iframe>',
          },
        ],
      }
      return json(body)
    }
    if (url.startsWith('/api/records/runs/'))
      return json({ run: null, companyId: 'alpha', events: [] })
    if (url.startsWith('/api/records')) {
      const body: RecordsResponse = {
        total: 1,
        offset: 0,
        limit: 50,
        retention: { days: null },
        records: [
          {
            type: 'run',
            at: T,
            companyId: 'alpha',
            caseId: 'case-1',
            departmentId: 'research',
            toDepartmentId: null,
            agentId: 'tech-research',
            runId: 'run-1',
            title: '工作 run-1：succeeded',
            detail: '完成',
            status: 'succeeded',
          },
        ],
      }
      return json(body)
    }
    if (url === '/api/settings/platform' && method === 'PUT') {
      const b = JSON.parse(String(init?.body)) as { billingMode?: 'subscription' | 'api' }
      if (b.billingMode) billing = b.billingMode
      return json({
        settings: { billingMode: billing, logRetentionDays: 7 },
        retention: { deleted: 2, days: 7 },
      })
    }
    if (url.startsWith('/api/usage')) {
      const row = {
        runs: 3,
        inputTokens: 3000,
        outputTokens: 600,
        cacheReadTokens: 15000,
        cacheCreationTokens: 300,
        durationMs: 4500,
        reportedCostUsd: 0,
        estimatedCostUsd: billing === 'api' ? 0.0123 : null,
      }
      const body: UsageResponse = {
        groupBy: 'company',
        billingMode: billing,
        estimated: true,
        currency: 'USD',
        pricingNote: '價格來源：測試',
        rows: [{ key: 'alpha', label: '甲公司', companyId: 'alpha', ...row }],
        totals: row,
      }
      return json(body)
    }
    return json({ error: { code: 'NOT_FOUND', message: '沒有' } }, 404)
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('技能庫頁 /skills', () => {
  it('列出技能、看版本與審查紀錄、外來技能可以點頭；SKILL.md 的 HTML 經過過濾', async () => {
    const w = mount(SkillsView)
    await flushPromises()
    expect(w.text()).toContain('/opt/skills')
    const row = w.get('[data-test=skill-row]')
    expect(row.text()).toContain('匯出 Excel')
    expect(row.text()).toContain('等你點頭')
    await row.trigger('click')
    await flushPromises()
    expect(w.get('[data-test=versions]').text()).toContain('審查：通過')
    const md = w.get('[data-test=skill-md]').html()
    expect(md).toContain('<h1>匯出 Excel</h1>')
    expect(md).not.toContain('<script')
    expect(md).not.toContain('<img')
    await w.get('[data-test=approve]').trigger('click')
    await flushPromises()
    expect(
      fetchMock.mock.calls.some(
        ([u, i]) => String(u) === '/api/skills/excel-export/approve' && i?.method === 'POST',
      ),
    ).toBe(true)
  })
})

describe('文件頁 /companies/:id/docs', () => {
  it('列出案件文件、白話摘要與交接文件切換；危險 HTML 被拿掉', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/companies/:id/docs', component: DocsView }],
    })
    await router.push('/companies/alpha/docs')
    const w = mount(DocsView, { global: { plugins: [router] } })
    await flushPromises()
    expect(w.get('[data-test=doc-case]').text()).toContain('報表')
    const html = w.get('[data-test=doc-html]').html()
    expect(html).toContain('白話摘要')
    expect(html).not.toContain('<iframe')
    await w.get('[data-test=show-handover]').trigger('click')
    const ho = w.get('[data-test=doc-html]').html()
    expect(ho).toContain('現在做到哪')
    expect(ho).not.toContain('javascript:')
  })
})

describe('工作紀錄頁 /records', () => {
  it('篩選條件變成查詢參數；設定保留天數', async () => {
    const w = mount(RecordsView)
    await flushPromises()
    expect(w.get('[data-test=record-row]').text()).toContain('run-1')
    await w.get('[data-test=f-company]').setValue('alpha')
    await w.get('[data-test=f-dept]').setValue('research')
    await w.get('[data-test=f-type]').setValue('run')
    await w.get('[data-test=filters]').trigger('submit')
    await flushPromises()
    const last = fetchMock.mock.calls
      .map(([u]) => String(u))
      .filter((u) => u.startsWith('/api/records?'))
      .pop()!
    expect(last).toContain('companyId=alpha')
    expect(last).toContain('departmentId=research')
    expect(last).toContain('type=run')
    await w.get('[data-test=retention]').setValue('7')
    await w.get('[data-test=save-retention]').trigger('click')
    await flushPromises()
    expect(w.text()).toContain('保留 7 天')
  })
})

describe('用量頁 /usage', () => {
  it('訂閱模式只看用量；切到 API 顯示「估算」金額', async () => {
    const w = mount(UsageView)
    await flushPromises()
    expect(w.get('[data-test=totals]').text()).toContain('訂閱制')
    expect(w.get('[data-test=usage]').text()).not.toContain('US$')
    await w.get('[data-test=mode-api]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test=usage]').text()).toContain('US$ 0.0123（估算）')
    expect(w.get('[data-test=pricing-note]').text()).toContain('價格來源')
  })
})
