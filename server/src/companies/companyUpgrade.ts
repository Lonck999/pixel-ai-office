import { createHash, randomBytes } from 'node:crypto'
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ACTIVE_RUN_STATUSES,
  CONFIG_FILES,
  CONFIG_VERSION_FILE,
  OPTIONAL_CONFIG_FILES,
  agentFormatId,
  agentToolProfileId,
  configBackupMetaSchema,
  configVersionFileSchema,
  fakeScenarioFileSchema,
  validateCompanyConfig,
} from '@pixel-ai-office/shared'
import type {
  CompanyConfig,
  ConfigBackupMeta,
  ConfigError,
  ConfigFileKey,
  ConfigVersionFile,
  DepartmentsFile,
  FlowCase,
  FlowsFile,
  RunStatus,
  UpgradeAgentRef,
  UpgradeBlockers,
  UpgradeCustomisation,
  UpgradeFlowChange,
  UpgradeGateRef,
  UpgradePreviewResponse,
  UpgradeResultResponse,
  UpgradeRollbackInfo,
  UpgradeRollbackResponse,
  UpgradeSeatChange,
  UpgradeState,
} from '@pixel-ai-office/shared'
import { ConfigLoadError, loadCompanyConfigDir } from '../configLoader.ts'
import { checkFakeScript, readFakeScenario } from '../flow/flowDirectory.ts'
import { promptRefs } from '../departments/instructions.ts'
import type { CompanyStore } from './companyStore.ts'
import { ServiceError } from './serviceError.ts'

/**
 * 已開公司一鍵升級到新版部門分工（#89）。
 *
 * - 升級會換掉的檔案（「部門分工設定」）：departments.json、flows.json、layout.json、fake-scenario.json、prompts/**。
 *   company.json 是公司自己的，不動。
 * - 哪些是使用者自己改的：跟「已知的預設版本」（config/history/* 與目前的範本）都不一樣的值。
 *   agent／部門的名稱與說明一律保留；工具權限設定、交付格式、工作說明檔只在新版沒改過那一項（或用到它的 agent
 *   沒換工作）時保留；流程、格局、假劇本整份換新（保留不了，列在「沒辦法保留」，舊的在備份裡）。
 * - 升級前把整個設定資料夾複製到 config-backups/<時間>/config/（原封不動），還原就整份複製回去。
 * - 有 agent 工作在跑或排隊、有案件還在進行中，就不能升級（409）；停在新舊流程都有的關卡（例如結案確認）的案件可以；
 *   停在新版沒有的關卡（舊流程的規劃書確認）的案件會擋下來（不做「每個案件記自己的流程版本」，比較簡單也比較安全）。
 */

/** 升級會換掉的檔案（prompts/ 整個資料夾另外處理） */
export const MANAGED_FILES = [
  CONFIG_FILES.departments,
  CONFIG_FILES.flows,
  CONFIG_FILES.layout,
  OPTIONAL_CONFIG_FILES.fakeScenario,
] as const
const PROMPTS_DIR = 'prompts'
const BACKUPS_DIR = 'config-backups'
const STAGING_DIR = 'config-upgrade-staging'

/** 擋下升級的工作狀態：排隊、執行中、暫停（恢復後會再跑） */
const BLOCKING_RUN_STATUSES = new Set<RunStatus>(ACTIVE_RUN_STATUSES)
/** 案件裡還沒做完的步驟 */
const BUSY_STEP_STATUSES = new Set([
  'pending',
  'dispatched',
  'waiting_user',
  'waiting_handoff',
  'held',
])

/** 判斷能不能升級需要的資料：這家公司正在跑／排隊的工作與案件 */
export interface UpgradeActivity {
  runs(
    companyId: string,
  ): Array<{ id: string; departmentId: string; agentId: string; status: RunStatus }>
  cases(companyId: string): FlowCase[]
}

export const NO_ACTIVITY: UpgradeActivity = { runs: () => [], cases: () => [] }

/** 一份部門分工設定：檔案內容＋驗證過的設定 */
export interface ConfigSnapshot {
  /** template、company 或 config/history 底下的資料夾名稱 */
  id: string
  files: Map<string, Buffer>
  config: CompanyConfig
  version: string
}

/* ───────── 小工具 ───────── */

function text(buf: Buffer): string {
  return buf
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
}

/** 排序過鍵的 JSON（比對用） */
function stable(v: unknown): string {
  if (v === undefined) return 'undefined'
  return JSON.stringify(v, (_k, val: unknown) =>
    val && typeof val === 'object' && !Array.isArray(val)
      ? Object.fromEntries(
          Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : val,
  )
}

/** 部門分工設定的版本：檔案內容（換行與 BOM 正規化）的雜湊 */
export function configVersionOf(files: Map<string, Buffer>): string {
  const h = createHash('sha256')
  for (const path of [...files.keys()].sort()) {
    h.update(path)
    h.update('\0')
    h.update(text(files.get(path)!))
    h.update('\0')
  }
  return `cfg-${h.digest('hex').slice(0, 12)}`
}

async function listFiles(dir: string, rel = ''): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(dir, rel), { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const out: string[] = []
  for (const e of entries) {
    const p = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...(await listFiles(dir, p)))
    else if (e.isFile()) out.push(p)
  }
  return out
}

