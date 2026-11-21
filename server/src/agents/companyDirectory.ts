import { agentToolProfileId } from '@pixel-ai-office/shared'
import type { AgentKey, ClaudeJobOptions } from '@pixel-ai-office/shared'
import type { CompanyStore } from '../companies/companyStore.ts'
import { loadCompanyConfigDir } from '../configLoader.ts'
import { claudeJobOptionsFor } from '../departments/instructions.ts'
import type { CompanyDirectory } from './agentRunManager.ts'
import type { CompanyInfo, DepartmentInfo } from './scheduler.ts'

/** 平台層的 claude 模式設定（PAO_CLAUDE_MAX_TURNS、PAO_CLAUDE_MODEL），每個部門都套用 */
export type ClaudeBaseOptions = Partial<Pick<ClaudeJobOptions, 'model' | 'maxTurns'>>

/** 從公司狀態檔與各公司自己的 departments.json 讀資料（部門設定第一次讀後快取） */
export class StoreCompanyDirectory implements CompanyDirectory {
  private readonly store: CompanyStore
  private readonly containerName: (companyId: string) => string
  private readonly claudeBase: ClaudeBaseOptions

  constructor(
    store: CompanyStore,
    containerName: (companyId: string) => string,
    claudeBase: ClaudeBaseOptions = {},
  ) {
    this.store = store
    this.containerName = containerName
    this.claudeBase = claudeBase
  }

  async list(): Promise<CompanyInfo[]> {
    return (await this.store.list()).map((c) => ({
      id: c.id,
      name: c.name,
      status: c.status,
      priority: c.priority,
      containerName: c.container.name || this.containerName(c.id),
      environment: { envs: c.environment.envs, probe: c.environment.probe },
    }))
  }

  async departments(companyId: string): Promise<DepartmentInfo[]> {
    const config = await loadCompanyConfigDir(this.store.configDir(companyId))
    const profiles = new Map(config.departments.toolProfiles.map((p) => [p.id, p]))
    return config.departments.departments.map((d) => ({
      id: d.id,
      name: d.name,
      agents: d.agents.map((a) => ({
        id: a.id,
        name: a.name,
        promptFile: [d.prompt, a.prompt].filter(Boolean).join(' + '),
        toolProfile: agentToolProfileId(d, a),
        sdkTools: profiles.get(agentToolProfileId(d, a))?.tools ?? [],
      })),
      toolProfile: d.toolProfile,
      sdkTools: profiles.get(d.toolProfile)?.tools ?? [],
    }))
  }

  /** claude 模式的部門設定（每次重讀工作說明檔，改了說明不用重開平台） */
  async claudeOptions(key: AgentKey, formatId?: string): Promise<ClaudeJobOptions | null> {
    const dir = this.store.configDir(key.companyId)
    const config = await loadCompanyConfigDir(dir)
    return claudeJobOptionsFor(
      dir,
      config.departments,
      key.departmentId,
      key.agentId,
      this.claudeBase,
      formatId,
    )
  }

  workspaceDir(companyId: string): string {
    return this.store.workspaceDir(companyId)
  }
}
