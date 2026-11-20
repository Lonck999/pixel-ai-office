import { z } from 'zod'
import { idSchema } from './common.ts'
import { toolProfileSchema } from './department.ts'
import { deliverableSchema, fakeResultSpecSchema } from './handoff.ts'

/**
 * agent 執行層的統一事件格式（#63）。
 *
 * agent-runner 在公司容器裡跑一件工作，每一行 stdout 是一個 JSON 事件（NDJSON）。
 * 不論背後是假 agent（fake）還是 Claude Agent SDK（claude），都轉成同一套事件，
 * 之後的像素畫面只看這套事件判斷「忙／等使用者／做完」，不用知道背後用什麼工具。
 */

/** 事件格式版本；不相容改版時加一 */
export const AGENT_EVENT_VERSION = 1 as const

/** agent 執行模式：fake = 假 agent（不連網、不呼叫 AI）；claude = Claude Agent SDK */
export const AGENT_MODES = ['fake', 'claude'] as const
export type AgentMode = (typeof AGENT_MODES)[number]

/**
 * 工具種類（畫面用來決定角色動作，參考 Pixel Agents）：
 * reading = 讀檔、搜尋、上網查；typing = 寫檔、改檔；running = 跑指令與其他
 */
export const TOOL_KINDS = ['reading', 'typing', 'running'] as const
export type ToolKind = (typeof TOOL_KINDS)[number]

/** 一次工作（session）的結果 */
export const SESSION_OUTCOMES = ['ok', 'failed', 'cancelled'] as const
export type SessionOutcome = (typeof SESSION_OUTCOMES)[number]

const base = {
  v: z.literal(AGENT_EVENT_VERSION),
  /** 這次工作的流水號，從 1 開始，每個事件加一 */
  seq: z.number().int().min(1),
  /** ISO 時間 */
  ts: z.iso.datetime(),
}

const text = (max: number) => z.string().max(max)

export const sessionStartedEventSchema = z
  .object({
    ...base,
    type: z.literal('session.started'),
    mode: z.enum(AGENT_MODES),
    /** SDK 的 session id；假 agent 自己產生 */
    sessionId: z.string().min(1).max(200),
    model: z.string().max(200).nullable(),
  })
  .strict()

export const toolStartedEventSchema = z
  .object({
    ...base,
    type: z.literal('tool.started'),
    toolUseId: z.string().min(1).max(200),
    /** 工具名稱，例如 Read、Edit、Bash */
    tool: z.string().min(1).max(200),
    kind: z.enum(TOOL_KINDS),
    /** 給人看的簡短說明（例如檔名、指令開頭），已截斷 */
    detail: text(300).nullable(),
  })
  .strict()

export const toolFinishedEventSchema = z
  .object({
    ...base,
    type: z.literal('tool.finished'),
    toolUseId: z.string().min(1).max(200),
    tool: z.string().min(1).max(200),
    ok: z.boolean(),
    durationMs: z.number().int().min(0).nullable(),
  })
  .strict()

/** agent 說的話（截斷），工作紀錄與畫面對話泡泡用 */
export const assistantTextEventSchema = z
  .object({
    ...base,
    type: z.literal('assistant.text'),
    text: text(2000),
  })
  .strict()

/** agent 需要使用者回答才能繼續；這次 session 會接著結束，回答後開新的工作 */
export const waitingUserEventSchema = z
  .object({
    ...base,
    type: z.literal('waiting.user'),
    question: text(4000).min(1),
  })
  .strict()

/** 不改變狀態的通知（例如 SDK 的 Notification hook） */
export const noticeEventSchema = z
  .object({
    ...base,
    type: z.literal('notice'),
    message: text(2000),
  })
  .strict()

export const turnFinishedEventSchema = z
  .object({
    ...base,
    type: z.literal('turn.finished'),
    /** 第幾輪（SDK 的 num_turns；假 agent 自己數） */
    turn: z.number().int().min(0),
  })
  .strict()

export const usageEventSchema = z
  .object({
    ...base,
    type: z.literal('usage'),
    inputTokens: z.number().int().min(0).nullable(),
    outputTokens: z.number().int().min(0).nullable(),
    cacheReadTokens: z.number().int().min(0).nullable(),
    cacheCreationTokens: z.number().int().min(0).nullable(),
    /** SDK 估算的費用（美元），不是帳單；沒有就是 null */
    costUsd: z.number().min(0).nullable(),
  })
  .strict()

/** SDK 回報的訂閱額度狀況（SDKRateLimitEvent）；claude 模式的這個事件會餵給額度來源 claude-events（見 docs/04） */
export const rateLimitEventSchema = z
  .object({
    ...base,
    type: z.literal('rate_limit'),
    status: z.string().max(50),
    window: z.string().max(50).nullable(),
    /** 0～1 的使用比例（SDK 有給才有） */
    utilization: z.number().min(0).nullable(),
    /** 重置時間（Unix 秒） */
    resetsAt: z.number().nullable(),
  })
  .strict()

