import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { OPTIONAL_CONFIG_FILES, fakeScenarioFileSchema, formatPath } from '@pixel-ai-office/shared'
import type {
  CompanyEnvId,
  CompanyStatus,
  DepartmentsFile,
  FakeCaseScript,
  FlowsFile,
} from '@pixel-ai-office/shared'
import type { CompanyStore } from '../companies/companyStore.ts'
import { ConfigLoadError, loadCompanyConfigDir } from '../configLoader.ts'

/** 流程引擎需要的一家公司的資料：公司狀態與設定、部門、流程、假劇本 */
export interface FlowCompanyConfig {
  company: {
    id: string
    name: string
    status: CompanyStatus
    /** 公司設定（userGate 的 settingKey 對應這裡的布林值） */
    settings: Record<string, unknown>
    /** #103：這家公司選的選用環境（基準那一步照它決定能跑什麼）；沒給 = 只有基礎環境 */
    envs?: CompanyEnvId[]
  }
  departments: DepartmentsFile
  flows: FlowsFile
  /** 公司設定資料夾裡的 fake-scenario.json（選用） */
  fakeScenario: FakeCaseScript | null
}

export interface FlowDirectory {
  /** 找不到公司回 null；設定有錯丟 ConfigLoadError */
  load(companyId: string): Promise<FlowCompanyConfig | null>
}

/** 檢查假劇本引用的部門、agent 都存在；回傳中文錯誤清單 */
export function checkFakeScript(script: FakeCaseScript, departments: DepartmentsFile): string[] {
  const errors: string[] = []
  const deps = new Map(departments.departments.map((d) => [d.id, d]))
  script.rules.forEach((r, i) => {
    const d = deps.get(r.department)
    if (!d) errors.push(`rules[${i}].department：沒有部門「${r.department}」`)
    else if (r.agent && !d.agents.some((a) => a.id === r.agent)) {
      errors.push(`rules[${i}].agent：部門「${d.id}」沒有 agent「${r.agent}」`)
    }
    r.requests?.forEach((q, qi) => {
      const t = deps.get(q.to)
      if (!t) errors.push(`rules[${i}].requests[${qi}].to：沒有部門「${q.to}」`)
      else if (q.agent && !t.agents.some((a) => a.id === q.agent)) {
        errors.push(`rules[${i}].requests[${qi}].agent：部門「${t.id}」沒有 agent「${q.agent}」`)
      }
    })
  })
  return errors
}

/** 從公司狀態檔與這家公司自己的設定資料夾讀（部門、流程第一次讀後快取） */
export class StoreFlowDirectory implements FlowDirectory {
  private readonly store: CompanyStore
  private readonly cache = new Map<string, Omit<FlowCompanyConfig, 'company'>>()

  constructor(store: CompanyStore) {
    this.store = store
  }

  /** 公司設定換了（#89 升級／還原）：下次重讀 */
  invalidate(companyId: string): void {
    this.cache.delete(companyId)
  }

  async load(companyId: string): Promise<FlowCompanyConfig | null> {
    const rec = await this.store.get(companyId)
    if (!rec) return null
    let cfg = this.cache.get(companyId)
    if (!cfg) {
      const dir = this.store.configDir(companyId)
      const config = await loadCompanyConfigDir(dir)
      const fakeScenario = await readFakeScenario(dir, config.departments)
      cfg = { departments: config.departments, flows: config.flows, fakeScenario }
      this.cache.set(companyId, cfg)
    }
    return {
      company: {
        id: rec.id,
        name: rec.name,
        status: rec.status,
        settings: rec.settings,
        envs: rec.environment.envs,
      },
      ...cfg,
    }
  }
}

/** 讀選用的 fake-scenario.json；沒有回 null，格式錯或引用不存在的部門丟 ConfigLoadError */
export async function readFakeScenario(
  dir: string,
  departments: DepartmentsFile,
): Promise<FakeCaseScript | null> {
  const file = OPTIONAL_CONFIG_FILES.fakeScenario
  let text: string
  try {
    text = await readFile(join(dir, file), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  let data: unknown
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (err) {
    throw new ConfigLoadError(dir, [
      { file, path: '（檔案）', message: `不是正確的 JSON：${(err as Error).message}` },
    ])
  }
  const parsed = fakeScenarioFileSchema.safeParse(data)
  if (!parsed.success) {
    throw new ConfigLoadError(
      dir,
      parsed.error.issues.map((i) => ({ file, path: formatPath(i.path), message: i.message })),
    )
  }
  const script: FakeCaseScript = {
    steps: parsed.data.steps,
    stepMs: parsed.data.stepMs,
    options: parsed.data.options,
    workItems: parsed.data.workItems,
    rules: parsed.data.rules,
  }
  const errs = checkFakeScript(script, departments)
  if (errs.length > 0) {
    throw new ConfigLoadError(
      dir,
      errs.map((e) => {
        const [path, ...rest] = e.split('：')
        return { file, path: path ?? '', message: rest.join('：') }
      }),
    )
  }
  return script
}
