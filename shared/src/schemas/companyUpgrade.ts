import { z } from 'zod'

/**
 * 已開公司一鍵升級到新版部門分工（#89）。
 *
 * 公司的設定資料夾（<資料目錄>/companies/<id>/config/）裡多一個 config-version.json，
 * 記錄這家公司的部門設定是哪一版（範本設定的內容雜湊）。跟平台目前的範本不同就顯示「有新版部門分工可升級」。
 */
export const CONFIG_VERSION_FILE = 'config-version.json'

export const configVersionFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    /** 部門設定的版本（範本 departments／flows／layout／fake-scenario／prompts 內容的雜湊） */
    configVersion: z.string().min(1).max(100),
    /** 這一版是怎麼來的：created = 開公司時複製；upgraded = 一鍵升級 */
    source: z.enum(['created', 'upgraded']),
    updatedAt: z.iso.datetime(),
    /** 升級前是哪一版（null = 沒有版本紀錄的舊公司） */
    upgradedFrom: z.string().max(100).nullable().default(null),
  })
  .strict()
export type ConfigVersionFile = z.infer<typeof configVersionFileSchema>

/** 升級前的備份資料夾裡的說明檔（config-backups/<id>/backup.json） */
export const configBackupMetaSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().min(1).max(100),
    createdAt: z.iso.datetime(),
    /** 備份前的版本（null = 沒有版本紀錄） */
    fromVersion: z.string().max(100).nullable(),
    /** 升級成哪一版 */
    toVersion: z.string().max(100),
    /** 還原過就記時間（同一份備份只能還原一次） */
    rolledBackAt: z.iso.datetime().nullable().default(null),
  })
  .strict()
export type ConfigBackupMeta = z.infer<typeof configBackupMetaSchema>

/** current = 已經是新版；available = 有新版可升級 */
export type UpgradeState = 'current' | 'available'

export interface UpgradeAgentRef {
  id: string
  name: string
  departmentId: string
  departmentName: string
  /** 用哪個工具權限設定 */
  toolProfile: string
}

export interface UpgradeRename {
  id: string
  from: string
  to: string
}

export interface UpgradeToolProfileChange {
  agentId: string
  agentName: string
  from: string
  to: string
}

export interface UpgradeGateRef {
  flowId: string
  flowName: string
  nodeId: string
  label: string
}

export interface UpgradeFlowChange {
  flowId: string
  flowName: string
  addedNodes: string[]
  removedNodes: string[]
  /** 同一個 id、內容不同（例如改成照角色派工） */
  changedNodes: string[]
}

export interface UpgradeSeatChange {
  departmentId: string
  departmentName: string
  seatsBefore: number
  seatsAfter: number
  agentsBefore: number
  agentsAfter: number
}

/** 使用者自己改過的地方：保留了沒有、為什麼 */
export interface UpgradeCustomisation {
  /** 哪一類：agent-name、agent-role、agent-field、agent、department-field、department、tool-profile、deliverable-format、prompt、file */
  kind: string
  /** 改的是哪一個（agent id、檔名…） */
  target: string
  /** 給人看的說明 */
  detail: string
  preserved: boolean
  /** 沒保留的原因（保留的是 null） */
  reason: string | null
}

export interface UpgradeBlockingRun {
  runId: string
  departmentId: string
  agentId: string
  status: string
}

export interface UpgradeBlockingCase {
  caseId: string
  title: string
  status: string
  reason: string
}

export interface UpgradeBlockers {
  /** 可以升級（或還原） */
  ok: boolean
  /** 給人看的原因（擋下時才有） */
  reasons: string[]
  runs: UpgradeBlockingRun[]
  cases: UpgradeBlockingCase[]
}

export interface UpgradeRollbackInfo {
  available: boolean
  backupId: string | null
  createdAt: string | null
  /** 還原會回到哪一版（null = 沒有版本紀錄的舊設定） */
  toVersion: string | null
}

/** GET /api/companies/:id/upgrade/preview */
export interface UpgradePreviewResponse {
  companyId: string
  companyName: string
  state: UpgradeState
  /** 公司目前記錄的版本（null = 沒有紀錄，例如 #89 之前開的公司） */
  companyVersion: string | null
  templateVersion: string
  /** 公司目前的設定跟哪一個已知版本一樣（例如 v1-11-agents）；改過或對不上是 null */
  baseline: string | null
  agentsBefore: number
  agentsAfter: number
  agents: {
    added: UpgradeAgentRef[]
    removed: UpgradeAgentRef[]
    renamed: UpgradeRename[]
    /** 換了部門的 agent */
    moved: Array<{ id: string; name: string; from: string; to: string }>
  }
  toolProfiles: {
    added: string[]
    removed: string[]
    changed: string[]
    /** 同一個 agent 換了工具權限設定 */
    agents: UpgradeToolProfileChange[]
  }
  deliverableFormats: { added: string[]; removed: string[] }
  gates: { before: UpgradeGateRef[]; after: UpgradeGateRef[]; added: string[]; removed: string[] }
  flows: UpgradeFlowChange[]
  seats: UpgradeSeatChange[]
  prompts: { added: string[]; removed: string[]; updated: string[] }
  /** 有沒有使用者自己改過的地方 */
  customised: boolean
  customisations: UpgradeCustomisation[]
  /** 改過但沒辦法保留的（= customisations 裡 preserved 是 false 的） */
  conflicts: UpgradeCustomisation[]
  blockers: UpgradeBlockers
  rollback: UpgradeRollbackInfo
}

/** POST /api/companies/:id/upgrade */
export interface UpgradeResultResponse {
  companyId: string
  /** false = 已經是新版，什麼都沒做 */
  changed: boolean
  configVersion: string
  backupId: string | null
  preserved: UpgradeCustomisation[]
  notPreserved: UpgradeCustomisation[]
  agentsAfter: number
}

/** POST /api/companies/:id/upgrade/rollback */
export interface UpgradeRollbackResponse {
  companyId: string
  backupId: string
  /** 還原後的版本（null = 沒有版本紀錄的舊設定） */
  configVersion: string | null
  agentsAfter: number
}

/** GET /api/companies/upgrade-status：每家公司（不含封存）要不要升級、能不能還原 */
export interface UpgradeStatusResponse {
  templateVersion: string
  companies: Array<{
    companyId: string
    state: UpgradeState | 'error'
    companyVersion: string | null
    rollbackAvailable: boolean
    /** 讀設定出錯時的說明 */
    error: string | null
  }>
}
