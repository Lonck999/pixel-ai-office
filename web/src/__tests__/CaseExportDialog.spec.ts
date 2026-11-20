import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { ExportFailure, ExportListResponse, ExportManifest } from '@pixel-ai-office/shared'
import CaseExportDialog from '../components/CaseExportDialog.vue'

// 匯出成品對話框（#93）：留著的匯出與下載連結、還沒完成的版本警告、被機密掃描擋下的清單

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'

function manifest(over: Partial<ExportManifest> = {}): ExportManifest {
  return {
    schemaVersion: 1,
    id: '20261120T010001000Z',
    companyId: 'acme',
    caseId: 'case-1',
    caseTitle: '里程換算',
    caseStatus: 'closed',
    branch: 'main',
    commit: COMMIT,
    createdAt: '2026-11-20T01:00:01.000Z',
    trigger: 'auto-close',
    partial: false,
    unmergedBranches: [],
    fileCount: 12,
    commitCount: 9,
    artifacts: {
      zip: {
        file: 'source.zip',
        downloadName: 'acme-case-1-a1b2c3d.zip',
        size: 2048,
        sha256: 'a'.repeat(64),
      },
      bundle: {
        file: 'repo.bundle',
        downloadName: 'acme-case-1-a1b2c3d.bundle',
        size: 3 * 1024 * 1024,
        sha256: 'b'.repeat(64),
      },
    },
    secretScan: { clean: true, rules: ['claude-token'], scannedCommits: 9 },
    ...over,
  }
}

let list: ExportListResponse
let postResponse: () => Response
const calls: Array<{ method: string; url: string }> = []

function listOf(over: Partial<ExportListResponse> = {}): ExportListResponse {
  return {
    caseId: 'case-1',
    companyId: 'acme',
    caseStatus: 'closed',
    partialNow: false,
    keepLatest: 5,
    exports: [],
    lastFailure: null,
    ...over,
  }
}

