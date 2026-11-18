import { describe, expect, it } from 'vitest'
import type { HookInput, Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { agentEventSchema, fakeScriptSchema, parseAgentEventLine } from '@pixel-ai-office/shared'
import type { AgentEvent, RunnerJob } from '@pixel-ai-office/shared'
import {
  extractNeedsUserQuestion,
  mapHookInput,
  mapSdkMessage,
  newMapState,
  runClaude,
} from '../claude.ts'
import { EventWriter } from '../events.ts'
import { CancelledError, runFake } from '../fake.ts'
import type { Sleep } from '../fake.ts'

const job: RunnerJob = {
  v: 1,
  runId: 'r-test',
  mode: 'fake',
  prompt: '寫一份說明',
  cwd: '/workspace',
}

/** 把 runner 寫出的每一行收起來，再用平台的解析器讀回來 */
function collector() {
  const lines: string[] = []
  const out = new EventWriter((line) => lines.push(line))
  const events = () =>
    lines.map((l) => {
      const p = parseAgentEventLine(l)
      if (!p || !p.ok) throw new Error(`解析失敗：${l}`)
      return p.event
    })
  return { out, lines, events }
}

const instantSleep: Sleep = async (_ms, signal) => {
  if (signal.aborted) throw new CancelledError('已取消')
}

describe('假 agent（fake 模式）', () => {
  it('成功：事件順序正確、每行都通過事件格式、seq 連續', async () => {
    const c = collector()
    await runFake(
      job,
      fakeScriptSchema.parse({ steps: 3, stepMs: 0, jitter: false }),
      c.out,
      new AbortController().signal,
      { sleep: instantSleep },
    )
    const events = c.events()
    expect(c.lines.every((l) => l.endsWith('\n'))).toBe(true)
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1))
    for (const e of events) expect(agentEventSchema.safeParse(e).success).toBe(true)
    const types = events.map((e) => e.type)
    expect(types[0]).toBe('session.started')
    expect(types.at(-1)).toBe('session.finished')
    expect(types.filter((t) => t === 'tool.started')).toHaveLength(3)
    expect(types.filter((t) => t === 'tool.finished')).toHaveLength(3)
    expect(types).toContain('usage')
    expect(types).toContain('turn.finished')
    const kinds = events.flatMap((e) => (e.type === 'tool.started' ? [e.kind] : []))
    expect(kinds).toEqual(['reading', 'reading', 'typing'])
    const last = events.at(-1) as Extract<AgentEvent, { type: 'session.finished' }>
    expect(last.outcome).toBe('ok')
  })

  it('需要使用者回答：先送 waiting.user 再結束', async () => {
    const c = collector()
    await runFake(
      job,
      fakeScriptSchema.parse({
        outcome: 'needs-user-input',
        steps: 1,
        stepMs: 0,
        question: '要不要手機版？',
      }),
      c.out,
      new AbortController().signal,
      { sleep: instantSleep },
    )
    const events = c.events()
    const waiting = events.find((e) => e.type === 'waiting.user')
    expect(waiting).toMatchObject({ question: '要不要手機版？' })
    expect(events.at(-1)).toMatchObject({ type: 'session.finished', outcome: 'ok' })
    expect(events.findIndex((e) => e.type === 'waiting.user')).toBe(events.length - 2)
  })

  it('失敗：最後一個工具失敗、error、session.finished failed', async () => {
    const c = collector()
    await runFake(
      job,
      fakeScriptSchema.parse({ outcome: 'fail', steps: 2, stepMs: 0 }),
      c.out,
      new AbortController().signal,
      {
        sleep: instantSleep,
      },
    )
    const events = c.events()
    const finishedTools = events.filter((e) => e.type === 'tool.finished')
    expect(finishedTools.map((e) => e.ok)).toEqual([true, false])
    expect(events.some((e) => e.type === 'error' && e.fatal)).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: 'session.finished', outcome: 'failed' })
  })

  it('取消：中途 abort → session.finished cancelled，不再有工具事件', async () => {
    const c = collector()
    const ctl = new AbortController()
    let calls = 0
    const sleep: Sleep = async (_ms, signal) => {
      calls += 1
      if (calls === 3) ctl.abort()
      if (signal.aborted) throw new CancelledError('已取消')
    }
    await runFake(job, fakeScriptSchema.parse({ steps: 10, stepMs: 0 }), c.out, ctl.signal, {
      sleep,
    })
    const events = c.events()
    expect(events.at(-1)).toMatchObject({ type: 'session.finished', outcome: 'cancelled' })
    expect(events.filter((e) => e.type === 'tool.started').length).toBeLessThan(10)
  })
})

