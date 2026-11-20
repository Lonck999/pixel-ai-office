import { z } from 'zod'
import { GATE_SETTING_KEYS, companyTemplateSchema } from './company.ts'
import type { CompanyTemplate } from './company.ts'
import { REQUIRED_HANDOFF_SECTIONS, departmentsFileSchema } from './department.ts'
import type { DepartmentConfig, DepartmentsFile } from './department.ts'
import { flowsFileSchema } from './flow.ts'
import type { FlowConfig, FlowsFile } from './flow.ts'
import { SHARED_ZONE_KINDS, layoutFileSchema } from './layout.ts'
import type { LayoutFile } from './layout.ts'

/** 一家公司的設定由四個檔案組成（同一個資料夾） */
export const CONFIG_FILES = {
  company: 'company.json',
  departments: 'departments.json',
  flows: 'flows.json',
  layout: 'layout.json',
} as const
export type ConfigFileKey = keyof typeof CONFIG_FILES

/** 選用的設定檔：有就一起複製（開新公司時），沒有也可以 */
export const OPTIONAL_CONFIG_FILES = {
  /** 假 agent 的預設案件劇本（fake 模式，#64） */
  fakeScenario: 'fake-scenario.json',
} as const

export interface CompanyConfig {
  company: CompanyTemplate
  departments: DepartmentsFile
  flows: FlowsFile
  layout: LayoutFile
}

/** 一筆設定錯誤：哪個檔案、哪個位置、什麼問題（中文） */
export interface ConfigError {
  file: string
  path: string
  message: string
}

export type ValidationResult =
  { ok: true; config: CompanyConfig; errors: [] } | { ok: false; errors: ConfigError[] }

/** 把 zod 的路徑轉成 `flows[0].edges[3].to` 這種好讀的寫法 */
export function formatPath(path: ReadonlyArray<PropertyKey>): string {
  let out = ''
  for (const key of path) {
    if (typeof key === 'number') out += `[${key}]`
    else out += out === '' ? String(key) : `.${String(key)}`
  }
  return out === '' ? '（根）' : out
}

/** 把錯誤清單排成給人看的中文訊息 */
export function formatConfigErrors(errors: ReadonlyArray<ConfigError>): string {
  return errors.map((e, i) => `${i + 1}. ${e.file} 的 ${e.path}：${e.message}`).join('\n')
}

const zhTW = z.locales.zhTW()

function parseFile<T>(
  schema: z.ZodType<T>,
  data: unknown,
  file: string,
  errors: ConfigError[],
): T | undefined {
  const result = schema.safeParse(data, { error: zhTW.localeError })
  if (result.success) return result.data
  for (const issue of result.error.issues) {
    errors.push({ file, path: formatPath(issue.path), message: issue.message })
  }
  return undefined
}

/** 找出重複的 id，回傳每個重複 id 第二次以後出現的位置 */
function findDuplicates(ids: ReadonlyArray<string>): Array<{ id: string; index: number }> {
  const seen = new Set<string>()
  const dups: Array<{ id: string; index: number }> = []
  ids.forEach((id, index) => {
    if (seen.has(id)) dups.push({ id, index })
    seen.add(id)
  })
  return dups
}

