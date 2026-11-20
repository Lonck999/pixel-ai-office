import { ref } from 'vue'
import { defineStore } from 'pinia'
import type { UpgradeStatusResponse } from '@pixel-ai-office/shared'
import * as api from '@/api/companies'
import type { CompanyEvent } from '@/building/companyEvents'

export type CompanyUpgradeStatus = UpgradeStatusResponse['companies'][number]

/** 這些公司事件會改變「要不要升級／能不能還原」，收到就重抓 */
const RELOAD_CHANGES = new Set(['created', 'config-upgraded', 'config-rolled-back'])

/**
 * 部門分工升級狀態（#89）：每家公司是不是新版、能不能還原。
 * 大樓總覽與公司清單用來顯示「有新版部門分工可升級」與「還原」。
 */
export const useUpgradeStore = defineStore('upgrade', () => {
  const status = ref<Record<string, CompanyUpgradeStatus>>({})
  const error = ref<string | null>(null)

  async function load(): Promise<void> {
    try {
      const res = await api.upgradeStatus()
      status.value = Object.fromEntries(res.companies.map((c) => [c.companyId, c]))
      error.value = null
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
    }
  }

  /** 公司事件：開公司、升級、還原 → 重抓 */
  function onCompanyEvent(e: CompanyEvent): void {
    if (e.type === 'company.updated' && RELOAD_CHANGES.has(e.change)) void load()
  }

  function of(companyId: string): CompanyUpgradeStatus | null {
    return status.value[companyId] ?? null
  }

  return { status, error, load, onCompanyEvent, of }
})