describe('Claude SDK 模式的轉換（不連網，只測對照）', () => {
  it('SDK 訊息 → 事件', () => {
    const state = newMapState()
    const init = {
      type: 'system',
      subtype: 'init',
      session_id: 's-1',
      model: 'claude-x',
    } as unknown as SDKMessage
    expect(mapSdkMessage(init, state)).toEqual([
      { type: 'session.started', mode: 'claude', sessionId: 's-1', model: 'claude-x' },
    ])
    // 第二次 init 不重複
    expect(mapSdkMessage(init, state)).toEqual([])
    const assistant = {
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: '我先看檔案' },
          { type: 'tool_use', id: 't', name: 'Read', input: {} },
        ],
      },
    } as unknown as SDKMessage
    expect(mapSdkMessage(assistant, state)).toEqual([
      { type: 'assistant.text', text: '我先看檔案' },
    ])
    const result = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 3,
      result: '做完了',
      total_cost_usd: 0.12,
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 1,
      },
    } as unknown as SDKMessage
    expect(mapSdkMessage(result, state)).toEqual([
      {
        type: 'usage',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 2,
        cacheCreationTokens: 1,
        costUsd: 0.12,
      },
      { type: 'turn.finished', turn: 3 },
    ])
    expect(state.lastResultText).toBe('做完了')
    const rate = {
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed_warning',
        rateLimitType: 'five_hour',
        utilization: 0.85,
        resetsAt: 1738425600,
      },
    } as unknown as SDKMessage
    expect(mapSdkMessage(rate, state)).toEqual([
      {
        type: 'rate_limit',
        status: 'allowed_warning',
        window: 'five_hour',
        utilization: 0.85,
        resetsAt: 1738425600,
      },
    ])
  })

  it('hooks → 事件（PreToolUse／PostToolUse／PostToolUseFailure／Notification）', () => {
    const state = newMapState()
    const pre = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: 'src/a.ts' },
      tool_use_id: 'u1',
    } as unknown as HookInput
    expect(mapHookInput(pre, state, 1000)).toEqual([
      { type: 'tool.started', toolUseId: 'u1', tool: 'Edit', kind: 'typing', detail: 'src/a.ts' },
    ])
    const post = {
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_use_id: 'u1',
    } as unknown as HookInput
    expect(mapHookInput(post, state, 1250)).toEqual([
      { type: 'tool.finished', toolUseId: 'u1', tool: 'Edit', ok: true, durationMs: 250 },
    ])
    const failed = {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_use_id: 'u2',
      error: 'x',
      duration_ms: 12.4,
    } as unknown as HookInput
    expect(mapHookInput(failed, state, 0)).toEqual([
      { type: 'tool.finished', toolUseId: 'u2', tool: 'Bash', ok: false, durationMs: 12 },
    ])
    const note = {
      hook_event_name: 'Notification',
      message: '等待權限',
      notification_type: 'permission_prompt',
    } as unknown as HookInput
    expect(mapHookInput(note, state, 0)).toEqual([{ type: 'notice', message: '等待權限' }])
  })

  it('最後一段話的 NEEDS_USER_INPUT 標記', () => {
    expect(extractNeedsUserQuestion('做完一半。\nNEEDS_USER_INPUT: 要用哪個資料庫？')).toBe(
      '要用哪個資料庫？',
    )
    expect(extractNeedsUserQuestion('全部做完')).toBeNull()
  })

  it('runClaude 用假的 query()：每次全新對話（不 resume、不存對話）、事件完整', async () => {
    const c = collector()
    let seen: Options | undefined
    const fakeQuery = async function* (params: { prompt: string; options?: Options }) {
      seen = params.options
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 's-9',
        model: 'm',
      } as unknown as SDKMessage
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        result: '先做了草稿。NEEDS_USER_INPUT: 要不要支援手機？',
        total_cost_usd: 0,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      } as unknown as SDKMessage
    }
    await runClaude(
      { ...job, mode: 'claude' },
      { model: null, maxTurns: 5, appendSystemPrompt: '' },
      c.out,
      new AbortController().signal,
      {
        query: fakeQuery,
      },
    )
    expect(seen?.resume).toBeUndefined()
    expect(seen?.continue).toBeUndefined()
    expect(seen?.persistSession).toBe(false)
    expect(seen?.settingSources).toEqual([])
    expect(seen?.cwd).toBe('/workspace')
    expect(Object.keys(seen?.hooks ?? {})).toEqual(
      expect.arrayContaining(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Notification']),
    )
    const types = c.events().map((e) => e.type)
    expect(types).toEqual([
      'session.started',
      'usage',
      'turn.finished',
      'waiting.user',
      'session.finished',
    ])
  })
})