beforeEach(() => {
  calls.length = 0
  list = listOf()
  postResponse = () => json({ export: manifest() }, 201)
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>((input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ method, url })
      if (method === 'GET' && url === '/api/cases/case-1/exports')
        return Promise.resolve(json(list))
      if (method === 'POST' && url === '/api/cases/case-1/export')
        return Promise.resolve(postResponse())
      return Promise.resolve(json({ error: { code: 'NOT_FOUND', message: '沒有' } }, 404))
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function open() {
  const wrapper = mount(CaseExportDialog, {
    props: { caseId: 'case-1', caseTitle: '里程換算' },
    attachTo: document.body,
  })
  await flushPromises()
  return wrapper
}

describe('CaseExportDialog', () => {
  it('列出留著的匯出：commit、時間、檔案數、大小，zip 與 bundle 的下載連結', async () => {
    list = listOf({
      exports: [
        manifest(),
        manifest({
          id: '20261119T230000000Z',
          createdAt: '2026-11-19T23:00:00.000Z',
          trigger: 'manual',
          partial: true,
          caseStatus: 'active',
          unmergedBranches: ['work/wi-2', 'work/wi-3'],
        }),
      ],
    })
    const wrapper = await open()
    expect(wrapper.find('[role="dialog"]').text()).toContain('匯出成品：里程換算')
    const rows = wrapper.findAll('[data-testid="export-row"]')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.text()).toContain('a1b2c3d')
    expect(rows[0]!.text()).toContain('12 個檔案、9 個 commit')
    expect(rows[0]!.text()).toContain('結案時自動匯出')
    expect(rows[0]!.find('[data-testid="export-partial"]').exists()).toBe(false)
    const zip = rows[0]!.find('[data-testid="export-download-zip"]')
    expect(zip.attributes('href')).toBe(
      '/api/cases/case-1/exports/20261120T010001000Z/download?kind=zip',
    )
    expect(zip.attributes('download')).toBe('acme-case-1-a1b2c3d.zip')
    expect(zip.text()).toBe('zip（2.0 KB）')
    const bundle = rows[0]!.find('[data-testid="export-download-bundle"]')
    expect(bundle.attributes('href')).toBe(
      '/api/cases/case-1/exports/20261120T010001000Z/download?kind=bundle',
    )
    expect(bundle.text()).toBe('git bundle（3.0 MB）')
    // 還沒完成的版本：標出來，並列出沒合併的工作分支
    expect(rows[1]!.text()).toContain('手動匯出')
    expect(rows[1]!.find('[data-testid="export-partial"]').text()).toContain('還沒完成的版本')
    expect(rows[1]!.find('[data-testid="export-unmerged"]').text()).toContain(
      'work/wi-2、work/wi-3',
    )
    // 案件已經結案：沒有「還沒完成」的警告
    expect(wrapper.find('[data-testid="export-partial-now"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="export-create"]').text()).toBe('現在匯出')
    wrapper.unmount()
  })

  it('案件還沒結案：先警告匯出的是還沒完成的版本；按匯出打 POST，完成後重新讀清單', async () => {
    list = listOf({ caseStatus: 'active', partialNow: true })
    const wrapper = await open()
    expect(wrapper.find('[data-testid="export-empty"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="export-partial-now"]').text()).toContain('還沒完成的版本')
    const button = wrapper.find('[data-testid="export-create"]')
    expect(button.text()).toBe('匯出目前的版本')
    postResponse = () => {
      list = listOf({
        caseStatus: 'active',
        partialNow: true,
        exports: [manifest({ partial: true, trigger: 'manual', caseStatus: 'active' })],
      })
      return json({ export: list.exports[0] }, 201)
    }
    await button.trigger('click')
    await flushPromises()
    expect(calls.filter((c) => c.method === 'POST')).toEqual([
      { method: 'POST', url: '/api/cases/case-1/export' },
    ])
    expect(wrapper.find('[data-testid="export-done"]').text()).toContain('a1b2c3d')
    expect(wrapper.findAll('[data-testid="export-row"]')).toHaveLength(1)
    wrapper.unmount()
  })

  it('被機密掃描擋下（409）：列出檔案與規則，沒有下載連結', async () => {
    const wrapper = await open()
    postResponse = () =>
      json(
        {
          error: {
            code: 'EXPORT_BLOCKED_SECRETS',
            message: '機密掃描擋下這次匯出：2 個地方看起來有 token、金鑰或 .env',
            details: {
              findings: [
                { path: 'api/.env', rule: 'env-file', where: 'tree', commit: null },
                {
                  path: 'notes/setup.md',
                  rule: 'claude-token',
                  where: 'history',
                  commit: 'abcdef012345',
                },
              ],
              truncated: false,
            },
          },
        },
        409,
      )
    await wrapper.find('[data-testid="export-create"]').trigger('click')
    await flushPromises()
    // 原因寫在紅框裡，不重複顯示一般的錯誤訊息
    expect(wrapper.find('[data-testid="export-error"]').exists()).toBe(false)
    const blocked = wrapper.find('[data-testid="export-blocked"]')
    expect(blocked.text()).toContain('沒有產生任何檔案')
    const items = blocked.findAll('[data-testid="export-finding"]').map((li) => li.text())
    expect(items).toHaveLength(2)
    expect(items[0]).toContain('api/.env')
    expect(items[0]).toContain('.env 檔')
    expect(items[0]).toContain('main 現在的內容')
    expect(items[1]).toContain('notes/setup.md')
    expect(items[1]).toContain('Claude 的 token')
    expect(items[1]).toContain('只在歷史裡，commit abcdef012345')
    expect(wrapper.find('[data-testid="export-download-zip"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('結案時的自動匯出被擋下：打開對話框就看得到原因', async () => {
    const lastFailure: ExportFailure = {
      at: '2026-11-20T01:00:01.000Z',
      trigger: 'auto-close',
      code: 'EXPORT_BLOCKED_SECRETS',
      message: '機密掃描擋下這次匯出',
      findings: [{ path: 'deploy/run.sh', rule: 'secret-assignment', where: 'tree', commit: null }],
    }
    list = listOf({ lastFailure })
    const wrapper = await open()
    const blocked = wrapper.find('[data-testid="export-blocked"]')
    expect(blocked.text()).toContain('結案時的自動匯出')
    expect(blocked.text()).toContain('deploy/run.sh')
    wrapper.unmount()

    // 其他原因（例如容器沒開）顯示訊息
    list = listOf({
      lastFailure: { ...lastFailure, code: 'EXPORT_GIT_FAILED', message: 'git 失敗', findings: [] },
    })
    const w2 = await open()
    expect(w2.find('[data-testid="export-blocked"]').exists()).toBe(false)
    expect(w2.find('[data-testid="export-last-failure"]').text()).toContain('git 失敗')
    w2.unmount()
  })
})