/** 讀一個設定資料夾裡升級會換掉的檔案 */
export async function readManagedFiles(dir: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>()
  for (const f of MANAGED_FILES) {
    try {
      files.set(f, await readFile(join(dir, f)))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  for (const p of await listFiles(join(dir, PROMPTS_DIR))) {
    files.set(`${PROMPTS_DIR}/${p}`, await readFile(join(dir, PROMPTS_DIR, ...p.split('/'))))
  }
  return files
}

export async function loadSnapshot(dir: string, id: string): Promise<ConfigSnapshot> {
  const config = await loadCompanyConfigDir(dir)
  const files = await readManagedFiles(dir)
  return { id, files, config, version: configVersionOf(files) }
}

function parseJson(buf: Buffer | undefined): unknown {
  return buf ? (JSON.parse(text(buf)) as unknown) : undefined
}

interface AgentEntry {
  dept: DepartmentsFile['departments'][number]
  agent: DepartmentsFile['departments'][number]['agents'][number]
}

function agentsOf(file: DepartmentsFile): Map<string, AgentEntry> {
  const m = new Map<string, AgentEntry>()
  for (const dept of file.departments)
    for (const agent of dept.agents) m.set(agent.id, { dept, agent })
  return m
}

function agentRef(e: AgentEntry): UpgradeAgentRef {
  return {
    id: e.agent.id,
    name: e.agent.name,
    departmentId: e.dept.id,
    departmentName: e.dept.name,
    toolProfile: agentToolProfileId(e.dept, e.agent),
  }
}

/** 用到這個工作說明檔的 agent（連同交付格式與工具權限），比對「用它的人有沒有換工作」 */
function promptUsers(path: string, file: DepartmentsFile): string {
  const users: string[] = []
  for (const d of file.departments) {
    for (const a of d.agents) {
      if (file.promptPreamble === path || d.prompt === path || a.prompt === path) {
        users.push(`${d.id}/${a.id}:${agentFormatId(d, a)}:${agentToolProfileId(d, a)}`)
      }
    }
  }
  return users.sort().join(',')
}

/* ───────── 合併：新版範本＋使用者自己改的 ───────── */

export interface MergeResult {
  files: Map<string, Buffer>
  customisations: UpgradeCustomisation[]
}

type RawObj = Record<string, unknown>
type RawDepartments = {
  toolProfiles: RawObj[]
  deliverableFormats: RawObj[]
  departments: Array<RawObj & { id: string; agents: Array<RawObj & { id: string }> }>
} & RawObj

const AGENT_KEPT_FIELDS = ['name', 'role'] as const
const AGENT_STRUCT_FIELDS = [
  'skill',
  'prompt',
  'toolProfile',
  'deliverableFormat',
  'workRoles',
  'verifiesRoles',
  'requiresUi',
] as const
const DEPT_KEPT_FIELDS = ['name', 'description'] as const
const DEPT_STRUCT_FIELDS = [
  'tools',
  'toolProfile',
  'prompt',
  'permissions',
  'deliverableFormat',
] as const
const FIELD_NAMES: Record<string, string> = {
  name: '名稱',
  role: '負責什麼',
  description: '說明',
  skill: '職能標籤',
  prompt: '工作說明檔',
  toolProfile: '工具權限設定',
  deliverableFormat: '交付格式',
  workRoles: '工作項目角色',
  verifiesRoles: '驗證角色',
  requiresUi: '只在有畫面時派',
  tools: '能力標籤',
  permissions: '權限',
}

/**
 * 算出升級後的檔案。preserveStructural = false 時只保留名稱與說明（保留工具權限等之後設定檢查沒過時用）
 */
export function mergeUpgrade(
  company: ConfigSnapshot,
  template: ConfigSnapshot,
  known: ConfigSnapshot[],
  options: { preserveStructural: boolean } = { preserveStructural: true },
): MergeResult {
  const customisations: UpgradeCustomisation[] = []
  const add = (c: Omit<UpgradeCustomisation, 'reason'> & { reason?: string | null }) =>
    customisations.push({ ...c, reason: c.preserved ? null : (c.reason ?? null) })
  const C = company.config.departments
  const N = template.config.departments
  const rawN = structuredClone(
    parseJson(template.files.get(CONFIG_FILES.departments)),
  ) as RawDepartments
  const rawC = parseJson(company.files.get(CONFIG_FILES.departments)) as RawDepartments
  let departmentsChanged = false

  const knownDeps = known.map((k) => k.config.departments)
  const knownAgentMaps = knownDeps.map(agentsOf)
  const cAgents = agentsOf(C)
  const nAgents = agentsOf(N)
  const isKnownValue = (vals: string[], v: string) => vals.includes(v)

  // agent：名稱、負責什麼保留；分工相關的欄位以新版為準
  for (const [id, ce] of cAgents) {
    const ne = nAgents.get(id)
    const knownEntries = knownAgentMaps.map((m) => m.get(id)).filter((x): x is AgentEntry => !!x)
    if (!ne && knownEntries.length === 0) {
      add({
        kind: 'agent',
        target: id,
        detail: `自己加的 agent「${ce.agent.name}」（${ce.dept.name}）`,
        preserved: false,
        reason: '新版的流程與座位沒有這個 agent；升級後要用的話再自己加回去（舊設定在備份裡）',
      })
      continue
    }
    for (const field of [...AGENT_KEPT_FIELDS, ...AGENT_STRUCT_FIELDS]) {
      const cv = stable(ce.agent[field])
      if (ne && cv === stable(ne.agent[field])) continue
      if (
        isKnownValue(
          knownEntries.map((e) => stable(e.agent[field])),
          cv,
        )
      )
        continue
      const label = `agent「${ce.agent.name}」（${id}）的${FIELD_NAMES[field] ?? field}`
      const kept = (AGENT_KEPT_FIELDS as readonly string[]).includes(field)
      if (!ne) {
        add({
          kind: kept ? `agent-${field}` : 'agent-field',
          target: id,
          detail: label,
          preserved: false,
          reason: '新版拿掉了這個 agent（工作改由新的 agent 分工）',
        })
        continue
      }
      if (kept) {
        const rd = rawN.departments.find((d) => d.id === ne.dept.id)
        const ra = rd?.agents.find((a) => a.id === id)
        if (ra) {
          ra[field] = ce.agent[field]
          departmentsChanged = true
        }
        add({
          kind: `agent-${field}`,
          target: id,
          detail: `${label}：保留你改的「${String(ce.agent[field])}」`,
          preserved: true,
        })
      } else {
        add({
          kind: 'agent-field',
          target: id,
          detail: label,
          preserved: false,
          reason: '這是部門分工的一部分，以新版為準',
        })
      }
    }
  }

  // 部門：名稱、說明保留；其他以新版為準
  const nDeps = new Map(N.departments.map((d) => [d.id, d]))
  for (const cd of C.departments) {
    const nd = nDeps.get(cd.id)
    const knownList = knownDeps
      .map((f) => f.departments.find((d) => d.id === cd.id))
      .filter((x): x is NonNullable<typeof x> => !!x)
    if (!nd && knownList.length === 0) {
      add({
        kind: 'department',
        target: cd.id,
        detail: `自己加的部門「${cd.name}」`,
        preserved: false,
        reason: '新版的流程與格局沒有這個部門（舊設定在備份裡）',
      })
      continue
    }
    for (const field of [...DEPT_KEPT_FIELDS, ...DEPT_STRUCT_FIELDS]) {
      const cv = stable(cd[field])
      if (nd && cv === stable(nd[field])) continue
      if (knownList.some((d) => stable(d[field]) === cv)) continue
      const label = `部門「${cd.name}」（${cd.id}）的${FIELD_NAMES[field] ?? field}`
      const kept = (DEPT_KEPT_FIELDS as readonly string[]).includes(field)
      if (nd && kept) {
        const rd = rawN.departments.find((d) => d.id === cd.id)
        if (rd) {
          rd[field] = cd[field]
          departmentsChanged = true
        }
        add({ kind: 'department-field', target: cd.id, detail: label, preserved: true })
      } else {
        add({
          kind: 'department-field',
          target: cd.id,
          detail: label,
          preserved: false,
          reason: nd ? '這是部門分工的一部分，以新版為準' : '新版拿掉了這個部門',
        })
      }
    }
  }

  // 工具權限設定、交付格式：新版沒改過這一項就保留你改的；新版改過了就用新版
  for (const kind of ['toolProfiles', 'deliverableFormats'] as const) {
    const label = kind === 'toolProfiles' ? '工具權限設定' : '交付格式'
    const cList = C[kind] as Array<{ id: string }>
    const nList = N[kind] as Array<{ id: string }>
    for (const [ci, ce] of cList.entries()) {
      const ne = nList.find((x) => x.id === ce.id)
      const cv = stable(ce)
      if (ne && stable(ne) === cv) continue
      const knownVals = knownDeps
        .map((f) => (f[kind] as Array<{ id: string }>).find((x) => x.id === ce.id))
        .filter((x): x is { id: string } => !!x)
        .map(stable)
      if (knownVals.includes(cv)) continue
      const rawElem = rawC[kind][ci]
      const kindId = kind === 'toolProfiles' ? 'tool-profile' : 'deliverable-format'
      if (!ne) {
        // 自己加的：原樣留著（沒有 agent 用也不影響）
        if (options.preserveStructural && rawElem) {
          rawN[kind].push(structuredClone(rawElem))
          departmentsChanged = true
        }
        add({
          kind: kindId,
          target: ce.id,
          detail: `自己加的${label}「${ce.id}」`,
          preserved: options.preserveStructural,
          reason: '保留後設定檢查沒過，改用新版',
        })
        continue
      }
      const templateChanged = knownDeps.slice(0, -1).some((f) => {
        const old = (f[kind] as Array<{ id: string }>).find((x) => x.id === ce.id)
        return old !== undefined && stable(old) !== stable(ne)
      })
      if (!templateChanged && options.preserveStructural && rawElem) {
        const ni = rawN[kind].findIndex((x) => x.id === ce.id)
        if (ni >= 0) rawN[kind][ni] = structuredClone(rawElem)
        departmentsChanged = true
        add({ kind: kindId, target: ce.id, detail: `${label}「${ce.id}」`, preserved: true })
      } else {
        add({
          kind: kindId,
          target: ce.id,
          detail: `${label}「${ce.id}」`,
          preserved: false,
          reason: templateChanged
            ? '新版也改了這一項（新的分工要用新版的權限／格式），以新版為準'
            : '保留後設定檢查沒過，改用新版',
        })
      }
    }
  }

  const files = new Map(template.files)
  if (departmentsChanged) {
    files.set(CONFIG_FILES.departments, Buffer.from(`${JSON.stringify(rawN, null, 2)}\n`, 'utf8'))
  }

  // 工作說明檔：用它的 agent 沒換工作才保留你改的；自己加的檔案原樣留著
  for (const [path, buf] of company.files) {
    if (!path.startsWith(`${PROMPTS_DIR}/`)) continue
    const cv = text(buf)
    const nbuf = template.files.get(path)
    if (nbuf && text(nbuf) === cv) continue
    if (known.some((k) => k.files.has(path) && text(k.files.get(path)!) === cv)) continue
    if (!nbuf) {
      files.set(path, buf)
      add({ kind: 'prompt', target: path, detail: `自己加的工作說明檔 ${path}`, preserved: true })
      continue
    }
    const sameUsers = promptUsers(path, C) === promptUsers(path, N)
    if (sameUsers && options.preserveStructural) {
      files.set(path, buf)
      add({ kind: 'prompt', target: path, detail: `工作說明檔 ${path}`, preserved: true })
    } else {
      add({
        kind: 'prompt',
        target: path,
        detail: `工作說明檔 ${path}`,
        preserved: false,
        reason: sameUsers
          ? '保留後設定檢查沒過，改用新版'
          : '用這份說明的 agent 換了工作（新版分工），改用新版的說明；你改的在備份裡',
      })
    }
  }

  // 流程、格局、假劇本：整份換新
  const wholeNames: Record<string, string> = {
    [CONFIG_FILES.flows]: '流程（flows.json）',
    [CONFIG_FILES.layout]: '辦公室格局（layout.json）',
    [OPTIONAL_CONFIG_FILES.fakeScenario]: '假 agent 劇本（fake-scenario.json）',
  }
  for (const path of [
    CONFIG_FILES.flows,
    CONFIG_FILES.layout,
    OPTIONAL_CONFIG_FILES.fakeScenario,
  ]) {
    const buf = company.files.get(path)
    if (!buf) continue
    const cv = stable(parseJson(buf))
    const nbuf = template.files.get(path)
    if (nbuf && stable(parseJson(nbuf)) === cv) continue
    if (known.some((k) => k.files.has(path) && stable(parseJson(k.files.get(path))) === cv))
      continue
    add({
      kind: 'file',
      target: path,
      detail: `你改過的${wholeNames[path] ?? path}`,
      preserved: false,
      reason: '新版的部門分工要用新的流程與座位，整份換新；你改的在備份裡，要的話升級後再改回去',
    })
  }

  return { files, customisations }
}

/* ───────── 驗證升級後的設定（在記憶體裡） ───────── */

export function validateMerged(
  companyJson: unknown,
  files: Map<string, Buffer>,
): { ok: true; config: CompanyConfig } | { ok: false; errors: ConfigError[] } {
  const raw: Record<ConfigFileKey, unknown> = {
    company: companyJson,
    departments: parseJson(files.get(CONFIG_FILES.departments)),
    flows: parseJson(files.get(CONFIG_FILES.flows)),
    layout: parseJson(files.get(CONFIG_FILES.layout)),
  }
  const v = validateCompanyConfig(raw)
  if (!v.ok) return v
  const errors: ConfigError[] = []
  for (const ref of promptRefs(v.config.departments)) {
    if (!files.has(ref.path)) {
      errors.push({
        file: CONFIG_FILES.departments,
        path: ref.where,
        message: `找不到 ${ref.path}`,
      })
    }
  }
  const fake = files.get(OPTIONAL_CONFIG_FILES.fakeScenario)
  if (fake) {
    const parsed = fakeScenarioFileSchema.safeParse(parseJson(fake))
    if (!parsed.success) {
      errors.push({
        file: OPTIONAL_CONFIG_FILES.fakeScenario,
        path: '（檔案）',
        message: '格式不對',
      })
    } else {
      for (const e of checkFakeScript(parsed.data, v.config.departments)) {
        errors.push({ file: OPTIONAL_CONFIG_FILES.fakeScenario, path: '', message: e })
      }
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, config: v.config }
}

/* ───────── 差異 ───────── */

function gatesOf(flows: FlowsFile): UpgradeGateRef[] {
  return flows.flows.flatMap((f) =>
    f.nodes
      .filter((n) => n.type === 'userGate')
      .map((n) => ({ flowId: f.id, flowName: f.name, nodeId: n.id, label: n.label })),
  )
}

export function diffConfigs(
  before: CompanyConfig,
  after: CompanyConfig,
): Pick<
  UpgradePreviewResponse,
  'agents' | 'toolProfiles' | 'deliverableFormats' | 'gates' | 'flows' | 'seats'
> & { agentsBefore: number; agentsAfter: number } {
  const a = agentsOf(before.departments)
  const b = agentsOf(after.departments)
  const added = [...b.values()].filter((e) => !a.has(e.agent.id)).map(agentRef)
  const removed = [...a.values()].filter((e) => !b.has(e.agent.id)).map(agentRef)
  const renamed = [...b.values()].flatMap((e) => {
    const old = a.get(e.agent.id)
    return old && old.agent.name !== e.agent.name
      ? [{ id: e.agent.id, from: old.agent.name, to: e.agent.name }]
      : []
  })
  const moved = [...b.values()].flatMap((e) => {
    const old = a.get(e.agent.id)
    return old && old.dept.id !== e.dept.id
      ? [{ id: e.agent.id, name: e.agent.name, from: old.dept.name, to: e.dept.name }]
      : []
  })
  const tpA = new Map(before.departments.toolProfiles.map((p) => [p.id, stable(p)]))
  const tpB = new Map(after.departments.toolProfiles.map((p) => [p.id, stable(p)]))
  const agentTools = [...b.values()].flatMap((e) => {
    const old = a.get(e.agent.id)
    if (!old) return []
    const from = agentToolProfileId(old.dept, old.agent)
    const to = agentToolProfileId(e.dept, e.agent)
    return from !== to ? [{ agentId: e.agent.id, agentName: e.agent.name, from, to }] : []
  })
  const fmtA = new Set(before.departments.deliverableFormats.map((f) => f.id))
  const fmtB = new Set(after.departments.deliverableFormats.map((f) => f.id))
  const gA = gatesOf(before.flows)
  const gB = gatesOf(after.flows)
  const key = (g: UpgradeGateRef) => `${g.flowId}/${g.nodeId}`
  const gKeysA = new Set(gA.map(key))
  const gKeysB = new Set(gB.map(key))
  const flowIds = [...new Set([...before.flows.flows, ...after.flows.flows].map((f) => f.id))]
  const flows: UpgradeFlowChange[] = flowIds.flatMap((id) => {
    const fa = before.flows.flows.find((f) => f.id === id)
    const fb = after.flows.flows.find((f) => f.id === id)
    const na = new Map((fa?.nodes ?? []).map((n) => [n.id, n]))
    const nb = new Map((fb?.nodes ?? []).map((n) => [n.id, n]))
    const addedNodes = [...nb.values()].filter((n) => !na.has(n.id)).map((n) => n.label)
    const removedNodes = [...na.values()].filter((n) => !nb.has(n.id)).map((n) => n.label)
    const changedNodes = [...nb.values()]
      .filter((n) => na.has(n.id) && stable(na.get(n.id)) !== stable(n))
      .map((n) => n.label)
    if (!addedNodes.length && !removedNodes.length && !changedNodes.length) return []
    return [{ flowId: id, flowName: (fb ?? fa)!.name, addedNodes, removedNodes, changedNodes }]
  })
  const depIds = [
    ...new Set(
      [...before.departments.departments, ...after.departments.departments].map((d) => d.id),
    ),
  ]
  const zoneOf = (cfg: CompanyConfig, id: string) =>
    cfg.layout.zones.find((z) => z.kind === 'department' && z.department === id)
  const seats: UpgradeSeatChange[] = depIds.flatMap((id) => {
    const da = before.departments.departments.find((d) => d.id === id)
    const db = after.departments.departments.find((d) => d.id === id)
    const row = {
      departmentId: id,
      departmentName: (db ?? da)!.name,
      seatsBefore: zoneOf(before, id)?.seats.length ?? 0,
      seatsAfter: zoneOf(after, id)?.seats.length ?? 0,
      agentsBefore: da?.agents.length ?? 0,
      agentsAfter: db?.agents.length ?? 0,
    }
    return row.seatsBefore !== row.seatsAfter || row.agentsBefore !== row.agentsAfter ? [row] : []
  })
  return {
    agentsBefore: a.size,
    agentsAfter: b.size,
    agents: { added, removed, renamed, moved },
    toolProfiles: {
      added: [...tpB.keys()].filter((k) => !tpA.has(k)),
      removed: [...tpA.keys()].filter((k) => !tpB.has(k)),
      changed: [...tpB.keys()].filter((k) => tpA.has(k) && tpA.get(k) !== tpB.get(k)),
      agents: agentTools,
    },
    deliverableFormats: {
      added: [...fmtB].filter((k) => !fmtA.has(k)),
      removed: [...fmtA].filter((k) => !fmtB.has(k)),
    },
    gates: {
      before: gA,
      after: gB,
      added: gB.filter((g) => !gKeysA.has(key(g))).map((g) => g.label),
      removed: gA.filter((g) => !gKeysB.has(key(g))).map((g) => g.label),
    },
    flows,
    seats,
  }
}

function promptDiff(before: Map<string, Buffer>, after: Map<string, Buffer>) {
  const isPrompt = (p: string) => p.startsWith(`${PROMPTS_DIR}/`)
  const a = [...before.keys()].filter(isPrompt)
  const b = [...after.keys()].filter(isPrompt)
  return {
    added: b.filter((p) => !before.has(p)).sort(),
    removed: a.filter((p) => !after.has(p)).sort(),
    updated: b.filter((p) => before.has(p) && text(before.get(p)!) !== text(after.get(p)!)).sort(),
  }
}

/* ───────── 能不能升級（或還原） ───────── */

const GATE_LABEL: Record<string, string> = {
  plan: '規劃書確認',
  architecture: '架構文件核准',
  close: '結案確認',
  change: '需求變更確認',
  skill: '技能確認',
}

/**
 * 判斷現在能不能把公司的流程從 currentFlows 換成 targetFlows：
 * - 這家公司有排隊、執行中、暫停中的 agent 工作 → 不行
 * - 案件已結案／取消 → 沒關係
 * - 案件停在關卡等你（規劃書確認、架構核准、結案確認），而且換了之後那一關還在（同一張流程圖、同一個節點、
 *   同樣的出口）、案件裡沒有還沒做完的工作 → 可以，換完照新設定繼續
 * - 其他（進行中、停在換了之後沒有的關卡）→ 不行，列出原因
 */
export function findBlockers(input: {
  runs: Array<{ id: string; departmentId: string; agentId: string; status: string }>
  cases: FlowCase[]
  currentFlows: FlowsFile | null
  targetFlows: FlowsFile
  action: 'upgrade' | 'rollback'
}): UpgradeBlockers {
  const verb = input.action === 'upgrade' ? '升級' : '還原'
  const after = input.action === 'upgrade' ? '新版' : '還原後的'
  const runs = input.runs
    .filter((r) => BLOCKING_RUN_STATUSES.has(r.status as RunStatus))
    .map((r) => ({
      runId: r.id,
      departmentId: r.departmentId,
      agentId: r.agentId,
      status: r.status,
    }))
  const cases: UpgradeBlockers['cases'] = []
  for (const c of input.cases) {
    if (c.status === 'closed' || c.status === 'cancelled') continue
    const block = (reason: string) =>
      cases.push({ caseId: c.id, title: c.title, status: c.status, reason })
    const busy = c.steps.filter((s) => BUSY_STEP_STATUSES.has(s.status))
    if (c.status === 'active') {
      const where = [...new Set(busy.map((s) => s.agentId ?? s.departmentId))].join('、')
      block(`案件進行中${where ? `（${where} 還在做）` : ''}，等它停在關卡或結案再${verb}`)
      continue
    }
    const gate = c.gates.find((g) => g.status === 'open')
    const label = gate ? (GATE_LABEL[gate.kind] ?? gate.kind) : '關卡'
    if (!gate || !gate.flowId || !gate.nodeId) {
      block(`案件在等你，但找不到開著的關卡；先處理完再${verb}`)
      continue
    }
    const node = (f: FlowsFile | null) =>
      f?.flows.find((x) => x.id === gate.flowId)?.nodes.find((n) => n.id === gate.nodeId)
    const exits = (f: FlowsFile | null) =>
      (f?.flows.find((x) => x.id === gate.flowId)?.edges ?? [])
        .filter((e) => e.from === gate.nodeId)
        .map((e) => `${e.kind}>${e.to}`)
        .sort()
        .join(',')
    const cur = node(input.currentFlows)
    const tgt = node(input.targetFlows)
    if (
      !tgt ||
      (cur && cur.type !== tgt.type) ||
      exits(input.currentFlows) !== exits(input.targetFlows)
    ) {
      block(
        `停在「${label}」關卡，但${after}流程沒有這一關（或這一關之後的路線不同）：請先${
          gate.kind === 'plan' ? '確認規劃書' : '處理這一關'
        }或取消案件，再${verb}`,
      )
      continue
    }
    if (busy.length > 0 || c.questions.some((q) => q.status === 'open')) {
      block(`停在「${label}」關卡，但還有工作或問題沒處理完；先處理完再${verb}`)
      continue
    }
  }
  const reasons: string[] = []
  if (runs.length > 0)
    reasons.push(
      `有 ${runs.length} 件 agent 工作在跑或排隊（等它們做完，或先暫停公司讓工作停下來）`,
    )
  for (const c of cases) reasons.push(`案件「${c.title}」：${c.reason}`)
  return { ok: reasons.length === 0, reasons, runs, cases }
}

/* ───────── 檔案操作 ───────── */

export interface UpgradePlan {
  state: UpgradeState
  company: ConfigSnapshot
  template: ConfigSnapshot
  versionFile: ConfigVersionFile | null
  baseline: string | null
  companyJson: unknown
  merged: MergeResult
  final: CompanyConfig
}

export interface CompanyConfigUpgraderOptions {
  store: CompanyStore
  templateDir: string
  /** 以前的預設版本（config/history），判斷哪些是使用者自己改的；沒有也可以 */
  historyDir?: string | null
  activity?: UpgradeActivity
  now?: () => Date
  onWarn?: (message: string) => void
}

export class CompanyConfigUpgrader {
  private readonly o: CompanyConfigUpgraderOptions
  private readonly now: () => Date
  activity: UpgradeActivity

  constructor(options: CompanyConfigUpgraderOptions) {
    this.o = options
    this.now = options.now ?? (() => new Date())
    this.activity = options.activity ?? NO_ACTIVITY
  }

  async template(): Promise<ConfigSnapshot> {
    return loadSnapshot(this.o.templateDir, 'template')
  }

  /** 已知的預設版本（舊的在前，目前的範本最後） */
  async known(template: ConfigSnapshot): Promise<ConfigSnapshot[]> {
    const out: ConfigSnapshot[] = []
    const dir = this.o.historyDir
    if (dir) {
      let names: string[] = []
      try {
        names = (await readdir(dir, { withFileTypes: true }))
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort()
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      for (const name of names) {
        try {
          out.push(await loadSnapshot(join(dir, name), name))
        } catch (err) {
          this.o.onWarn?.(`以前的預設版本 ${name} 讀不到：${(err as Error).message}`)
        }
      }
    }
    out.push(template)
    return out
  }

  private backupsDir(companyId: string): string {
    return join(this.o.store.companyDir(companyId), BACKUPS_DIR)
  }

  async readVersion(companyId: string): Promise<ConfigVersionFile | null> {
    let raw: string
    try {
      raw = await readFile(join(this.o.store.configDir(companyId), CONFIG_VERSION_FILE), 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
    const parsed = configVersionFileSchema.safeParse(JSON.parse(raw.replace(/^\uFEFF/, '')))
    return parsed.success ? parsed.data : null
  }

  /** 開公司時記下這家公司是哪一版 */
  async recordCreated(companyId: string): Promise<void> {
    const template = await this.template()
    await this.writeVersion(this.o.store.configDir(companyId), {
      schemaVersion: 1,
      configVersion: template.version,
      source: 'created',
      updatedAt: this.now().toISOString(),
      upgradedFrom: null,
    })
  }

  private async writeVersion(dir: string, v: ConfigVersionFile): Promise<void> {
    await writeFile(join(dir, CONFIG_VERSION_FILE), `${JSON.stringify(v, null, 2)}\n`, 'utf8')
  }

  private async loadCompany(companyId: string): Promise<ConfigSnapshot> {
    try {
      return await loadSnapshot(this.o.store.configDir(companyId), 'company')
    } catch (err) {
      if (err instanceof ConfigLoadError) {
        throw new ServiceError(
          409,
          'CONFIG_INVALID',
          `這家公司目前的設定有錯，沒辦法自動升級（先修正，或照 docs/13 手動換設定）：${err.message}`,
          err.errors,
        )
      }
      throw err
    }
  }

  stateOf(
    company: ConfigSnapshot,
    template: ConfigSnapshot,
    versionFile: ConfigVersionFile | null,
  ): UpgradeState {
    return versionFile?.configVersion === template.version || company.version === template.version
      ? 'current'
      : 'available'
  }

  async plan(companyId: string): Promise<UpgradePlan> {
    const company = await this.loadCompany(companyId)
    const template = await this.template()
    const known = await this.known(template)
    const versionFile = await this.readVersion(companyId)
    const state = this.stateOf(company, template, versionFile)
    const baseline = known.find((k) => k.version === company.version)?.id ?? null
    const companyJson = JSON.parse(
      (
        await readFile(join(this.o.store.configDir(companyId), CONFIG_FILES.company), 'utf8')
      ).replace(/^\uFEFF/, ''),
    ) as unknown
    if (state === 'current') {
      return {
        state,
        company,
        template,
        versionFile,
        baseline,
        companyJson,
        merged: { files: company.files, customisations: [] },
        final: company.config,
      }
    }
    let merged = mergeUpgrade(company, template, known)
    let v = validateMerged(companyJson, merged.files)
    if (!v.ok) {
      // 保留的工具權限／格式／說明讓設定不合法：只保留名稱與說明再試一次
      merged = mergeUpgrade(company, template, known, { preserveStructural: false })
      v = validateMerged(companyJson, merged.files)
    }
    if (!v.ok) {
      throw new ServiceError(
        500,
        'UPGRADE_INVALID',
        '升級後的設定檢查沒過（新版範本有問題？）',
        v.errors,
      )
    }
    return { state, company, template, versionFile, baseline, companyJson, merged, final: v.config }
  }

  async latestBackup(companyId: string): Promise<ConfigBackupMeta | null> {
    let names: string[]
    try {
      names = (await readdir(this.backupsDir(companyId), { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
    for (const name of names) {
      try {
        const raw = await readFile(join(this.backupsDir(companyId), name, 'backup.json'), 'utf8')
        const meta = configBackupMetaSchema.safeParse(JSON.parse(raw))
        if (meta.success) return meta.data
      } catch {
        // 沒有說明檔的資料夾（例如手動備份）略過
      }
    }
    return null
  }

  async rollbackInfo(companyId: string): Promise<UpgradeRollbackInfo> {
    const b = await this.latestBackup(companyId)
    return b && !b.rolledBackAt
      ? { available: true, backupId: b.id, createdAt: b.createdAt, toVersion: b.fromVersion }
      : { available: false, backupId: null, createdAt: null, toVersion: null }
  }

  private blockers(
    companyId: string,
    current: FlowsFile | null,
    target: FlowsFile,
    action: 'upgrade' | 'rollback',
  ) {
    return findBlockers({
      runs: this.activity.runs(companyId),
      cases: this.activity.cases(companyId),
      currentFlows: current,
      targetFlows: target,
      action,
    })
  }

  async preview(companyId: string, companyName: string): Promise<UpgradePreviewResponse> {
    const p = await this.plan(companyId)
    const diff = diffConfigs(p.company.config, p.final)
    const customisations = p.merged.customisations
    return {
      companyId,
      companyName,
      state: p.state,
      companyVersion: p.versionFile?.configVersion ?? null,
      templateVersion: p.template.version,
      baseline: p.baseline,
      ...diff,
      prompts: promptDiff(p.company.files, p.merged.files),
      customised: customisations.length > 0,
      customisations,
      conflicts: customisations.filter((c) => !c.preserved),
      blockers:
        p.state === 'current'
          ? { ok: true, reasons: [], runs: [], cases: [] }
          : this.blockers(companyId, p.company.config.flows, p.final.flows, 'upgrade'),
      rollback: await this.rollbackInfo(companyId),
    }
  }

  private async newBackupId(companyId: string): Promise<string> {
    const base = this.now().toISOString().replace(/[:.]/g, '-')
    const existing = new Set(
      await readdir(this.backupsDir(companyId)).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]
        throw err
      }),
    )
    let id = base
    for (let i = 2; existing.has(id); i++) id = `${base}-${i}`
    return id
  }

  /** 升級；已經是新版就什麼都不做（changed: false） */
  async upgrade(companyId: string): Promise<UpgradeResultResponse> {
    const p = await this.plan(companyId)
    const preserved = p.merged.customisations.filter((c) => c.preserved)
    const notPreserved = p.merged.customisations.filter((c) => !c.preserved)
    const agentsAfter = agentsOf(p.final.departments).size
    if (p.state === 'current') {
      return {
        companyId,
        changed: false,
        configVersion: p.versionFile?.configVersion ?? p.template.version,
        backupId: null,
        preserved: [],
        notPreserved: [],
        agentsAfter,
      }
    }
    const b = this.blockers(companyId, p.company.config.flows, p.final.flows, 'upgrade')
    if (!b.ok) {
      throw new ServiceError(409, 'UPGRADE_BLOCKED', `現在不能升級：${b.reasons.join('；')}`, b)
    }
    const configDir = this.o.store.configDir(companyId)
    const companyDir = this.o.store.companyDir(companyId)
    // 1. 備份：整個設定資料夾原封不動複製一份
    const backupId = await this.newBackupId(companyId)
    const backupDir = join(this.backupsDir(companyId), backupId)
    await mkdir(backupDir, { recursive: true })
    await cp(configDir, join(backupDir, 'config'), { recursive: true })
    const meta: ConfigBackupMeta = {
      schemaVersion: 1,
      id: backupId,
      createdAt: this.now().toISOString(),
      fromVersion: p.versionFile?.configVersion ?? null,
      toVersion: p.template.version,
      rolledBackAt: null,
    }
    await writeFile(join(backupDir, 'backup.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
    // 2. 在暫存資料夾組好新設定，真的從檔案讀一次驗證
    const staging = join(companyDir, `${STAGING_DIR}-${randomBytes(3).toString('hex')}`)
    try {
      await cp(configDir, staging, { recursive: true })
      for (const f of MANAGED_FILES) await rm(join(staging, f), { force: true })
      await rm(join(staging, PROMPTS_DIR), { recursive: true, force: true })
      for (const [path, buf] of p.merged.files) {
        const full = join(staging, ...path.split('/'))
        await mkdir(join(full, '..'), { recursive: true })
        await writeFile(full, buf)
      }
      await this.writeVersion(staging, {
        schemaVersion: 1,
        configVersion: p.template.version,
        source: 'upgraded',
        updatedAt: this.now().toISOString(),
        upgradedFrom: p.versionFile?.configVersion ?? null,
      })
      const cfg = await loadCompanyConfigDir(staging)
      await readFakeScenario(staging, cfg.departments)
    } catch (err) {
      await rm(staging, { recursive: true, force: true })
      await rm(backupDir, { recursive: true, force: true })
      if (err instanceof ConfigLoadError) {
        throw new ServiceError(500, 'UPGRADE_INVALID', err.message, err.errors)
      }
      throw err
    }
    // 3. 換上新設定；中途失敗就從備份放回去
    try {
      await rm(configDir, { recursive: true, force: true })
      await cp(staging, configDir, { recursive: true })
    } catch (err) {
      await rm(configDir, { recursive: true, force: true }).catch(() => undefined)
      await cp(join(backupDir, 'config'), configDir, { recursive: true })
      throw err
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    }
    return {
      companyId,
      changed: true,
      configVersion: p.template.version,
      backupId,
      preserved,
      notPreserved,
      agentsAfter,
    }
  }

  /** 還原最近一次升級前的備份（整份設定資料夾放回去，檔案一模一樣） */
  async rollback(companyId: string): Promise<UpgradeRollbackResponse> {
    const meta = await this.latestBackup(companyId)
    if (!meta)
      throw new ServiceError(404, 'NO_BACKUP', '這家公司沒有升級前的備份，沒有東西可以還原')
    if (meta.rolledBackAt) {
      throw new ServiceError(
        409,
        'ALREADY_ROLLED_BACK',
        `最近一次升級（備份 ${meta.id}）已經還原過了`,
      )
    }
    const backupDir = join(this.backupsDir(companyId), meta.id)
    const backupConfig = join(backupDir, 'config')
    let target: CompanyConfig
    try {
      target = await loadCompanyConfigDir(backupConfig)
    } catch (err) {
      if (err instanceof ConfigLoadError) {
        throw new ServiceError(
          409,
          'BACKUP_INVALID',
          `備份的設定讀不進來：${err.message}`,
          err.errors,
        )
      }
      throw err
    }
    const current = await loadCompanyConfigDir(this.o.store.configDir(companyId)).catch(() => null)
    const b = this.blockers(companyId, current?.flows ?? null, target.flows, 'rollback')
    if (!b.ok) {
      throw new ServiceError(409, 'ROLLBACK_BLOCKED', `現在不能還原：${b.reasons.join('；')}`, b)
    }
    const configDir = this.o.store.configDir(companyId)
    await rm(configDir, { recursive: true, force: true })
    await cp(backupConfig, configDir, { recursive: true })
    const done: ConfigBackupMeta = { ...meta, rolledBackAt: this.now().toISOString() }
    await writeFile(join(backupDir, 'backup.json'), `${JSON.stringify(done, null, 2)}\n`, 'utf8')
    const version = await this.readVersion(companyId)
    return {
      companyId,
      backupId: meta.id,
      configVersion: version?.configVersion ?? null,
      agentsAfter: agentsOf(target.departments).size,
    }
  }

  /** 大樓總覽與公司清單用：要不要升級、能不能還原（不算差異，比較快） */
  async quickState(
    companyId: string,
    template: ConfigSnapshot,
  ): Promise<{ state: UpgradeState; companyVersion: string | null; rollbackAvailable: boolean }> {
    const company = await this.loadCompany(companyId)
    const versionFile = await this.readVersion(companyId)
    return {
      state: this.stateOf(company, template, versionFile),
      companyVersion: versionFile?.configVersion ?? null,
      rollbackAvailable: (await this.rollbackInfo(companyId)).available,
    }
  }
}
