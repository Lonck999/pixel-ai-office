/**
 * Claude Agent SDK 模式。
 *
 * 2026-11-19 第一次真的實測（oauth-token-env，結果見 docs/04_agent執行層說明.md「實測結果」）：
 * 登入、hooks（PreToolUse／PostToolUse）、交付解析、取消、usage 與 rate_limit 事件都確認過；
 * AskUserQuestion 攔截還沒實際觸發過（agent 照系統提示改寫 NEEDS_USER_INPUT）。
 *
 * 規則：
 * - 每件工作都是全新對話：不傳 resume／continue，persistSession=false（不寫對話紀錄、無法接續）
 * - settingSources=[]：不讀容器裡 ~/.claude 或專案的設定檔，行為只由這裡決定
 * - 工具權限照部門的 toolProfile（#65）：tools（看得到哪些工具）＋ allowedTools（自動核准）＋
 *   disallowedTools（一律拒絕）＋ permissionMode（預設 dontAsk：沒核准的直接拒絕）；
 *   路徑與 Bash 指令的限制由 PreToolUse hook（policy.ts）擋。沒有 toolProfile 就不跑
 * - 最後一段回覆裡的 ```json 交付用 zod 檢查（deliverable.ts），通過才送 deliverable 事件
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
import { parseDeliverableText } from './deliverable.ts'
import type { EventWriter } from './events.ts'
import { clip } from './events.ts'
import { checkToolUse } from './policy.ts'

/** agent 需要問使用者時，最後一段話用這個開頭（平台據此判斷 waiting_user） */
export const NEEDS_USER_MARKER = 'NEEDS_USER_INPUT:'

export const WAITING_USER_INSTRUCTION = [
  '你是像素辦公室 AI 工作平台裡某個部門的 agent。這是一次全新的工作，沒有之前的對話紀錄。',
  `如果一定要使用者回答才能繼續，不要用 AskUserQuestion 工具；把已經能做的先做完，最後一段話寫「${NEEDS_USER_MARKER} 你的問題」（一次只問一題），然後結束。`,
].join('\n')

/** 每個部門都拿不到的工具：子 agent（會繼承權限、另開對話，平台看不到）、計畫模式切換 */
export const ALWAYS_DISALLOWED_TOOLS = ['Agent', 'ExitPlanMode'] as const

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

/**
 * 最後一段話裡的「NEEDS_USER_INPUT: 問題」。
 * 問題只取到空白行或 ``` 區塊之前（實測：agent 常在標記後面接著交付 JSON，不能把 JSON 當成問題）
 */
