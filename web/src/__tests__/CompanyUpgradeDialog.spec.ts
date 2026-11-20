import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { UpgradePreviewResponse } from '@pixel-ai-office/shared'
import CompanyUpgradeDialog from '../components/CompanyUpgradeDialog.vue'
import { upgradePreview } from './upgradeFixtures'

// 部門分工升級預覽對話框（#89）：差異、你改過的地方、擋下的原因、升級、還原

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

let preview: UpgradePreviewResponse
let upgradeResponse: () => Response
const calls: Array<{ method: string; url: string }> = []

beforeEach(() => {
  preview = upgradePreview()
  calls.length = 0
  upgradeResponse = () => {
    preview = upgradePreview({
      state: 'current',
      customised: false,
      customisations: [],
      conflicts: [],
      rollback: {
        available: true,
        backupId: '2026-11-20T01-00-00-000Z',
        createdAt: '2026-11-20T01:00:00.000Z',
        toVersion: null,
      },
    })
    return json({
      companyId: 'a',
      changed: true,
      configVersion: 'cfg-new',
      backupId: '2026-11-20T01-00-00-000Z',
      preserved: [],
      notPreserved: [preview.conflicts[0] ?? upgradePreview().conflicts[0]],
      agentsAfter: 16,
    })
  }
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>((input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ method, url })
      if (method === 'GET' && url === '/api/companies/a/upgrade/preview')
        return Promise.resolve(json(preview))
      if (method === 'POST' && url === '/api/companies/a/upgrade')
        return Promise.resolve(upgradeResponse())
      if (method === 'POST' && url === '/api/companies/a/upgrade/rollback') {
        preview = upgradePreview()
        return Promise.resolve(
          json({ companyId: 'a', backupId: 'b1', configVersion: null, agentsAfter: 11 }),
        )
      }
      return Promise.resolve(json({ error: { code: 'NOT_FOUND', message: url } }, 404))
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function mountDialog() {
  const w = mount(CompanyUpgradeDialog, {
    props: { companyId: 'a', companyName: '公司a' },
    attachTo: document.body,
  })
  await flushPromises()
  return w
}

describe('CompanyUpgradeDialog', () => {
  it('顯示差異、保留與保留不了的地方；升級後顯示結果並可以還原', async () => {
    const w = await mountDialog()
    const text = w.text()
    expect(w.find('[data-testid="upgrade-state"]').text()).toContain('有新版部門分工可升級')
    expect(text).toContain('＋ 架構師（規劃，工具權限 architecture）')
    expect(text).toContain('－ 規劃（規劃）')
    expect(text).toContain('－ 使用者確認規劃')
    expect(text).toContain('＋ 使用者核准架構文件')
    expect(text).toContain('開發：1 人／3 座位 → 3 人／3 座位')
    expect(text).toContain('✓ 保留：agent「阿明經理」（pm-1）的名稱')
    expect(w.find('[data-testid="upgrade-conflict"]').text()).toContain('沒辦法保留')
    expect(w.find('[data-testid="upgrade-rollback"]').exists()).toBe(false)

    await w.find('[data-testid="upgrade-confirm"]').trigger('click')
    await flushPromises()
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/companies/a/upgrade')).toBe(
      true,
    )
    expect(w.text()).toContain('升級完成：現在有 16 個 agent')
    expect(w.emitted('changed')).toHaveLength(1)
    expect(w.find('[data-testid="upgrade-state"]').text()).toContain('已經是新版部門分工')
    expect(w.find('[data-testid="upgrade-confirm"]').exists()).toBe(false)

    await w.find('[data-testid="upgrade-rollback"]').trigger('click')
    await w.find('[data-testid="upgrade-rollback-confirm"]').trigger('click')
    await flushPromises()
    expect(
      calls.some((c) => c.method === 'POST' && c.url === '/api/companies/a/upgrade/rollback'),
    ).toBe(true)
    expect(w.text()).toContain('已還原成升級前的設定')
    expect(w.emitted('changed')).toHaveLength(2)
    w.unmount()
  })

  it('有工作在跑、案件停在舊關卡：列出原因，「升級」按不了', async () => {
    preview = upgradePreview({
      blockers: {
        ok: false,
        reasons: ['有 1 件 agent 工作在跑或排隊', '案件「記帳」：停在「規劃書確認」關卡'],
        runs: [{ runId: 'r1', departmentId: 'pm', agentId: 'pm-1', status: 'running' }],
        cases: [
          {
            caseId: 'c1',
            title: '記帳',
            status: 'waiting_plan_approval',
            reason: '停在「規劃書確認」關卡',
          },
        ],
      },
    })
    const w = await mountDialog()
    const blocked = w.find('[data-testid="upgrade-blocked"]')
    expect(blocked.text()).toContain('現在不能升級')
    expect(blocked.text()).toContain('有 1 件 agent 工作在跑或排隊')
    expect(blocked.text()).toContain('規劃書確認')
    expect(blocked.find('a').attributes('href')).toBe('/cases?company=a')
    expect(w.find('[data-testid="upgrade-confirm"]').attributes('disabled')).toBeDefined()
    w.unmount()
  })

  it('按升級時才被擋（409）：顯示後端的原因', async () => {
    upgradeResponse = () =>
      json(
        {
          error: {
            code: 'UPGRADE_BLOCKED',
            message: '現在不能升級：有 1 件 agent 工作在跑或排隊',
            details: {
              ok: false,
              reasons: ['有 1 件 agent 工作在跑或排隊'],
              runs: [{ runId: 'r1', departmentId: 'pm', agentId: 'pm-1', status: 'queued' }],
              cases: [],
            },
          },
        },
        409,
      )
    const w = await mountDialog()
    await w.find('[data-testid="upgrade-confirm"]').trigger('click')
    await flushPromises()
    expect(w.text()).toContain('現在不能升級：有 1 件 agent 工作在跑或排隊')
    expect(w.find('[data-testid="upgrade-blocked"]').exists()).toBe(true)
    expect(w.find('[data-testid="upgrade-confirm"]').attributes('disabled')).toBeDefined()
    expect(w.emitted('changed')).toBeUndefined()
    w.unmount()
  })
})
