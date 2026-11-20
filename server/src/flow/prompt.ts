import type {
  DepartmentConfig,
  DeliverableFormat,
  FlowCase,
  FlowStep,
  Handoff,
} from '@pixel-ai-office/shared'

/**
 * 每次派工作都是全新對話（agent 記憶不互通），所以提示裡要帶齊：
 * 案件的想法、這一步要做什麼、收到的交接單（含使用者的回答、退件原因）、要交出的格式。
 */

const MAX_PROMPT = 90_000
const MAX_HANDOFF = 6000

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

const KIND_NAMES: Record<Handoff['kind'], string> = {
  handoff: '交接',
  reject: '退件',
  request: '查詢單／討論／技能需求單',
  reply: '查詢回覆',
  notify: '通知',
  copy: '副本',
  question: '問題',
  answer: '使用者的回答',
  relay: '專案經理轉達',
  gate: '使用者確認',
  'work-order': '工作單',
  docs: '文件更新',
  'change-request': '使用者的需求變更',
  impact: '影響評估',
  reassign: '專案經理改派',
  mismatch: '文件與實際對不上',
  acceptance: '整體驗收',
}

function party(p: Handoff['from'], deptName: (id: string) => string): string {
  if (p.kind === 'user') return '使用者'
  if (p.kind === 'platform') return '平台'
  return p.departmentId ? deptName(p.departmentId) : '（不明）'
}

export function formatHandoff(h: Handoff, deptName: (id: string) => string): string {
  const lines = [
    `### ${KIND_NAMES[h.kind]}：${party(h.from, deptName)} → ${party(h.to, deptName)}（${h.createdAt}${h.workItemId ? `，工作項目 ${h.workItemId}` : ''}）`,
    `- 結論：${h.decision}`,
  ]
  if (h.done) lines.push(`- 做了什麼：${h.done}`)
  if (h.missing) lines.push(`- 還缺什麼：${h.missing}`)
  if (h.notes) lines.push(`- 要注意什麼：${h.notes}`)
  if (h.rejectReason) lines.push(`- 退件原因：${h.rejectReason}`)
  if (h.question) lines.push(`- 問題：${h.question}`)
  if (h.answer) lines.push(`- 回答：${h.answer}`)
  for (const r of h.requests) lines.push(`- 請求（${r.kind} → ${deptName(r.to)}）：${r.ask}`)
  for (const o of h.options) {
    lines.push(`- 方案 ${o.id}${o.recommended ? '（建議）' : ''}：${o.title}——${o.summary}`)
  }
  for (const w of h.workItems) lines.push(`- 工作項目 ${w.id}：${w.title}（做完：${w.doneWhen}）`)
  for (const s of h.sections) lines.push(`- ${s.title}：${s.body}`)
  if (h.details) lines.push(`- 結構化內容（details）：${JSON.stringify(h.details)}`)
  return clip(lines.join('\n'), MAX_HANDOFF)
}

export interface PromptInput {
  c: FlowCase
  step: FlowStep
  companyName: string
  dept: DepartmentConfig
  agent: { id: string; name: string; role: string }
  format: DeliverableFormat | undefined
  /** 這一步要讀的交接單（依時間） */
  inputs: Handoff[]
  task: string
  deptName: (id: string) => string
  canContactUser: boolean
  /** 平台另外附的段落（#69：共用技能庫清單、其他公司的研究報告），放在「規則」前面 */
  extraSections?: string[]
  /** 這一步能發的請求（#70）；不給就用舊的一句話說明 */
  allowedRequests?: ReadonlyArray<{ kind: string; departmentId: string; agentId: string | null }>
}

const REQUEST_KIND_NAMES: Record<string, string> = {
  query: '查詢單',
  discuss: '討論',
  notify: '通知',
  skill: '技能需求單',
}

/** 「能發哪些請求」的規則文字（#70）：列出 kind、to（部門 id）、agent，其他一律會被略過 */
export function requestRules(
  allowed: PromptInput['allowedRequests'],
  deptName: (id: string) => string,
): string[] {
  if (!allowed) {
    return [
      '- 需要別的部門幫忙（查詢單、討論、技能需求單、通知）就寫在 requests；只能找流程圖上有連到你的部門，技能部門任何部門都能找',
    ]
  }
  if (allowed.length === 0)
    return ['- 這一步不能發任何 requests（填 []）；平台會自動把交付交給下一關與文件部門']
  return [
    '- 需要別的部門幫忙才寫 requests（不需要就填 []；交給下一關與給文件部門的副本是平台自動做的，不用發 notify）。這一步只能發下面這些，寫別的會被略過：',
    ...allowed.map(
      (r) =>
        `  - kind="${r.kind}"（${REQUEST_KIND_NAMES[r.kind] ?? r.kind}），to="${r.departmentId}"（${deptName(r.departmentId)}）${r.agentId ? `，agent="${r.agentId}"` : ''}`,
    ),
  ]
}

export function buildPrompt(p: PromptInput): string {
  const { c, step, dept, agent, format } = p
  const item = step.workItemId ? c.workItems.find((w) => w.id === step.workItemId) : undefined
  const parts = [
    `# 案件「${c.title}」（${c.id}）`,
    `你是「${p.companyName}」的「${dept.name}」部門成員「${agent.name}」。${dept.description}`,
    `你的角色：${agent.role}`,
    '',
    `## 這次的工作`,
    p.task,
    item ? `工作項目：${item.title}（怎樣算做完：${item.doneWhen || '依規劃書'}）` : null,
    '',
    '## 使用者的想法',
    clip(c.idea, 8000),
    '',
    '## 收到的交接單（依時間；你沒有之前的對話記憶，只能靠這些）',
    p.inputs.length === 0
      ? '（沒有）'
      : p.inputs.map((h) => formatHandoff(h, p.deptName)).join('\n\n'),
    '',
    `## 你要交出的格式：${format?.name ?? dept.deliverableFormat}`,
    (format?.sections ?? ['做了什麼', '還缺什麼', '要注意什麼']).map((s) => `- ${s}`).join('\n'),
    '',
    ...(p.extraSections ?? []).flatMap((x) => [x, '']),
    '## 規則',
    p.canContactUser
      ? '- 你可以直接問使用者，但一次只問一題；等回答時先做不用等答案的部分'
      : '- 你不能直接找使用者；有問題就把 decision 設成 question，平台會請專案經理轉給使用者',
    ...requestRules(p.allowedRequests, p.deptName),
    '- 不過就 decision=reject 並寫 rejectReason（缺了什麼、哪裡不對）',
    '- 最後輸出一個 ```json 區塊，內容是 deliverable：decision、formatId、done、missing、notes、sections、rejectReason、question、requests、needsUi、options、workItems、impact（評估需求變更才填）、mismatches（文件部門發現文件與實際對不上才填）、classification（判斷文件對不上才填）、details（交付格式的結構化內容，格式見工作說明最後的「交付格式」）',
  ]
  return clip(parts.filter((x) => x !== null).join('\n'), MAX_PROMPT)
}