export function extractNeedsUserQuestion(text: string): string | null {
  const at = text.lastIndexOf(NEEDS_USER_MARKER)
  if (at === -1) return null
  const rest = text.slice(at + NEEDS_USER_MARKER.length)
  const end = rest.search(/\n[ \t]*\n|```/)
  const q = (end === -1 ? rest : rest.slice(0, end)).trim()
  return q === '' ? null : clip(q, 4000)
}

/** 交付通過時，工作的摘要用交付的 done（不把整段回覆與 JSON 塞進摘要） */
export function deliverableSummary(done: string, fallback: string): string {
  const d = done.trim()
  return d === '' ? fallback : d
}

const HAS_JSON_BLOCK = /```[ \t]*json/i

export interface MapState {
  sessionStarted: boolean
  toolStartedAt: Map<string, number>
  lastResultText: string | null
  lastAssistantText: string | null
  /** 這次對話裡最近一段帶 ```json 區塊的回覆（最後一段回覆沒有交付時用） */
  lastJsonText: string | null
  resultIsError: boolean
  resultSubtype: string | null
}

export function newMapState(): MapState {
  return {
    sessionStarted: false,
    toolStartedAt: new Map(),
    lastResultText: null,
    lastAssistantText: null,
    lastJsonText: null,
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
      const texts: string[] = []
      for (const block of msg.message.content) {
        if (block.type === 'text' && block.text.trim() !== '') {
          texts.push(block.text)
          out.push({ type: 'assistant.text', text: clip(block.text, 2000) })
        }
      }
      // 最後一則有文字的回覆（result 沒帶文字時用來找交付）
      if (texts.length > 0) {
        state.lastAssistantText = texts.join('\n')
        if (HAS_JSON_BLOCK.test(state.lastAssistantText)) {
          state.lastJsonText = state.lastAssistantText
        }
      }
      break
    }
    case 'result': {
      state.resultSubtype = msg.subtype
      state.resultIsError = msg.is_error || msg.subtype !== 'success'
      // 防呆：result 沒帶文字（或型別不對）就當成沒有，之後改用最後一則 assistant 文字
      if (msg.subtype === 'success') {
        state.lastResultText = typeof msg.result === 'string' ? msg.result : null
        if (state.lastResultText !== null && HAS_JSON_BLOCK.test(state.lastResultText)) {
          state.lastJsonText = state.lastResultText
        }
      }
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
  /** 收到 result 之後最多再等多久就收工（測試用；預設 RESULT_GRACE_MS） */
  resultGraceMs?: number
}

/**
 * 收到 SDK 的 result（這一輪已經結束、交付在裡面）之後，最多再等這麼久，對話還沒結束就由 runner 收工。
 * 實跑（看板 #102）：agent 留了一個永遠不會結束的背景指令（`until … do sleep 3; done`），
 * Claude Code 在 result 之後一直等背景工作、不結束，那件工作卡了 21 分鐘，平台沒有任何逾時。
 * 交付已經在 result 裡（後面多回的話平台本來就只沿用前面那一份），所以不用等背景工作；
 * 留下的程序由平台的「工作結束後清理」（PAO_RUN_ID）結束。
 */
export const RESULT_GRACE_MS = 15_000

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
      if (input.hook_event_name === 'PreToolUse' && opts.toolProfile) {
        const decision = checkToolUse(opts.toolProfile, job.cwd, input.tool_name, input.tool_input)
        if (!decision.allow) {
          out.emit({
            type: 'notice',
            message: clip(`擋下 ${input.tool_name}：${decision.reason}`, 2000),
          })
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: decision.reason,
            },
          }
        }
      }
      emitAll(mapHookInput(input, state, now()))
      return {}
    }
  const matcher = (event: HookEvent): HookCallbackMatcher[] => [{ hooks: [hook(event)] }]

  const options = buildSdkOptions(job, opts, {
    abortController: abort,
    hooks: {
      PreToolUse: matcher('PreToolUse'),
      PostToolUse: matcher('PostToolUse'),
      PostToolUseFailure: matcher('PostToolUseFailure'),
      Notification: matcher('Notification'),
    },
    env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'pixel-ai-office-agent-runner/0.1.0' },
    stderr: (data: string) => {
      process.stderr.write(data)
    },
  })

  if (!opts.toolProfile) {
    out.emit({
      type: 'error',
      message: '沒有這個部門的工具權限設定（toolProfile），不執行（寧可不跑，不放寬權限）',
      fatal: true,
    })
    out.emit({
      type: 'session.finished',
      outcome: 'failed',
      summary: '沒有工具權限設定。',
      durationMs: 0,
    })
    signal.removeEventListener('abort', onAbort)
    return
  }

  try {
    const queryFn = deps.query ?? (await import('@anthropic-ai/claude-agent-sdk')).query
    let endedAfterResult = false
    let graceTimer: ReturnType<typeof setTimeout> | null = null
    const GRACE = Symbol('grace')
    let graceFired: Promise<typeof GRACE> | null = null
    const iter = queryFn({ prompt: job.prompt, options })[Symbol.asyncIterator]()
    try {
      for (;;) {
        const next = iter.next()
        // 不能只靠 abort：SDK 的 iterator 不保證被中斷就結束，所以跟計時器比快
        const r = graceFired ? await Promise.race([next, graceFired]) : await next
        if (r === GRACE) {
          endedAfterResult = true
          next.catch(() => undefined)
          abort.abort()
          void Promise.resolve(iter.return?.()).catch(() => undefined)
          break
        }
        if (r.done) break
        const msg = r.value
        emitAll(mapSdkMessage(msg, state))
        if (msg.type === 'result' && graceFired === null) {
          graceFired = new Promise((resolve) => {
            graceTimer = setTimeout(() => resolve(GRACE), deps.resultGraceMs ?? RESULT_GRACE_MS)
          })
        }
      }
    } catch (err) {
      // runner 自己在 result 之後收工（中斷 SDK）造成的錯誤不算失敗；其他照舊往外丟
      if (!endedAfterResult || signal.aborted || question !== null) throw err
    } finally {
      if (graceTimer !== null) clearTimeout(graceTimer)
    }
    if (endedAfterResult) {
      out.emit({
        type: 'notice',
        message: `交出結果後 ${Math.round((deps.resultGraceMs ?? RESULT_GRACE_MS) / 1000)} 秒對話還沒結束（多半是還在跑的背景指令），平台直接收工；留下的程序由平台結束`,
      })
    }
    if (question === null && state.lastResultText !== null) {
      question = extractNeedsUserQuestion(state.lastResultText)
      if (question !== null) out.emit({ type: 'waiting.user', question })
    }
    // 交付：最後一段回覆（result 的文字；沒有就用最後一則 assistant 文字）裡的 ```json
    let deliverableProblem: string | null = null
    let deliverableDone: string | null = null
    if (!signal.aborted && !state.resultIsError) {
      const texts = [state.lastResultText, state.lastAssistantText].filter(
        (t): t is string => typeof t === 'string' && t.trim() !== '',
      )
      let finalText = texts.find((t) => HAS_JSON_BLOCK.test(t)) ?? null
      if (finalText === null && state.lastJsonText !== null) {
        // 交付已經交出來了，之後又多回一段沒有 JSON 的話（實跑：背景指令 11 分鐘後才結束，agent 被叫起來
        // 補一句「結論不變」）：用前面那一份，不要當成沒交
        finalText = state.lastJsonText
        out.emit({
          type: 'notice',
          message:
            '最後一段回覆沒有 ```json 區塊；用這次對話裡前面交出的那一份交付（交出之後又多回了一段話）',
        })
      }
      finalText ??= texts[0] ?? ''
      const parsed = parseDeliverableText(finalText, opts.expectedFormatId)
      if (parsed.ok) {
        if (parsed.warning) out.emit({ type: 'notice', message: parsed.warning })
        out.emit({ type: 'deliverable', deliverable: parsed.deliverable })
        deliverableDone = parsed.deliverable.done
        if (
          question === null &&
          parsed.deliverable.decision === 'question' &&
          parsed.deliverable.question
        ) {
          question = parsed.deliverable.question
          out.emit({ type: 'waiting.user', question })
        }
      } else if (question === null) {
        // 不是致命錯誤：工作照樣「結束」，但沒有 deliverable 事件，
        // 流程引擎走既有的「沒有交出規定格式的交付內容」處理（重派／退件計數）
        deliverableProblem = parsed.reason
        out.emit({
          type: 'error',
          message: clip(`沒有有效的交付：${parsed.reason}`, 4000),
          fatal: false,
        })
      }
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
        summary: clip(
          deliverableProblem
            ? `沒有有效的交付：${deliverableProblem}`
            : question
              ? `需要使用者回答：${question}`
              : deliverableDone !== null
                ? deliverableSummary(deliverableDone, '完成')
                : (state.lastResultText ?? '完成'),
          4000,
        ),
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

/** buildSdkOptions 需要的「執行時才有」的東西（dry-run 時不給） */
export interface SdkRuntimeParts {
  abortController?: AbortController
  hooks?: Options['hooks']
  env?: Options['env']
  stderr?: Options['stderr']
}

/**
 * 照工作與部門設定組出 SDK 的 query() options（純函式，不連網）。
 * dry-run（describeSdkOptions）與真的執行用同一個函式，確保印出來的就是會傳的。
 */
export function buildSdkOptions(
  job: RunnerJob,
  opts: ClaudeJobOptions,
  parts: SdkRuntimeParts = {},
): Options {
  const profile = opts.toolProfile
  const tools = [...(profile?.tools ?? [])]
  // 只有可以直接找使用者的部門看得到 AskUserQuestion（runner 會攔下來轉成「等使用者」）
  if (opts.canContactUser && !tools.includes('AskUserQuestion')) tools.push('AskUserQuestion')
  const visible = opts.canContactUser ? tools : tools.filter((t) => t !== 'AskUserQuestion')
  const disallowed = [
    ...new Set([
      ...ALWAYS_DISALLOWED_TOOLS,
      ...(opts.canContactUser ? [] : ['AskUserQuestion']),
      ...(profile?.disallowedTools ?? []),
    ]),
  ]
  const options: Options = {
    cwd: job.cwd,
    persistSession: false,
    settingSources: [],
    tools: visible,
    allowedTools: [...(profile?.allowedTools ?? [])],
    disallowedTools: disallowed,
    permissionMode: profile?.permissionMode ?? 'dontAsk',
    maxTurns: opts.maxTurns,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: [WAITING_USER_INSTRUCTION, opts.appendSystemPrompt].filter(Boolean).join('\n\n'),
    },
  }
  if (opts.model) options.model = opts.model
  if (parts.abortController) options.abortController = parts.abortController
  if (parts.hooks) options.hooks = parts.hooks
  if (parts.env) options.env = parts.env
  if (parts.stderr) options.stderr = parts.stderr
  return options
}

/**
 * dry-run：印出「會傳給 SDK 的 options」（不呼叫 SDK、不連網、不含環境變數）。
 * 系統提示只列長度與開頭，hooks 只列事件名稱。
 */
export function describeSdkOptions(
  job: RunnerJob,
  opts: ClaudeJobOptions,
): Record<string, unknown> {
  const o = buildSdkOptions(job, opts)
  const append =
    typeof o.systemPrompt === 'object' && o.systemPrompt !== null && 'append' in o.systemPrompt
      ? (o.systemPrompt.append ?? '')
      : ''
  return {
    cwd: o.cwd,
    persistSession: o.persistSession,
    settingSources: o.settingSources,
    tools: o.tools,
    allowedTools: o.allowedTools,
    disallowedTools: o.disallowedTools,
    permissionMode: o.permissionMode,
    maxTurns: o.maxTurns,
    model: o.model ?? null,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      appendChars: append.length,
      appendStartsWith: append.slice(0, 120),
    },
    hooks: ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Notification'],
    env: '（執行時：容器的環境變數＋CLAUDE_AGENT_SDK_CLIENT_APP；dry-run 不列出）',
    hookPolicy: opts.toolProfile
      ? {
          writePaths: opts.toolProfile.writePaths,
          bash: opts.toolProfile.bash,
        }
      : null,
    promptFile: opts.promptFile,
    expectedFormatId: opts.expectedFormatId,
  }
}