function checkDepartments(file: DepartmentsFile, errors: ConfigError[]): void {
  const f = CONFIG_FILES.departments
  for (const d of findDuplicates(file.deliverableFormats.map((x) => x.id))) {
    errors.push({
      file: f,
      path: `deliverableFormats[${d.index}].id`,
      message: `交付格式 id「${d.id}」重複`,
    })
  }
  file.deliverableFormats.forEach((fmt, i) => {
    for (const section of REQUIRED_HANDOFF_SECTIONS) {
      if (!fmt.sections.includes(section)) {
        errors.push({
          file: f,
          path: `deliverableFormats[${i}].sections`,
          message: `交付格式「${fmt.id}」少了必要段落「${section}」（交接固定要寫做了什麼、還缺什麼、要注意什麼）`,
        })
      }
    }
  })
  for (const d of findDuplicates(file.departments.map((x) => x.id))) {
    errors.push({ file: f, path: `departments[${d.index}].id`, message: `部門 id「${d.id}」重複` })
  }
  // agent id 在整家公司內不能重複（流程與座位都直接引用 agent id）
  const agentRefs = file.departments.flatMap((dep, di) =>
    dep.agents.map((a, ai) => ({ id: a.id, path: `departments[${di}].agents[${ai}].id` })),
  )
  for (const d of findDuplicates(agentRefs.map((x) => x.id))) {
    errors.push({
      file: f,
      path: agentRefs[d.index]?.path ?? '',
      message: `agent id「${d.id}」重複（整家公司內不能重複）`,
    })
  }
  for (const d of findDuplicates(file.toolProfiles.map((x) => x.id))) {
    errors.push({
      file: f,
      path: `toolProfiles[${d.index}].id`,
      message: `工具權限設定 id「${d.id}」重複`,
    })
  }
  file.toolProfiles.forEach((tp, i) => {
    if (tp.bash.policy === 'allowlist' && tp.bash.allow.length === 0) {
      errors.push({
        file: f,
        path: `toolProfiles[${i}].bash.allow`,
        message: `工具權限設定「${tp.id}」的 Bash 是白名單（allowlist），但沒有列任何指令`,
      })
    }
    if (tp.bash.policy !== 'none' && !tp.tools.includes('Bash')) {
      errors.push({
        file: f,
        path: `toolProfiles[${i}].bash.policy`,
        message: `工具權限設定「${tp.id}」允許 Bash，但 tools 裡沒有 Bash`,
      })
    }
    if (tp.bash.policy === 'none' && tp.tools.includes('Bash')) {
      errors.push({
        file: f,
        path: `toolProfiles[${i}].tools`,
        message: `工具權限設定「${tp.id}」的 tools 有 Bash，但 bash.policy 是 none（要嘛拿掉 Bash，要嘛設 any／allowlist）`,
      })
    }
    const writes = ['Write', 'Edit', 'NotebookEdit'].filter((t) => tp.tools.includes(t as never))
    if (writes.length > 0 && tp.writePaths.length === 0) {
      errors.push({
        file: f,
        path: `toolProfiles[${i}].writePaths`,
        message: `工具權限設定「${tp.id}」有寫檔工具（${writes.join('、')}），但 writePaths 是空的（寫不了任何地方）`,
      })
    }
    if (tp.permissionMode === 'bypassPermissions') {
      errors.push({
        file: f,
        path: `toolProfiles[${i}].permissionMode`,
        message: `工具權限設定「${tp.id}」不能用 bypassPermissions（會讓 allowedTools 失效）；請用 dontAsk 加 allowedTools`,
      })
    }
  })
  const profileIds = new Set(file.toolProfiles.map((x) => x.id))
  const formatIds = new Set(file.deliverableFormats.map((x) => x.id))
  file.departments.forEach((dep, i) => {
    if (!profileIds.has(dep.toolProfile)) {
      errors.push({
        file: f,
        path: `departments[${i}].toolProfile`,
        message: `部門「${dep.id}」的工具權限設定「${dep.toolProfile}」不存在於 toolProfiles（可用：${[...profileIds].join('、')}）`,
      })
    }
    if (!formatIds.has(dep.deliverableFormat)) {
      errors.push({
        file: f,
        path: `departments[${i}].deliverableFormat`,
        message: `部門「${dep.id}」的交付格式「${dep.deliverableFormat}」不存在於 deliverableFormats`,
      })
    }
    dep.agents.forEach((a, j) => {
      if (a.toolProfile !== undefined && !profileIds.has(a.toolProfile)) {
        errors.push({
          file: f,
          path: `departments[${i}].agents[${j}].toolProfile`,
          message: `agent「${a.id}」的工具權限設定「${a.toolProfile}」不存在於 toolProfiles（可用：${[...profileIds].join('、')}）`,
        })
      }
      if (a.deliverableFormat !== undefined && !formatIds.has(a.deliverableFormat)) {
        errors.push({
          file: f,
          path: `departments[${i}].agents[${j}].deliverableFormat`,
          message: `agent「${a.id}」的交付格式「${a.deliverableFormat}」不存在於 deliverableFormats`,
        })
      }
    })
  })
}

