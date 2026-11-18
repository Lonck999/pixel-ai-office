/**
 * Claude Agent SDK 模式（未實測（等登入方式決定））。
 *
 * 這個檔案的程式會通過型別檢查與建置（對照真的 @anthropic-ai/claude-agent-sdk 型別），
 * 但使用者決定「先不登入」，所以從來沒有真的跑過、沒有對 Anthropic 發過任何請求。
 * 等登入方式決定後要實測：hooks 觸發時機、AskUserQuestion 攔截、取消、用量欄位。
 *
 * 規則：
 * - 每件工作都是全新對話：不傳 resume／continue，persistSession=false（不寫對話紀錄、無法接續）
 * - settingSources=[]：不讀容器裡 ~/.claude 或專案的設定檔，行為只由這裡決定
 * - 容器本身就是隔離環境，所以權限用 bypassPermissions（只在公司容器裡跑）
 * - SDK 訊息與 hooks 都轉成平台的統一事件
 */
import type {
  HookCallbackMatcher,
  HookEvent,
  HookInput,
  HookJSONOutput,
  Options,
  SDKMessage,
} from '@anthropic-ai/claude-agent-sdk'
import { toolKindOf } from '@pixel-ai-office/shared'
import type { AgentEventBody, ClaudeJobOptions, RunnerJob } from '@pixel-ai-office/shared'
import type { EventWriter } from './events.ts'
import { clip } from './events.ts'

/** agent 需要問使用者時，最後一段話用這個開頭（平台據此判斷 waiting_user） */
export const NEEDS_USER_MARKER = 'NEEDS_USER_INPUT:'

const WAITING_USER_INSTRUCTION = [
  '你是像素辦公室 AI 工作平台裡某個部門的 agent。這是一次全新的工作，沒有之前的對話紀錄。',
  `如果一定要使用者回答才能繼續，不要用 AskUserQuestion 工具；把已經能做的先做完，最後一段話寫「${NEEDS_USER_MARKER} 你的問題」（一次只問一題），然後結束。`,
].join('\n')

/** 從工具輸入挑一段給人看的說明（檔名、指令、網址） */
export function toolDetail(input: unknown): string | null {
  if (typeof input !== 'object' || input === null) return null
  const rec = input as Record<string, unknown>
  for (const key of ['file_path', 'path', 'command', 'pattern', 'url', 'query', 'description']) {
    const v = rec[key]
    if (typeof v === 'string' && v.trim() !== '') return clip(v.trim(), 300)
  }
  return null
}

/** AskUserQuestion 的題目（SDK 的工具輸入：questions[0].question） */
export function askUserQuestionText(input: unknown): string {
  const rec = (input ?? {}) as { questions?: Array<{ question?: unknown }> }
  const q = rec.questions?.[0]?.question
  return typeof q === 'string' && q.trim() !== '' ? q.trim() : 'agent 需要你回答一個問題'
}

/** 最後一段話裡的「NEEDS_USER_INPUT: 問題」 */
export function extractNeedsUserQuestion(text: string): string | null {
  const at = text.lastIndexOf(NEEDS_USER_MARKER)
  if (at === -1) return null
  const q = text.slice(at + NEEDS_USER_MARKER.length).trim()
  return q === '' ? null : clip(q, 4000)
}

export interface MapState {
  sessionStarted: boolean
  toolStartedAt: Map<string, number>
  lastResultText: string | null
  resultIsError: boolean
  resultSubtype: string | null
}

export function newMapState(): MapState {
  return {
    sessionStarted: false,
    toolStartedAt: new Map(),
    lastResultText: null,
    resultIsError: false,
    resultSubtype: null,
  }
}

/** SDK 訊息 → 平台事件（純函式，可單元測試，不需要連網） */
export function mapSdkMessage(msg: SDKMessage, state: MapState): AgentEventBody[] {
  const out: AgentEventBody[] = []
  switch (msg.type) {
    case 'system':
      if (msg.subtype === 'init' && !state.sessionStarted) {
        state.sessionStarted = true
        out.push({
          type: 'session.started',
          mode: 'claude',
          sessionId: msg.session_id,
          model: msg.model ?? null,
        })
      }
      break
    case 'assistant': {
      for (const block of msg.message.content) {
        if (block.type === 'text' && block.text.trim() !== '') {
          out.push({ type: 'assistant.text', text: clip(block.text, 2000) })
        }
      }
      break
    }
    case 'result': {
      state.resultSubtype = msg.subtype
      state.resultIsError = msg.is_error || msg.subtype !== 'success'
      if (msg.subtype === 'success') state.lastResultText = msg.result
      out.push({
        type: 'usage',
        inputTokens: msg.usage.input_tokens,
        outputTokens: msg.usage.output_tokens,
        cacheReadTokens: msg.usage.cache_read_input_tokens,
        cacheCreationTokens: msg.usage.cache_creation_input_tokens,
        costUsd: msg.total_cost_usd,
      })
      out.push({ type: 'turn.finished', turn: msg.num_turns })
      break
    }
    case 'rate_limit_event': {
      const info = msg.rate_limit_info
      out.push({
        type: 'rate_limit',
        status: info.status,
        window: info.rateLimitType ?? null,
        utilization: typeof info.utilization === 'number' ? info.utilization : null,
        resetsAt: typeof info.resetsAt === 'number' ? info.resetsAt : null,
      })
      break
    }
    default:
      break
  }
  return out
}

