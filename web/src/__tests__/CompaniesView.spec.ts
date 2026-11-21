import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type {
  CompanyRecord,
  DetectEnvironmentResponse,
  EnvironmentsResponse,
  GithubStatusResponse,
  UpgradeStatusResponse,
} from '@pixel-ai-office/shared'
import CompaniesView from '../views/CompaniesView.vue'
import { upgradePreview } from './upgradeFixtures'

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
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z',
    container: { name: 'pao-company-acme', state: 'running', lastError: null },
    source: null,
    timeline: [],
    environment: { envs: [], image: null, probe: null, detected: null },
    ...over,
  }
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

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>
let upgradeStatus: UpgradeStatusResponse = { templateVersion: 'cfg-new', companies: [] }
const GITHUB_OFF: GithubStatusResponse = {
  enabled: false,
  allowedOwners: [],
  reason: '「接手現有專案」沒有開',
}
let githubStatus: GithubStatusResponse = GITHUB_OFF
// 容器的環境（#103）：有哪些選用環境、映像檔建好了沒；匯入前的偵測
const BASE_IMAGE = 'pixel-ai-office/company-base:dev'
const ENVIRONMENTS: EnvironmentsResponse = {
  dockerEnabled: true,
  baseImage: BASE_IMAGE,
  baseBuilt: true,
  options: [
    { id: 'python', name: 'Python', summary: 'python3＋pip＋venv＋uv' },
    { id: 'postgres', name: 'PostgreSQL', summary: '只給測試用的 PostgreSQL' },
    { id: 'cpp', name: 'C/C++（CMake）', summary: 'cmake＋ninja' },
  ],
  images: [
    { envs: ['python'], image: `${BASE_IMAGE}-python`, state: 'built' },
    { envs: ['postgres'], image: `${BASE_IMAGE}-postgres`, state: 'missing' },
    { envs: ['python', 'postgres'], image: `${BASE_IMAGE}-python-postgres`, state: 'stale' },
  ],
}
let environments: EnvironmentsResponse = ENVIRONMENTS
const DETECTED: DetectEnvironmentResponse = {
  repo: 'my-org/shop',
  branch: 'develop',
  commit: 'abcdef1234567890abcdef1234567890abcdef12',
  fileCount: 120,
  detection: {
    envs: ['python', 'postgres'],
    reasons: [
      { env: 'python', file: 'pyproject.toml', reason: '有 pyproject.toml（Python 專案的設定檔）' },
      { env: 'postgres', file: 'docker-compose.yml', reason: 'compose 檔用了 postgres:16 映像檔' },
    ],
  },
}
let detectCalls: unknown[] = []