function checkFlow(
  flow: FlowConfig,
  fi: number,
  departments: Map<string, DepartmentConfig>,
  flowIds: Set<string>,
  errors: ConfigError[],
): void {
  const f = CONFIG_FILES.flows
  const base = `flows[${fi}]`
  const where = `流程「${flow.id}」`

  for (const d of findDuplicates(flow.nodes.map((n) => n.id))) {
    errors.push({
      file: f,
      path: `${base}.nodes[${d.index}].id`,
      message: `${where}的節點 id「${d.id}」重複`,
    })
  }
  for (const d of findDuplicates(flow.edges.map((e) => e.id))) {
    errors.push({
      file: f,
      path: `${base}.edges[${d.index}].id`,
      message: `${where}的邊 id「${d.id}」重複`,
    })
  }

  const starts = flow.nodes.filter((n) => n.type === 'start')
  if (starts.length !== 1) {
    errors.push({
      file: f,
      path: `${base}.nodes`,
      message: `${where}要剛好一個起點（start），目前有 ${starts.length} 個`,
    })
  }
  if (!flow.nodes.some((n) => n.type === 'end')) {
    errors.push({ file: f, path: `${base}.nodes`, message: `${where}至少要有一個終點（end）` })
  }

  const nodes = new Map(flow.nodes.map((n) => [n.id, n]))
  flow.nodes.forEach((node, ni) => {
    const p = `${base}.nodes[${ni}]`
    if (node.type === 'department') {
      const dep = departments.get(node.department)
      if (!dep) {
        errors.push({
          file: f,
          path: `${p}.department`,
          message: `${where}的節點「${node.id}」引用了不存在的部門「${node.department}」`,
        })
      } else if (node.agent !== undefined && !dep.agents.some((a) => a.id === node.agent)) {
        errors.push({
          file: f,
          path: `${p}.agent`,
          message: `${where}的節點「${node.id}」引用的 agent「${node.agent}」不在部門「${dep.id}」裡`,
        })
      }
      // #88 照工作項目角色派工：預設角色要有 agent 負責
      if (node.defaultRole !== undefined) {
        const known = [...departments.values()].some((d) =>
          d.agents.some((a) => (a.workRoles ?? []).includes(node.defaultRole!)),
        )
        if (!known) {
          errors.push({
            file: f,
            path: `${p}.defaultRole`,
            message: `${where}的節點「${node.id}」的預設角色「${node.defaultRole}」沒有 agent 負責（departments.json 的 agents[].workRoles）`,
          })
        }
      }
      if (node.defaultRole !== undefined && node.assign !== 'role') {
        errors.push({
          file: f,
          path: `${p}.defaultRole`,
          message: `${where}的節點「${node.id}」有 defaultRole 但不是照角色派工（assign 要是 role）`,
        })
      }
    }
    if (node.type === 'end' && node.next !== undefined && !flowIds.has(node.next)) {
      errors.push({
        file: f,
        path: `${p}.next`,
        message: `${where}的終點「${node.id}」要接的流程「${node.next}」不存在`,
      })
    }
    if (node.type === 'userGate') {
      if (!(GATE_SETTING_KEYS as ReadonlyArray<string>).includes(node.settingKey)) {
        errors.push({
          file: f,
          path: `${p}.settingKey`,
          message: `${where}的確認關卡「${node.id}」引用了不認得的公司設定「${node.settingKey}」（可用：${GATE_SETTING_KEYS.join('、')}）`,
        })
      }
      const outKinds = flow.edges.filter((e) => e.from === node.id).map((e) => e.kind)
      if (!outKinds.includes('approve') || !outKinds.includes('revise')) {
        errors.push({
          file: f,
          path: p,
          message: `${where}的確認關卡「${node.id}」要同時有「可以」（approve）與「要改」（revise）兩條出去的邊`,
        })
      }
    }
  })

  flow.edges.forEach((edge, ei) => {
    const p = `${base}.edges[${ei}]`
    const from = nodes.get(edge.from)
    const to = nodes.get(edge.to)
    if (!from)
      errors.push({
        file: f,
        path: `${p}.from`,
        message: `${where}的邊「${edge.id}」的起點「${edge.from}」不是這張流程圖的節點`,
      })
    if (!to)
      errors.push({
        file: f,
        path: `${p}.to`,
        message: `${where}的邊「${edge.id}」的終點「${edge.to}」不是這張流程圖的節點`,
      })
    if (!from || !to) return
    if (from.type === 'end')
      errors.push({
        file: f,
        path: `${p}.from`,
        message: `${where}的邊「${edge.id}」不能從終點出發`,
      })
    if (to.type === 'start')
      errors.push({ file: f, path: `${p}.to`, message: `${where}的邊「${edge.id}」不能連回起點` })
    if ((edge.kind === 'approve' || edge.kind === 'revise') && from.type !== 'userGate') {
      errors.push({
        file: f,
        path: `${p}.kind`,
        message: `${where}的邊「${edge.id}」是 ${edge.kind}，只能從確認關卡（userGate）出發`,
      })
    }
    if (edge.kind === 'reject' && (from.type !== 'department' || to.type !== 'department')) {
      errors.push({
        file: f,
        path: `${p}.kind`,
        message: `${where}的退件邊「${edge.id}」兩端都必須是部門`,
      })
    }
    // 只有可以直接找使用者的部門能連到「使用者回答」節點
    for (const [self, other] of [
      [from, to],
      [to, from],
    ] as const) {
      if (self.type === 'user' && other.type === 'department') {
        const dep = departments.get(other.department)
        if (dep && !dep.permissions.canContactUser) {
          errors.push({
            file: f,
            path: p,
            message: `${where}的邊「${edge.id}」讓部門「${dep.id}」直接找使用者，但它沒有 canContactUser 權限（第一版只有專案經理與需求部門可以）`,
          })
        }
      }
    }
  })

  // 工作項目拆分／匯合（#64）：每張流程圖最多各一個；拆分節點要有交下一關（handoff）到部門的邊
  for (const mode of ['split', 'join'] as const) {
    const list = flow.nodes
      .map((n, ni) => ({ n, ni }))
      .filter(({ n }) => n.type === 'department' && n.workItems === mode)
    if (list.length > 1) {
      errors.push({
        file: f,
        path: `${base}.nodes[${list[1]!.ni}].workItems`,
        message: `${where}最多只能有一個 workItems=${mode} 的節點`,
      })
    }
  }
  // 整體驗收（#94）：只能設在匯合節點，而且要有交下一關的邊、同一張圖要有拆分節點（不過時開修正工作項目）
  flow.nodes.forEach((n, ni) => {
    if (n.type !== 'department' || !n.acceptance) return
    if (n.workItems !== 'join') {
      errors.push({
        file: f,
        path: `${base}.nodes[${ni}].acceptance`,
        message: `${where}的整體驗收節點「${n.id}」要設 workItems=join（所有工作項目都合併後才驗一次）`,
      })
    }
    if (!flow.edges.some((e) => e.from === n.id && e.kind === 'handoff')) {
      errors.push({
        file: f,
        path: `${base}.nodes[${ni}].acceptance`,
        message: `${where}的整體驗收節點「${n.id}」要有一條交下一關（handoff）的邊`,
      })
    }
    if (!flow.nodes.some((x) => x.type === 'department' && x.workItems === 'split')) {
      errors.push({
        file: f,
        path: `${base}.nodes[${ni}].acceptance`,
        message: `${where}有整體驗收節點「${n.id}」，但沒有拆分節點（workItems=split）：驗收不過時沒辦法開修正工作項目`,
      })
    }
  })
  // 平台代辦（#96）：只有拆分節點可以（照排程開工作單）
  flow.nodes.forEach((n, ni) => {
    if (n.type !== 'department' || !n.byPlatform || n.workItems === 'split') return
    errors.push({
      file: f,
      path: `${base}.nodes[${ni}].byPlatform`,
      message: `${where}的節點「${n.id}」設了 byPlatform（平台代辦、不派 agent），但它不是拆分節點（workItems=split）：平台只會照排程開工作單`,
    })
  })
  flow.nodes.forEach((n, ni) => {
    if (n.type !== 'department' || n.workItems !== 'split') return
    const ok = flow.edges.some(
      (e) => e.from === n.id && e.kind === 'handoff' && nodes.get(e.to)?.type === 'department',
    )
    if (!ok) {
      errors.push({
        file: f,
        path: `${base}.nodes[${ni}].workItems`,
        message: `${where}的拆分節點「${n.id}」要有一條交下一關（handoff）到部門的邊`,
      })
    }
  })

  // 每個節點都要從起點走得到（雙向邊兩個方向都算）
  const start = starts[0]
  if (start) {
    const adj = new Map<string, string[]>()
    const link = (a: string, b: string) => adj.set(a, [...(adj.get(a) ?? []), b])
    for (const e of flow.edges) {
      link(e.from, e.to)
      if (e.bidirectional) link(e.to, e.from)
    }
    const seen = new Set<string>([start.id])
    const queue = [start.id]
    while (queue.length > 0) {
      const cur = queue.shift() as string
      for (const next of adj.get(cur) ?? []) {
        if (!seen.has(next)) {
          seen.add(next)
          queue.push(next)
        }
      }
    }
    flow.nodes.forEach((n, ni) => {
      if (!seen.has(n.id)) {
        errors.push({
          file: f,
          path: `${base}.nodes[${ni}]`,
          message: `${where}的節點「${n.id}」從起點走不到`,
        })
      }
    })
  }
}

