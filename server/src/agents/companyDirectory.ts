import type { CompanyStore } from '../companies/companyStore.ts'
import { loadCompanyConfigDir } from '../configLoader.ts'
import type { CompanyDirectory } from './agentRunManager.ts'
import type { CompanyInfo, DepartmentInfo } from './scheduler.ts'

/** 從公司狀態檔與各公司自己的 departments.json 讀資料（部門設定第一次讀後快取） */
export class StoreCompanyDirectory implements CompanyDirectory {
  private readonly store: CompanyStore
  private readonly containerName: (companyId: string) => string

  constructor(store: CompanyStore, containerName: (companyId: string) => string) {
    this.store = store
    this.containerName = containerName
  }

  async list(): Promise<CompanyInfo[]> {
    return (await this.store.list()).map((c) => ({
      id: c.id,
      name: c.name,
      status: c.status,
      priority: c.priority,
      containerName: c.container.name || this.containerName(c.id),
    }))
  }

  async departments(companyId: string): Promise<DepartmentInfo[]> {
    const config = await loadCompanyConfigDir(this.store.configDir(companyId))
    return config.departments.departments.map((d) => ({
      id: d.id,
      name: d.name,
      agents: d.agents.map((a) => ({ id: a.id, name: a.name })),
    }))
  }

  workspaceDir(companyId: string): string {
    return this.store.workspaceDir(companyId)
  }
}
