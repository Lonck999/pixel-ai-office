import { readFile, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import {
  FORMAT_DETAIL_EXAMPLES,
  FORMAT_DETAIL_SCHEMAS,
  SCHEDULE_WORK_ITEMS_EXAMPLE,
  agentFormatId,
  agentToolProfileId,
  describeEnumFields,
  isKnownFormat,
} from '@pixel-ai-office/shared'
import type {
  AgentConfig,
  ClaudeJobOptions,
  ConfigError,
  DeliverableFormat,
  DepartmentConfig,
  DepartmentsFile,
  ToolProfile,
} from '@pixel-ai-office/shared'

/**
 * 部門工作說明（#65）：共同規則（promptPreamble）＋部門工作說明（department.prompt）
 * ＋ agent 自己的工作說明（agent.prompt，有才加）＋工具說明＋交付格式（JSON 契約）。
 *
 * 工作說明檔放在公司設定資料夾的 prompts/ 下（開新公司時從範本複製）。
 * 新增部門 = 在 departments.json 加一筆（指定 toolProfile、prompt）＋寫一個 prompts/*.md，不用改程式。
 */

/** departments.json 引用到的所有工作說明檔（去重，依出現順序），附設定裡的位置 */
export function promptRefs(file: DepartmentsFile): Array<{ path: string; where: string }> {
  const refs: Array<{ path: string; where: string }> = [
    { path: file.promptPreamble, where: 'promptPreamble' },
  ]
  file.departments.forEach((d, di) => {
    refs.push({ path: d.prompt, where: `departments[${di}].prompt` })
    d.agents.forEach((a, ai) => {
      if (a.prompt) refs.push({ path: a.prompt, where: `departments[${di}].agents[${ai}].prompt` })
    })
  })
  return refs
}

/** 工作說明檔的實際位置；跑出設定資料夾就丟錯（設定檔的格式已擋 ..，這裡再擋一次） */
export function promptFilePath(configDir: string, rel: string): string {
  const base = resolve(configDir)
  const full = resolve(base, rel)
  if (!full.startsWith(base + sep)) throw new Error(`工作說明檔「${rel}」不在公司設定資料夾裡`)
  return full
}

/** 檢查每個引用的工作說明檔都存在、不是空的；回傳中文錯誤 */
export async function checkPromptFiles(
  configDir: string,
  file: DepartmentsFile,
): Promise<ConfigError[]> {
  const errors: ConfigError[] = []
  const seen = new Set<string>()
  for (const ref of promptRefs(file)) {
    if (seen.has(`${ref.path}|${ref.where}`)) continue
    seen.add(`${ref.path}|${ref.where}`)
    let size: number
    try {
      const st = await stat(promptFilePath(configDir, ref.path))
      if (!st.isFile()) throw Object.assign(new Error('不是檔案'), { code: 'ENOTFILE' })
      size = st.size
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      errors.push({
        file: 'departments.json',
        path: ref.where,
        message:
          code === 'ENOENT'
            ? `找不到工作說明檔「${ref.path}」（要放在公司設定資料夾的 prompts/ 下）`
            : `讀不到工作說明檔「${ref.path}」（${code ?? String(err)}）`,
      })
      continue
    }
    if (size === 0) {
      errors.push({
        file: 'departments.json',
        path: ref.where,
        message: `工作說明檔「${ref.path}」是空的`,
      })
    }
  }
  return errors
}

async function readPrompt(configDir: string, rel: string): Promise<string> {
  return (await readFile(promptFilePath(configDir, rel), 'utf8')).replace(/^\uFEFF/, '').trim()
}

/** 給 agent 看的「你能用的工具」說明（跟 SDK options 同一份設定產生） */
export function describeToolProfile(p: ToolProfile): string {
  const lines = [
    `## 你能用的工具（平台設定：${p.name}）`,
    `- 工具：${p.tools.length > 0 ? p.tools.join('、') : '（沒有）'}`,
    `- 可以寫的地方：${p.writePaths.length > 0 ? p.writePaths.join('、') : '不能寫檔'}（工作目錄外一律不能寫）`,
    `- 指令（Bash）：${
      p.bash.policy === 'none'
        ? '不能用'
        : p.bash.policy === 'any'
          ? '可以用（只在公司容器裡）'
          : `只能用 ${p.bash.allow.join('、')}，不能串接或導向`
    }${p.bash.deny.length > 0 ? `；禁止：${p.bash.deny.join('、')}` : ''}`,
  ]
  return lines.join('\n')
}

const COMMON_FIELDS = `deliverable 的欄位（都要有；不用的填 null 或 []）：
- decision："pass"｜"reject"｜"question"
- formatId：這個部門的交付格式 id（見上）
- done／missing／notes：做了什麼／還缺什麼／要注意什麼（字串）
- sections：[{ "title": 段落標題, "body": 內容 }]，照上面列的段落寫
- rejectReason：decision=reject 時寫原因，否則 null
- question：decision=question 時寫一題，否則 null
- requests：[{ "kind": "query"|"discuss"|"notify"|"skill", "to": 部門 id, "agent": 選填, "ask": 要什麼、為什麼 }]
- needsUi：需求部門判斷要不要畫面（true／false），其他部門 null
- options：規劃書的方案 [{ "id", "title", "summary", "recommended" }]，其他部門 []
- workItems：規劃書的工作項目 [{ "id", "title", "doneWhen" }]，其他部門 []
- options[].id、workItems[].id：只能用小寫英文、數字與連字號，要以英文字母開頭（例如 "option-a"、"wi-1"；不能寫 "A"、"方案A"）
- impact：專案經理評估需求變更時才填 { "summary", "affectedWorkItemIds": [工作項目 id], "redo": [字串], "extraHours": 數字, "extraCost": 數字, "currency": "TWD" }，否則 null
- mismatches：文件部門發現文件與實際對不上時才填 [{ "document": 哪份文件, "says": 文件寫什麼, "reality": 實際是什麼, "evidence": 證據 }]（欄位名稱只能是這四個），否則 []
- classification：專案經理判斷文件對不上時才填（"doc-wrong"｜"impl-wrong"｜"unclear"），否則 null
- details：這個交付格式的結構化內容（見下面範例）`

/**
 * details 裡只能填固定值的欄位（整合試跑 #70：範例只示範一個值，agent 會自己編別的值被檢查擋下）。
 * 沒有這種欄位或不認得的格式回 []。
 */
export function describeDetailEnums(formatId: string): string[] {
  if (!isKnownFormat(formatId)) return []
  const fields = describeEnumFields(FORMAT_DETAIL_SCHEMAS[formatId])
  if (fields.length === 0) return []
  return [
    '',
    'details 裡這些欄位只能填下面列的值（填別的值，平台檢查會擋下、整件要重做）：',
    ...fields.map((f) => `- ${f.path}：${f.values.map((v) => `"${v}"`).join('｜')}`),
  ]
}

/** 交付格式說明（JSON 契約），附 details 範例 */
export function describeDeliverableContract(
  format: DeliverableFormat | undefined,
  formatId: string,
): string {
  const sections = format?.sections ?? ['做了什麼', '還缺什麼', '要注意什麼']
  const example = isKnownFormat(formatId) ? FORMAT_DETAIL_EXAMPLES[formatId] : null
  return [
    `## 交付格式：${format?.name ?? formatId}（formatId = "${formatId}"）`,
    '段落：',
    sections.map((s) => `- ${s}`).join('\n'),
    '',
    COMMON_FIELDS,
    '',
    example
      ? `details 範例（照這個結構填你的內容；decision=pass 時一定要有，平台會檢查）：\n\`\`\`text\n${JSON.stringify(example, null, 2)}\n\`\`\``
      : 'details：這個格式沒有固定結構，可以填 null 或一個物件。',
    ...describeDetailEnums(formatId),
    ...(formatId === 'schedule'
      ? [
          '',
          `workItems 範例（排程的每個工作項目都要有 role、dependsOn、priority、estimateMinutes、dueAfterMinutes（分鐘）、covers（這一項完成哪些驗收條件，用平台給的編號 ac-N，沒有就 []）；priority 只能是 "must"｜"important"｜"nice"；scaffold: true 只有工作內容說「公司工作區還沒有專案」時才寫、而且只能有一個）：\n\`\`\`text\n${JSON.stringify(SCHEDULE_WORK_ITEMS_EXAMPLE, null, 2)}\n\`\`\``,
        ]
      : []),
    '',
    '最後的回覆要以剛好一個 ```json 區塊結束，內容是整份 deliverable（不是只有 details）。',
  ].join('\n')
}

export interface InstructionParts {
  preamble: string
  departmentPrompt: string
  agentPrompt: string | null
}

export function composeInstructions(
  parts: InstructionParts,
  dept: DepartmentConfig,
  agent: AgentConfig,
  profile: ToolProfile,
  format: DeliverableFormat | undefined,
  extra: string[] = [],
  /** 這次工作要交的交付格式（#94）；不填 = agent 平常的格式 */
  formatId: string = agentFormatId(dept, agent),
): string {
  return [
    parts.preamble,
    `# 你的部門：${dept.name}（${dept.id}）／你：${agent.name}（${agent.id}）\n${agent.role}`,
    parts.departmentPrompt,
    parts.agentPrompt,
    describeToolProfile(profile),
    describeDeliverableContract(format, formatId),
    ...extra,
  ]
    .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    .join('\n\n')
}

/**
 * 一個 agent 在 claude 模式要帶進 runner 的設定：工作說明全文、工具權限、交付格式。
 * 找不到部門或 agent 回 null。
 */
export async function claudeJobOptionsFor(
  configDir: string,
  file: DepartmentsFile,
  departmentId: string,
  agentId: string,
  base: Partial<Pick<ClaudeJobOptions, 'model' | 'maxTurns'>> = {},
  /** 這次工作要交的交付格式（#94 整體驗收）；不填 = agent 平常的格式 */
  formatOverride?: string,
): Promise<ClaudeJobOptions | null> {
  const dept = file.departments.find((d) => d.id === departmentId)
  const agent = dept?.agents.find((a) => a.id === agentId)
  const profile = dept
    ? file.toolProfiles.find((p) => p.id === agentToolProfileId(dept, agent))
    : undefined
  if (!dept || !agent || !profile) return null
  const formatId = formatOverride ?? agentFormatId(dept, agent)
  const format = file.deliverableFormats.find((f) => f.id === formatId)
  const parts: InstructionParts = {
    preamble: await readPrompt(configDir, file.promptPreamble),
    departmentPrompt: await readPrompt(configDir, dept.prompt),
    agentPrompt: agent.prompt ? await readPrompt(configDir, agent.prompt) : null,
  }
  return {
    model: base.model ?? null,
    maxTurns: base.maxTurns ?? 50,
    appendSystemPrompt: composeInstructions(
      parts,
      dept,
      agent,
      profile,
      format,
      formatId === 'schedule' ? [describeWorkRoles(file)] : [],
      formatId,
    ),
    promptFile: [dept.prompt, agent.prompt].filter(Boolean).join(' + '),
    toolProfile: profile,
    expectedFormatId: formatId,
    canContactUser: dept.permissions.canContactUser,
  }
}

/** 這家公司排程可以用的工作項目角色（#88：workRoles → 誰負責），給排程規劃師看 */
export function describeWorkRoles(file: DepartmentsFile): string {
  const lines: string[] = []
  for (const d of file.departments) {
    for (const a of d.agents) {
      for (const r of a.workRoles ?? []) {
        lines.push(
          `- \`${r}\`：${d.name}／${a.name}（${a.id}）${a.requiresUi ? '，只有案件需要畫面才派' : ''}`,
        )
      }
    }
  }
  return [
    '## 這家公司排程可以用的角色（workItems[].role）',
    lines.length > 0 ? lines.join('\n') : '（這家公司沒有設定角色）',
    '寫別的角色，平台檢查會退回給你重做。',
  ].join('\n')
}

/** 設定資料夾的 prompts/ 子資料夾 */
export function promptsDir(configDir: string): string {
  return join(configDir, 'prompts')
}