function checkFlows(
  file: FlowsFile,
  departments: Map<string, DepartmentConfig>,
  errors: ConfigError[],
): void {
  const f = CONFIG_FILES.flows
  for (const d of findDuplicates(file.flows.map((x) => x.id))) {
    errors.push({ file: f, path: `flows[${d.index}].id`, message: `流程 id「${d.id}」重複` })
  }
  const flowIds = new Set(file.flows.map((x) => x.id))
  if (!flowIds.has(file.entryFlow)) {
    errors.push({ file: f, path: 'entryFlow', message: `開案流程「${file.entryFlow}」不存在` })
  }
  file.flows.forEach((flow, fi) => checkFlow(flow, fi, departments, flowIds, errors))
}

function checkLayout(
  file: LayoutFile,
  departments: Map<string, DepartmentConfig>,
  errors: ConfigError[],
): void {
  const f = CONFIG_FILES.layout
  for (const d of findDuplicates(file.zones.map((z) => z.id))) {
    errors.push({ file: f, path: `zones[${d.index}].id`, message: `區域 id「${d.id}」重複` })
  }
  const { width, height } = file.grid
  file.zones.forEach((zone, i) => {
    const p = `zones[${i}]`
    if (zone.x + zone.w > width || zone.y + zone.h > height) {
      errors.push({
        file: f,
        path: p,
        message: `區域「${zone.id}」超出樓層範圍（樓層 ${width}×${height} 格）`,
      })
    }
    if (zone.kind === 'department') {
      if (zone.department === undefined) {
        errors.push({
          file: f,
          path: `${p}.department`,
          message: `部門區「${zone.id}」要填 department`,
        })
      } else {
        const dep = departments.get(zone.department)
        if (!dep) {
          errors.push({
            file: f,
            path: `${p}.department`,
            message: `區域「${zone.id}」引用了不存在的部門「${zone.department}」`,
          })
        } else {
          if (zone.seats.length < dep.agents.length) {
            errors.push({
              file: f,
              path: `${p}.seats`,
              message: `部門區「${zone.id}」只有 ${zone.seats.length} 個座位，但部門「${dep.id}」有 ${dep.agents.length} 個 agent`,
            })
          }
          zone.seats.forEach((seat, si) => {
            if (seat.agent !== undefined && !dep.agents.some((a) => a.id === seat.agent)) {
              errors.push({
                file: f,
                path: `${p}.seats[${si}].agent`,
                message: `座位指定的 agent「${seat.agent}」不在部門「${dep.id}」裡`,
              })
            }
          })
        }
      }
    } else if (zone.department !== undefined) {
      errors.push({ file: f, path: `${p}.department`, message: `共用區「${zone.id}」不能指定部門` })
    }
    zone.seats.forEach((seat, si) => {
      const inside =
        seat.x >= zone.x && seat.x < zone.x + zone.w && seat.y >= zone.y && seat.y < zone.y + zone.h
      if (!inside) {
        errors.push({
          file: f,
          path: `${p}.seats[${si}]`,
          message: `區域「${zone.id}」的座位 (${seat.x},${seat.y}) 在區域外`,
        })
      }
    })
  })
  // 區域不能重疊
  for (let a = 0; a < file.zones.length; a++) {
    for (let b = a + 1; b < file.zones.length; b++) {
      const za = file.zones[a]
      const zb = file.zones[b]
      if (!za || !zb) continue
      const overlap =
        za.x < zb.x + zb.w && zb.x < za.x + za.w && za.y < zb.y + zb.h && zb.y < za.y + za.h
      if (overlap) {
        errors.push({ file: f, path: `zones[${b}]`, message: `區域「${zb.id}」和「${za.id}」重疊` })
      }
    }
  }
  // 每個部門剛好一區
  for (const dep of departments.values()) {
    const count = file.zones.filter(
      (z) => z.kind === 'department' && z.department === dep.id,
    ).length
    if (count !== 1) {
      errors.push({
        file: f,
        path: 'zones',
        message: `部門「${dep.id}」要剛好一個部門區，目前有 ${count} 個`,
      })
    }
  }
  const kindNames: Record<(typeof SHARED_ZONE_KINDS)[number], string> = {
    pantry: '茶水間',
    meeting: '會議桌',
    catBed: '貓窩',
  }
  for (const kind of SHARED_ZONE_KINDS) {
    if (!file.zones.some((z) => z.kind === kind)) {
      errors.push({
        file: f,
        path: 'zones',
        message: `缺少共用區「${kindNames[kind]}」（kind: ${kind}）`,
      })
    }
  }
}

/**
 * 驗證一家公司的整套設定（四個檔案的內容）。
 * 先逐檔檢查格式，格式都對了才檢查檔案之間的引用（部門、agent、流程、區域）。
 */
export function validateCompanyConfig(raw: Record<ConfigFileKey, unknown>): ValidationResult {
  const errors: ConfigError[] = []
  const company = parseFile(companyTemplateSchema, raw.company, CONFIG_FILES.company, errors)
  const departments = parseFile(
    departmentsFileSchema,
    raw.departments,
    CONFIG_FILES.departments,
    errors,
  )
  const flows = parseFile(flowsFileSchema, raw.flows, CONFIG_FILES.flows, errors)
  const layout = parseFile(layoutFileSchema, raw.layout, CONFIG_FILES.layout, errors)
  if (!company || !departments || !flows || !layout) return { ok: false, errors }

  checkDepartments(departments, errors)
  const depMap = new Map(departments.departments.map((d) => [d.id, d]))
  checkFlows(flows, depMap, errors)
  checkLayout(layout, depMap, errors)

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, config: { company, departments, flows, layout }, errors: [] }
}