beforeEach(() => {
  setActivePinia(createPinia())
  upgradeStatus = { templateVersion: 'cfg-new', companies: [] }
  githubStatus = GITHUB_OFF
  environments = ENVIRONMENTS
  detectCalls = []
  fetchMock = vi.fn<typeof fetch>()
  // 部門分工升級狀態（#89）與接手現有專案的開關（#100）另外回答，不佔用各測試排好的回應順序
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    String(input) === '/api/companies/upgrade-status'
      ? Promise.resolve(json(upgradeStatus))
      : String(input) === '/api/github/status'
        ? Promise.resolve(json(githubStatus))
        : String(input) === '/api/environments'
          ? Promise.resolve(json(environments))
          : String(input) === '/api/github/detect-environment'
            ? (detectCalls.push(JSON.parse(String(init?.body))), Promise.resolve(json(DETECTED)))
            : fetchMock(input as string, init),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('CompaniesView', () => {
  it('沒有公司時顯示提示', async () => {
    fetchMock.mockResolvedValueOnce(json({ companies: [] }))
    const wrapper = mount(CompaniesView)
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/companies',
      expect.objectContaining({ method: 'GET' }),
    )
    expect(wrapper.text()).toContain('還沒有公司')
  })

  it('列出公司、狀態與容器狀態', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        companies: [
          company(),
          company({
            id: 'beta',
            name: '乙公司',
            floor: 2,
            status: 'paused',
            priority: true,
            container: { name: 'x', state: 'exited', lastError: null },
          }),
        ],
      }),
    )
    const wrapper = mount(CompaniesView)
    await flushPromises()
    const rows = wrapper.findAll('tbody tr')
    expect(rows).toHaveLength(2)
    expect(rows[0]?.text()).toContain('甲公司')
    expect(rows[0]?.text()).toContain('營運中')
    expect(rows[0]?.text()).toContain('執行中')
    expect(rows[1]?.text()).toContain('暫停')
    expect(rows[1]?.text()).toContain('優先')
    expect(rows[1]?.text()).toContain('恢復')
  })

  it('開新公司：送出名稱後重新載入', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ companies: [] }))
      .mockResolvedValueOnce(json({ company: company() }, 201))
      .mockResolvedValueOnce(json({ companies: [company()] }))
    const wrapper = mount(CompaniesView)
    await flushPromises()
    await wrapper.find('input[name="name"]').setValue('甲公司')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(url).toBe('/api/companies')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ name: '甲公司', priority: false })
    expect(wrapper.text()).toContain('甲公司')
  })

  it('暫停按鈕呼叫 API；錯誤顯示後端的中文訊息', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ companies: [company()] }))
      .mockResolvedValueOnce(
        json({ error: { code: 'COMPANY_NOT_FOUND', message: '找不到公司「acme」' } }, 404),
      )
    const wrapper = mount(CompaniesView)
    await flushPromises()
    const pause = wrapper.findAll('button').find((b) => b.text() === '暫停')
    await pause?.trigger('click')
    await flushPromises()
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/companies/acme/pause')
    expect(wrapper.find('[role="alert"]').text()).toBe('找不到公司「acme」')
  })
})

describe('CompaniesView（即時更新）', () => {
  const T1 = '2026-11-18T01:00:00.000Z'
  const T2 = '2026-11-18T02:00:00.000Z'

  beforeEach(() => {
    FakeEventSource.last = null
    vi.stubGlobal('EventSource', FakeEventSource)
  })

  it('別的分頁暫停／恢復／改優先／開公司／封存：表格馬上更新，不重抓清單', async () => {
    fetchMock.mockResolvedValue(json({ companies: [company()] }))
    const wrapper = mount(CompaniesView)
    await flushPromises()
    const es = FakeEventSource.last!
    expect(es.url).toBe('/api/agents/stream')
    es.emit('ready', {})
    await flushPromises()
    expect(wrapper.find('[data-test="live"]').text()).toBe('即時更新中')
    const fetches = fetchMock.mock.calls.length
    const row = (id: string) => wrapper.find(`tr[data-company="${id}"]`)

    es.emit('company.updated', {
      type: 'company.updated',
      change: 'paused',
      company: company({ status: 'paused', updatedAt: T1 }),
    })
    await flushPromises()
    expect(row('acme').text()).toContain('暫停')
    expect(row('acme').text()).toContain('恢復')

    // 比表格那一筆舊的事件丟掉
    es.emit('company.updated', {
      type: 'company.updated',
      change: 'resumed',
      company: company({ updatedAt: '2026-11-18T00:30:00.000Z' }),
    })
    await flushPromises()
    expect(row('acme').text()).toContain('恢復')

    es.emit('company.updated', {
      type: 'company.updated',
      change: 'priority',
      company: company({ priority: true, updatedAt: T2 }),
    })
    await flushPromises()
    expect(row('acme').text()).toContain('營運中')
    expect(row('acme').text()).toContain('優先')

    es.emit('company.updated', {
      type: 'company.updated',
      change: 'created',
      company: company({ id: 'beta', name: '乙公司', floor: 2, updatedAt: T2 }),
    })
    await flushPromises()
    expect(wrapper.findAll('tbody tr')).toHaveLength(2)
    expect(row('beta').text()).toContain('乙公司')

    es.emit('company.archived', {
      type: 'company.archived',
      company: company({ status: 'archived', updatedAt: '2026-11-18T03:00:00.000Z' }),
    })
    await flushPromises()
    expect(row('acme').exists()).toBe(false)
    // 封存後晚到的舊事件不會讓公司回來
    es.emit('company.updated', {
      type: 'company.updated',
      change: 'resumed',
      company: company({ updatedAt: T2 }),
    })
    await flushPromises()
    expect(row('acme').exists()).toBe(false)
    expect(fetchMock.mock.calls.length).toBe(fetches)
  })

  it('勾「顯示已封存」時，封存事件換成封存後的資料（不拿掉）', async () => {
    fetchMock.mockResolvedValue(json({ companies: [company()] }))
    const wrapper = mount(CompaniesView)
    await flushPromises()
    await wrapper.find('.toolbar input[type="checkbox"]').setValue(true)
    await flushPromises()
    FakeEventSource.last!.emit('company.archived', {
      type: 'company.archived',
      company: company({ status: 'archived', updatedAt: T1 }),
    })
    await flushPromises()
    expect(wrapper.find('tr[data-company="acme"]').text()).toContain('已封存')
  })

  it('重新連上（ready）時重抓清單；離開頁面時關掉連線', async () => {
    fetchMock.mockResolvedValue(json({ companies: [company()] }))
    const wrapper = mount(CompaniesView)
    await flushPromises()
    const es = FakeEventSource.last!
    const before = fetchMock.mock.calls.length
    es.emit('ready', {})
    await flushPromises()
    expect(fetchMock.mock.calls.length).toBe(before + 1)
    wrapper.unmount()
    expect(es.readyState).toBe(2)
  })
})