/** hooks → 平台事件 */
export function mapHookInput(input: HookInput, state: MapState, now: number): AgentEventBody[] {
  switch (input.hook_event_name) {
    case 'PreToolUse':
      state.toolStartedAt.set(input.tool_use_id, now)
      return [
        {
          type: 'tool.started',
          toolUseId: input.tool_use_id,
          tool: input.tool_name,
          kind: toolKindOf(input.tool_name),
          detail: toolDetail(input.tool_input),
        },
      ]
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      const t0 = state.toolStartedAt.get(input.tool_use_id)
      state.toolStartedAt.delete(input.tool_use_id)
      return [
        {
          type: 'tool.finished',
          toolUseId: input.tool_use_id,
          tool: input.tool_name,
          ok: input.hook_event_name === 'PostToolUse',
          durationMs:
            input.duration_ms !== undefined
              ? Math.round(input.duration_ms)
              : t0 !== undefined
                ? Math.max(0, now - t0)
                : null,
        },
      ]
    }
    case 'Notification':
      return [{ type: 'notice', message: clip(input.message, 2000) }]
    default:
      return []
  }
}

export interface ClaudeRunDeps {
  /** 測試可以換掉 SDK 的 query()（預設動態載入真的 SDK，假 agent 模式完全不會載入） */
  query?: (params: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>
  now?: () => number
}

export async function runClaude(
  job: RunnerJob,
  opts: ClaudeJobOptions,
  out: EventWriter,
  signal: AbortSignal,
  deps: ClaudeRunDeps = {},
): Promise<void> {
  const now = deps.now ?? Date.now
  const started = now()
  const state = newMapState()
  const abort = new AbortController()
  const onAbort = () => abort.abort()
  signal.addEventListener('abort', onAbort, { once: true })
  let question: string | null = null

  const emitAll = (events: AgentEventBody[]) => {
    for (const e of events) out.emit(e)
  }
  const hook =
    (event: HookEvent) =>
    async (input: HookInput): Promise<HookJSONOutput> => {
      if (input.hook_event_name !== event) return {}
      // 攔下 AskUserQuestion：平台沒有互動畫面，改成「等使用者」並結束這次工作
      if (input.hook_event_name === 'PreToolUse' && input.tool_name === 'AskUserQuestion') {
        question = clip(askUserQuestionText(input.tool_input), 4000)
        out.emit({ type: 'waiting.user', question })
        abort.abort()
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: '平台會把問題轉給使用者，這次工作先結束',
          },
        }
      }
      emitAll(mapHookInput(input, state, now()))
      return {}
    }
  const matcher = (event: HookEvent): HookCallbackMatcher[] => [{ hooks: [hook(event)] }]

  const options: Options = {
    cwd: job.cwd,
    abortController: abort,
    persistSession: false,
    settingSources: [],
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    maxTurns: opts.maxTurns,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: [WAITING_USER_INSTRUCTION, opts.appendSystemPrompt].filter(Boolean).join('\n\n'),
    },
    env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'pixel-ai-office-agent-runner/0.1.0' },
    stderr: (data: string) => {
      process.stderr.write(data)
    },
    hooks: {
      PreToolUse: matcher('PreToolUse'),
      PostToolUse: matcher('PostToolUse'),
      PostToolUseFailure: matcher('PostToolUseFailure'),
      Notification: matcher('Notification'),
    },
  }
  if (opts.model) options.model = opts.model

  try {
    const queryFn = deps.query ?? (await import('@anthropic-ai/claude-agent-sdk')).query
    for await (const msg of queryFn({ prompt: job.prompt, options })) {
      emitAll(mapSdkMessage(msg, state))
    }
    if (question === null && state.lastResultText !== null) {
      question = extractNeedsUserQuestion(state.lastResultText)
      if (question !== null) out.emit({ type: 'waiting.user', question })
    }
    const durationMs = Math.max(0, now() - started)
    if (signal.aborted) {
      out.emit({
        type: 'session.finished',
        outcome: 'cancelled',
        summary: '工作被取消。',
        durationMs,
      })
    } else if (state.resultIsError && question === null) {
      out.emit({
        type: 'session.finished',
        outcome: 'failed',
        summary: `Claude 回報錯誤（${state.resultSubtype ?? '未知'}）`,
        durationMs,
      })
    } else {
      out.emit({
        type: 'session.finished',
        outcome: 'ok',
        summary: clip(state.lastResultText ?? (question ? '需要使用者回答' : '完成'), 4000),
        durationMs,
      })
    }
  } catch (err) {
    const durationMs = Math.max(0, now() - started)
    if (signal.aborted || question !== null) {
      // 被取消，或因為要問使用者而主動中斷
      out.emit({
        type: 'session.finished',
        outcome: signal.aborted ? 'cancelled' : 'ok',
        summary: signal.aborted ? '工作被取消。' : '需要使用者回答才能繼續，先結束這次工作。',
        durationMs,
      })
      return
    }
    out.emit({
      type: 'error',
      message: clip(err instanceof Error ? err.message : String(err), 4000),
      fatal: true,
    })
    out.emit({ type: 'session.finished', outcome: 'failed', summary: '執行失敗。', durationMs })
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
