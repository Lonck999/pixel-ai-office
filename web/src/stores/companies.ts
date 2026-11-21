import { ref } from 'vue'
import { defineStore } from 'pinia'
import type {
  CompanyAction,
  CompanyEnvId,
  CompanyRecord,
  CreateCompanyRequest,
} from '@pixel-ai-office/shared'
import * as api from '@/api/companies'
import { setPriority } from '@/api/building'
import { applyCompanyEvent, mergeFetchedCompanies } from '@/building/companyEvents'
import type { CompanyEvent } from '@/building/companyEvents'

export const useCompaniesStore = defineStore('companies', () => {
  const companies = ref<CompanyRecord[]>([])
  const includeArchived = ref(false)
  const loading = ref(false)
  /** 正在操作的公司 id（按鈕顯示處理中） */
  const busyId = ref<string | null>(null)
  const error = ref<string | null>(null)
  /** 已封存的公司（id → 封存時間）：晚到的舊事件不會讓它回到清單 */
  let archived: Record<string, string> = {}

  function fail(err: unknown): void {
    error.value = err instanceof Error ? err.message : String(err)
  }

  async function load(): Promise<void> {
    loading.value = true
    error.value = null
    try {
      const fetched = await api.listCompanies(includeArchived.value)
      // 抓清單途中收到的公司事件比較新就留著（不會被舊清單蓋回去）
      companies.value = mergeFetchedCompanies(fetched, companies.value, archived)
    } catch (err) {
      fail(err)
    } finally {
      loading.value = false
    }
  }

  async function create(body: CreateCompanyRequest): Promise<boolean> {
    busyId.value = '__new__'
    error.value = null
    try {
      await api.createCompany(body)
      await load()
      return true
    } catch (err) {
      fail(err)
      return false
    } finally {
      busyId.value = null
    }
  }

  async function act(id: string, action: CompanyAction): Promise<void> {
    busyId.value = id
    error.value = null
    try {
      await api.companyAction(id, action)
      await load()
    } catch (err) {
      fail(err)
    } finally {
      busyId.value = null
    }
  }

  /** #103 換環境（重建容器，可能要先建映像檔，會比較久）；成功回 true */
  async function changeEnvironment(id: string, envs: CompanyEnvId[]): Promise<boolean> {
    busyId.value = id
    error.value = null
    try {
      await api.changeEnvironment(id, envs)
      await load()
      return true
    } catch (err) {
      fail(err)
      return false
    } finally {
      busyId.value = null
    }
  }

  /** 設定／取消優先公司（大樓總覽 #67） */
  async function prioritize(id: string, priority: boolean): Promise<void> {
    busyId.value = id
    error.value = null
    try {
      await setPriority(id, priority)
      await load()
    } catch (err) {
      fail(err)
    } finally {
      busyId.value = null
    }
  }

  /** 套用 SSE 的 company.updated／company.archived（別的分頁、API 改的公司馬上反映） */
  function applyEvent(e: CompanyEvent): void {
    const next = applyCompanyEvent({ companies: companies.value, archived }, e, {
      includeArchived: includeArchived.value,
    })
    archived = next.archived
    if (next.companies !== companies.value) companies.value = next.companies
  }

  return {
    companies,
    includeArchived,
    loading,
    busyId,
    error,
    load,
    create,
    act,
    changeEnvironment,
    prioritize,
    applyEvent,
  }
})