describe('CompaniesView（#100 接手現有專案）', () => {
  it('允許清單沒開：沒有來源倉庫的欄位，說明要設哪個設定', async () => {
    fetchMock.mockResolvedValueOnce(json({ companies: [] }))
    const wrapper = mount(CompaniesView)
    await flushPromises()
    expect(wrapper.find('input[name="repo"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="source-disabled"]').text()).toContain(
      'PAO_GITHUB_ALLOWED_OWNERS',
    )
  })

  it('允許清單有開：填倉庫與分支送出 source；公司列顯示來源、起點 commit 與匯入／推回紀錄', async () => {
    githubStatus = { ...GITHUB_OFF, enabled: true, allowedOwners: ['my-org'], reason: null }
    const imported = company({
      source: {
        provider: 'github',
        repo: 'my-org/shop',
        baseBranch: 'develop',
        baseCommit: 'abcdef1234567890abcdef1234567890abcdef12',
        defaultBranch: 'main',
        importedAt: '2026-11-21T02:00:00.000Z',
        fileCount: 120,
        commitCount: 45,
      },
      timeline: [
        {
          at: '2026-11-21T02:00:00.000Z',
          type: 'source.imported',
          text: '從 my-org/shop 的分支 develop 匯入',
          caseId: null,
        },
        {
          at: '2026-11-21T05:00:00.000Z',
          type: 'pr.pushed',
          text: '案件「加快報表」推回，PR：https://github.example.invalid/my-org/shop/pull/3',
          caseId: 'case-1',
        },
      ],
    })
    fetchMock
      .mockResolvedValueOnce(json({ companies: [] }))
      .mockResolvedValueOnce(json({ company: imported }, 201))
      .mockResolvedValueOnce(json({ companies: [imported] }))
    const wrapper = mount(CompaniesView)
    await flushPromises()
    expect(wrapper.find('[data-test="source-hint"]').text()).toContain('my-org')
    expect(wrapper.find('[data-test="source-hint"]').text()).toContain('客戶的專案要先得到對方同意')
    await wrapper.find('input[name="name"]').setValue('接手的店')
    await wrapper.find('input[name="repo"]').setValue(' my-org/shop ')
    await wrapper.find('input[name="branch"]').setValue('develop')
    // #103：第一次按只是看這個倉庫需要什麼環境（還沒開公司），把提議顯示出來
    expect(wrapper.find('button[type="submit"]').text()).toBe('下一步：看這個倉庫需要什麼環境')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(detectCalls).toEqual([{ repo: 'my-org/shop', branch: 'develop' }])
    expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'POST')).toBe(false)
    const det = wrapper.find('[data-test="env-detected"]').text()
    expect(det).toContain('建議用「基礎環境＋Python＋PostgreSQL」')
    expect(det).toContain('pyproject.toml')
    expect(det).toContain('compose 檔用了 postgres:16 映像檔')
    expect((wrapper.find('[data-test="env-python"]').element as HTMLInputElement).checked).toBe(
      true,
    )
    expect((wrapper.find('[data-test="env-postgres"]').element as HTMLInputElement).checked).toBe(
      true,
    )
    expect((wrapper.find('[data-test="env-cpp"]').element as HTMLInputElement).checked).toBe(false)
    // 這一組的映像檔要重建：先告訴使用者要等
    expect(wrapper.find('[data-test="env-image-hint"]').text()).toContain('要重建')
    // 使用者改掉提議（不要 PostgreSQL）再確認
    await wrapper.find('[data-test="env-postgres"]').setValue(false)
    expect(wrapper.find('button[type="submit"]').text()).toBe('匯入並開公司（基礎環境＋Python）')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!
    expect(JSON.parse(String(post[1]?.body))).toEqual({
      name: '接手的店',
      priority: false,
      source: { repo: 'my-org/shop', branch: 'develop' },
      envs: ['python'],
    })
    const src = wrapper.find('[data-test="company-source"]').text()
    expect(src).toContain('my-org/shop')
    expect(src).toContain('develop')
    expect(src).toContain('abcdef1')
    expect(src).toContain('120 個檔案')
    const tl = wrapper.find('[data-test="company-timeline"]').text()
    expect(tl).toContain('［匯入］')
    expect(tl).toContain('［推回］')
  })

  it('不填倉庫就是一般的開公司（不送 source）', async () => {
    githubStatus = { ...GITHUB_OFF, enabled: true, allowedOwners: ['my-org'], reason: null }
    fetchMock
      .mockResolvedValueOnce(json({ companies: [] }))
      .mockResolvedValueOnce(json({ company: company() }, 201))
      .mockResolvedValueOnce(json({ companies: [company()] }))
    const wrapper = mount(CompaniesView)
    await flushPromises()
    await wrapper.find('input[name="name"]').setValue('甲公司')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!
    expect(JSON.parse(String(post[1]?.body))).toEqual({ name: '甲公司', priority: false })
    expect(wrapper.find('[data-test="company-source"]').exists()).toBe(false)
  })
})

