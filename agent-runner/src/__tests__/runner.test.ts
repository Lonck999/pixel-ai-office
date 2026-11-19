import { describe, expect, it } from 'vitest'
import type { HookInput, Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { readFileSync } from 'node:fs'
import {
  agentEventSchema,
  claudeJobOptionsSchema,
  departmentsFileSchema,
  fakeScriptSchema,
  parseAgentEventLine,
} from '@pixel-ai-office/shared'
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

const DEV_PROFILE = departmentsFileSchema
  .parse(
    JSON.parse(
      readFileSync(new URL('../../../config/defaults/departments.json', import.meta.url), 'utf8'),
    ),
  )
  .toolProfiles.find((p) => p.id === 'development')!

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

  it('流程引擎派的工作：照部門的交付格式送出 deliverable（退件、問題、規劃書方案）', async () => {
    const base = {
      departmentName: '規劃',
      formatId: 'plan',
      formatName: '規劃書',
      sections: [
        '方案（2～3 個，標出建議哪一個）',
        '工作項目清單與先後順序',
        '做了什麼',
        '還缺什麼',
        '要注意什麼',
      ],
    }
    // 過：3 個方案、一個建議、帶工作項目
    let c = collector()
    await runFake(
      job,
      fakeScriptSchema.parse({
        steps: 1,
        stepMs: 0,
        result: {
          ...base,
          decision: 'pass',
          options: 3,
          workItems: [{ id: 'wi-1', title: '主要功能', doneWhen: '測試通過' }],
        },
      }),
      c.out,
      new AbortController().signal,
      { sleep: instantSleep },
    )
    let events = c.events()
    const d = events.find((e) => e.type === 'deliverable')
    expect(d?.type).toBe('deliverable')
    if (d?.type !== 'deliverable') throw new Error('沒有交付')
    expect(d.deliverable.decision).toBe('pass')
    expect(d.deliverable.options).toHaveLength(3)
    expect(d.deliverable.options.filter((o) => o.recommended)).toHaveLength(1)
    expect(d.deliverable.workItems).toEqual([
      { id: 'wi-1', title: '主要功能', doneWhen: '測試通過' },
    ])
    // 必要三段放在 done／missing／notes，其餘段落照格式
    expect(d.deliverable.sections.map((s) => s.title)).toEqual([
      '方案（2～3 個，標出建議哪一個）',
      '工作項目清單與先後順序',
    ])
    expect(d.deliverable.done).toContain('規劃')
    expect(events.at(-1)).toMatchObject({ type: 'session.finished', outcome: 'ok' })

    // 問題：交付之後送 waiting.user（不管 outcome 設什麼）
    c = collector()
    await runFake(
      job,
      fakeScriptSchema.parse({
        steps: 1,
        stepMs: 0,
        result: { ...base, decision: 'question', question: '要給誰用？' },
      }),
      c.out,
      new AbortController().signal,
      { sleep: instantSleep },
    )
    events = c.events()
    const types = events.map((e) => e.type)
    expect(types.slice(-3)).toEqual(['deliverable', 'waiting.user', 'session.finished'])
    expect(events.find((e) => e.type === 'waiting.user')).toMatchObject({ question: '要給誰用？' })

    // 退件：帶退件原因
    c = collector()
    await runFake(
      job,
      fakeScriptSchema.parse({
        steps: 1,
        stepMs: 0,
        result: { ...base, decision: 'reject', rejectReason: '少了費用估計' },
      }),
      c.out,
      new AbortController().signal,
      { sleep: instantSleep },
    )
    const r = c.events().find((e) => e.type === 'deliverable')
    expect(r).toMatchObject({ deliverable: { decision: 'reject', rejectReason: '少了費用估計' } })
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
    // 實測（真的 Claude）：標記後面空一行接著交付 JSON → 問題只取標記那段
    expect(
      extractNeedsUserQuestion(
        '說明。\n\nNEEDS_USER_INPUT: 公司名稱要用什麼？（選項：甲、乙）\n\n```json\n{"decision":"question"}\n```',
      ),
    ).toBe('公司名稱要用什麼？（選項：甲、乙）')
    expect(extractNeedsUserQuestion('NEEDS_USER_INPUT: 要哪個？```json\n{}\n```')).toBe('要哪個？')
    expect(extractNeedsUserQuestion('NEEDS_USER_INPUT: 第一行\n第二行\n\n其他')).toBe(
      '第一行\n第二行',
    )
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
      claudeJobOptionsSchema.parse({ maxTurns: 5, toolProfile: DEV_PROFILE }),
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