export const errorEventSchema = z
  .object({
    ...base,
    type: z.literal('error'),
    message: text(4000),
    /** true 表示這次工作因此失敗 */
    fatal: z.boolean(),
  })
  .strict()

export const sessionFinishedEventSchema = z
  .object({
    ...base,
    type: z.literal('session.finished'),
    outcome: z.enum(SESSION_OUTCOMES),
    /** 給人看的結果摘要（截斷） */
    summary: text(4000),
    durationMs: z.number().int().min(0),
  })
  .strict()

/**
 * agent 交出的結構化交付（#64）：做了什麼／還缺什麼／要注意什麼、結論（過／退件／問題）、
 * 交付格式的段落、查詢單等請求。一次工作最多一個；流程引擎用它決定下一關。
 */
export const deliverableEventSchema = z
  .object({
    ...base,
    type: z.literal('deliverable'),
    deliverable: deliverableSchema,
  })
  .strict()

export const agentEventSchema = z.discriminatedUnion('type', [
  sessionStartedEventSchema,
  toolStartedEventSchema,
  toolFinishedEventSchema,
  assistantTextEventSchema,
  waitingUserEventSchema,
  noticeEventSchema,
  turnFinishedEventSchema,
  usageEventSchema,
  rateLimitEventSchema,
  errorEventSchema,
  deliverableEventSchema,
  sessionFinishedEventSchema,
])
export type AgentEvent = z.infer<typeof agentEventSchema>
export type AgentEventType = AgentEvent['type']
export const AGENT_EVENT_TYPES = agentEventSchema.options.map(
  (o) => o.shape.type.value,
) as AgentEventType[]

/** 事件內容（不含 v、seq、ts，由 runner 補上） */
export type AgentEventBody = AgentEvent extends infer E
  ? E extends AgentEvent
    ? Omit<E, 'v' | 'seq' | 'ts'>
    : never
  : never

const READING_TOOLS = new Set([
  'read',
  'grep',
  'glob',
  'ls',
  'webfetch',
  'websearch',
  'toolsearch',
  'listmcpresourcestool',
  'readmcpresourcetool',
])
const TYPING_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit', 'todowrite'])

/** 工具名稱 → 工具種類（Pixel Agents 的分法：讀／寫／跑）；不認得的算 running */
export function toolKindOf(tool: string): ToolKind {
  const t = tool.toLowerCase()
  if (READING_TOOLS.has(t)) return 'reading'
  if (TYPING_TOOLS.has(t)) return 'typing'
  return 'running'
}

/* ───────── NDJSON 解析（server 讀 runner 的 stdout 用） ───────── */

export type ParsedLine =
  { ok: true; event: AgentEvent } | { ok: false; reason: string; line: string }

/** 一行最多幾個字元；超過的直接當成格式錯誤（避免吃掉記憶體） */
export const MAX_EVENT_LINE_LENGTH = 200_000

/** 解析一行 NDJSON 事件；空行回 null，格式錯回 ok=false（line 已截斷到 500 字） */
export function parseAgentEventLine(raw: string): ParsedLine | null {
  const line = raw.replace(/\r$/, '')
  if (line.trim() === '') return null
  const shown = line.length > 500 ? `${line.slice(0, 500)}…` : line
  if (line.length > MAX_EVENT_LINE_LENGTH) {
    return { ok: false, reason: `一行太長（${line.length} 字）`, line: shown }
  }
  let data: unknown
  try {
    data = JSON.parse(line)
  } catch {
    return { ok: false, reason: '不是 JSON', line: shown }
  }
  const parsed = agentEventSchema.safeParse(data)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue && issue.path.length > 0 ? issue.path.join('.') : '（整行）'
    return {
      ok: false,
      reason: `事件格式不對：${where} ${issue?.message ?? ''}`.trim(),
      line: shown,
    }
  }
  return { ok: true, event: parsed.data }
}

/**
 * 把一段段收到的 stdout 切成一行行（處理一行被拆成兩段、多行黏在同一段的情況）。
 * push() 回傳這次湊齊的完整行；end() 回傳最後沒有換行結尾的那一行。
 */
export class LineSplitter {
  private buffer = ''

  push(chunk: string): string[] {
    this.buffer += chunk
    const parts = this.buffer.split('\n')
    this.buffer = parts.pop() ?? ''
    // 沒有換行的超長資料：先切出來交給解析器報錯，不無限累積
    if (this.buffer.length > MAX_EVENT_LINE_LENGTH) {
      parts.push(this.buffer)
      this.buffer = ''
    }
    return parts
  }

