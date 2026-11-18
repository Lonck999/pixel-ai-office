import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { CompanyRecord } from '@pixel-ai-office/shared'
import CompaniesView from '../views/CompaniesView.vue'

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
    ...over,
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