describe('CompaniesView（#89 部門分工升級）', () => {
  it('有新版的公司顯示「有新版部門分工可升級」；升級過的顯示可還原；點了打開預覽', async () => {
    upgradeStatus = {
      templateVersion: 'cfg-new',
      companies: [
        {
          companyId: 'acme',
          state: 'available',
          companyVersion: null,
          rollbackAvailable: false,
          error: null,
        },
        {
          companyId: 'beta',
          state: 'current',
          companyVersion: 'cfg-new',
          rollbackAvailable: true,
          error: null,
        },
      ],
    }
    fetchMock.mockResolvedValueOnce(
      json({ companies: [company(), company({ id: 'beta', name: '乙公司', floor: 2 })] }),
    )
    fetchMock.mockResolvedValueOnce(
      json(upgradePreview({ companyId: 'acme', companyName: '甲公司' })),
    )
    const wrapper = mount(CompaniesView, { attachTo: document.body })
    await flushPromises()
    const acme = wrapper.find('[data-company="acme"]')
    expect(acme.find('[data-testid="upgrade-available"]').text()).toBe('有新版部門分工可升級')
    expect(
      wrapper.find('[data-company="beta"] [data-testid="upgrade-rollback-open"]').exists(),
    ).toBe(true)
    await acme.find('[data-testid="upgrade-available"]').trigger('click')
    await flushPromises()
    expect(fetchMock.mock.calls[fetchMock.mock.calls.length - 1]?.[0]).toBe(
      '/api/companies/acme/upgrade/preview',
    )
    expect(wrapper.find('[data-testid="upgrade-dialog"]').text()).toContain('沒辦法保留')
    wrapper.unmount()
  })

  it('#103 開公司時選環境：三個選項都在；勾了才送 envs；還沒建映像檔的組合先提示要等', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ companies: [] }))
      .mockResolvedValueOnce(json({ company: company() }, 201))
      .mockResolvedValueOnce(json({ companies: [company()] }))
    const wrapper = mount(CompaniesView)
    await flushPromises()
    const choices = wrapper.find('[data-test="env-choices"]')
    expect(choices.text()).toContain('不選 = 只有基礎環境')
    for (const name of ['Python', 'PostgreSQL', 'C/C++（CMake）'])
      expect(choices.text()).toContain(name)
    expect(wrapper.find('[data-test="env-image-hint"]').exists()).toBe(false)
    await wrapper.find('[data-test="env-postgres"]').setValue(true)
    expect(wrapper.find('[data-test="env-image-hint"]').text()).toContain(
      '第一次用到「基礎環境＋PostgreSQL」',
    )
    await wrapper.find('input[name="name"]').setValue('甲公司')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!
    expect(JSON.parse(String(post[1]?.body))).toEqual({
      name: '甲公司',
      priority: false,
      envs: ['postgres'],
    })
  })

  it('#103 公司清單顯示環境；換環境送 PUT（會重建容器的說明在旁邊）；後端說有工作在跑就顯示原因', async () => {
    const before = company({
      environment: {
        envs: ['python'],
        image: `${BASE_IMAGE}-python`,
        probe: null,
        detected: { envs: ['python', 'postgres'], reasons: [] },
      },
    })
    const after = company({
      environment: { ...before.environment, envs: ['python', 'postgres'] },
    })
    fetchMock
      .mockResolvedValueOnce(json({ companies: [before] }))
      .mockResolvedValueOnce(
        json(
          {
            error: {
              code: 'ENV_CHANGE_BLOCKED',
              message: '還有 1 件工作在排隊、執行中或暫停中，現在不能換環境',
            },
          },
          409,
        ),
      )
      .mockResolvedValueOnce(json({ company: after }))
      .mockResolvedValueOnce(json({ companies: [after] }))
    const wrapper = mount(CompaniesView)
    await flushPromises()
    const env = wrapper.find('[data-test="company-env"]')
    expect(env.text()).toContain('環境：基礎環境＋Python')
    expect(env.text()).toContain(`${BASE_IMAGE}-python`)
    expect(wrapper.find('[data-test="company-env-detected"]').text()).toContain(
      '基礎環境＋Python＋PostgreSQL',
    )
    await wrapper.find('[data-test="env-edit"]').trigger('click')
    const editor = wrapper.find('[data-test="env-editor"]')
    expect(editor.text()).toContain('工作區與容器的家目錄都保留')
    expect((editor.find('[data-test="env-edit-python"]').element as HTMLInputElement).checked).toBe(
      true,
    )
    await editor.find('[data-test="env-edit-postgres"]').setValue(true)
    await editor.find('[data-test="env-apply"]').trigger('click')
    await flushPromises()
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(url).toBe('/api/companies/acme/environment')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(String(init.body))).toEqual({ envs: ['python', 'postgres'] })
    // 被擋下：原因顯示出來，編輯區還開著
    expect(wrapper.find('[role="alert"]').text()).toContain('現在不能換環境')
    expect(wrapper.find('[data-test="env-editor"]').exists()).toBe(true)
    // 再按一次成功：收起來、顯示新的環境
    await wrapper.find('[data-test="env-apply"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="env-editor"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="company-env"]').text()).toContain(
      '環境：基礎環境＋Python＋PostgreSQL',
    )
  })
})