  end(): string[] {
    const rest = this.buffer
    this.buffer = ''
    return rest === '' ? [] : [rest]
  }
}

/* ───────── 平台送進 runner 的工作內容（stdin 第一行） ───────── */

export const FAKE_OUTCOMES = ['success', 'fail', 'needs-user-input'] as const
export type FakeOutcome = (typeof FAKE_OUTCOMES)[number]

/**
 * 假 agent 真的在工作目錄做的事（#95；沒有 Docker 的假模式端到端用，讓 worktree、合併檢查、
 * 「工程師動到主線」的檢查有真的檔案可以看）：寫檔、commit 全部改動、把工作分支合併進目前的分支。
 * 只能寫這次工作的工作目錄或它所在的公司工作區（runner 會擋其他路徑）
 */
export const fakeActionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('write'),
      /** 相對工作目錄的路徑 */
      path: z.string().trim().min(1).max(500),
      content: z.string().max(20_000).default(''),
    })
    .strict(),
  z.object({ kind: z.literal('commit'), message: z.string().trim().min(1).max(500) }).strict(),
  z
    .object({
      kind: z.literal('merge'),
      branch: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/_.-]{0,150}$/, { error: '分支名稱不對' }),
    })
    .strict(),
])
export type FakeAction = z.infer<typeof fakeActionSchema>

/** 假 agent 的劇本：做幾步、每步多久、最後怎麼結束 */
export const fakeScriptSchema = z
  .object({
    outcome: z.enum(FAKE_OUTCOMES).default('success'),
    /** 用幾次工具（1～50） */
    steps: z.number().int().min(1).max(50).default(4),
    /** 每一步大約幾毫秒（實際會 ±30% 隨機） */
    stepMs: z.number().int().min(0).max(600_000).default(1500),
    /** needs-user-input 時問的問題 */
    question: z.string().trim().min(1).max(4000).default('這個功能要給誰用？請回答一題就好。'),
    /** false 時每步時間固定（測試用） */
    jitter: z.boolean().default(true),
    /** 這次要交出什麼（流程引擎派的工作才有）；有的話結束前送一個 deliverable 事件 */
    result: fakeResultSpecSchema.optional(),
    /** 交出交付前真的在工作目錄做的事（#95） */
    actions: z.array(fakeActionSchema).max(50).optional(),
  })
  .strict()
export type FakeScript = z.infer<typeof fakeScriptSchema>

export const claudeJobOptionsSchema = z
  .object({
    model: z.string().max(200).nullable().default(null),
    maxTurns: z.number().int().min(1).max(500).default(50),
    /** 部門的工作說明（共同規則＋部門工作說明＋交付格式；加在 Claude Code 預設系統提示後面） */
    appendSystemPrompt: z.string().max(80_000).default(''),
    /** 工作說明檔名（給人看、紀錄用；內容已在 appendSystemPrompt） */
    promptFile: z.string().max(500).nullable().default(null),
    /** 部門的工具權限設定（#65）；claude 模式沒有這個就拒絕執行（寧可不跑，不放寬） */
    toolProfile: toolProfileSchema.nullable().default(null),
    /** 這次一定要交出的交付格式 id；最後的 ```json 區塊要通過檢查且格式相同 */
    expectedFormatId: idSchema.nullable().default(null),
    /** 這個部門可以直接找使用者（只有專案經理與需求部門；決定 AskUserQuestion 要不要給） */
    canContactUser: z.boolean().default(false),
  })
  .strict()
export type ClaudeJobOptions = z.infer<typeof claudeJobOptionsSchema>

/** 平台送進 runner 的工作（以 JSON 一行寫進 stdin，不放在指令參數裡） */
export const runnerJobSchema = z
  .object({
    v: z.literal(AGENT_EVENT_VERSION),
    runId: z.string().min(1).max(100),
    mode: z.enum(AGENT_MODES),
    prompt: z.string().min(1).max(100_000),
    cwd: z.string().min(1).max(500),
    fake: fakeScriptSchema.optional(),
    claude: claudeJobOptionsSchema.optional(),
    /**
     * 這次工作可以用的連接埠（平台分的，同時在跑的工作不會重疊）：base 起連續 count 個。
     * 啟動 runner 時也放在環境變數 PAO_PORT_BASE、PAO_PORT_COUNT、PORT（= base）
     */
    ports: z
      .object({
        base: z.number().int().min(1024).max(65_000),
        count: z.number().int().min(1).max(1000),
      })
      .strict()
      .optional(),
  })
  .strict()
export type RunnerJob = z.infer<typeof runnerJobSchema>

/** 平台在工作進行中寫進 stdin 的控制訊息 */
export const runnerControlSchema = z.object({ type: z.literal('cancel') }).strict()
export type RunnerControl = z.infer<typeof runnerControlSchema>
