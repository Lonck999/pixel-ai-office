import { ref } from 'vue'
import { defineStore } from 'pinia'
import type { CompanyAction, CompanyRecord, CreateCompanyRequest } from '@pixel-ai-office/shared'
import * as api from '@/api/companies'
import { setPriority } from '@/api/building'

export const useCompaniesStore = defineStore('companies', () => {
  const companies = ref<CompanyRecord[]>([])
  const includeArchived = ref(false)
  const loading = ref(false)
  /** 正在操作的公司 id（按鈕顯示處理中） */
  const busyId = ref<string | null>(null)
  const error = ref<string | null>(null)

  function fail(err: unknown): void {
    error.value = err instanceof Error ? err.message : String(err)
  }

  async function load(): Promise<void> {
    loading.value = true
    error.value = null
    try {
      companies.value = await api.listCompanies(includeArchived.value)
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

  return { companies, includeArchived, loading, busyId, error, load, create, act, prioritize }
})
