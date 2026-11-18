import { describe, expect, it } from 'vitest'
import {
  AGENT_EVENT_TYPES,
  LineSplitter,
  agentEventSchema,
  parseAgentEventLine,
  platformEventSchema,
  runnerJobSchema,
  startRunRequestSchema,
  toolKindOf,
} from '../index.ts'

const ts = '2026-11-18T00:00:00.000Z'

describe('agent 事件格式', () => {
  it('列出所有事件種類', () => {
    expect(AGENT_EVENT_TYPES).toEqual([
      'session.started',
      'tool.started',
      'tool.finished',
      'assistant.text',
      'waiting.user',
      'notice',
      'turn.finished',
      'usage',
      'rate_limit',
      'error',
      'deliverable',
      'session.finished',
    ])
  })

  it('合法事件通過', () => {
    const samples = [
      { type: 'session.started', mode: 'fake', sessionId: 's', model: null },
      { type: 'tool.started', toolUseId: 't', tool: 'Read', kind: 'reading', detail: null },
      { type: 'tool.finished', toolUseId: 't', tool: 'Read', ok: true, durationMs: 3 },
      { type: 'waiting.user', question: '要做手機版嗎？' },
      { type: 'turn.finished', turn: 1 },
      {
        type: 'usage',
        inputTokens: 1,
        outputTokens: 2,
        cacheReadTokens: null,
        cacheCreationTokens: null,
        costUsd: null,
      },
      { type: 'error', message: 'x', fatal: false },
      { type: 'session.finished', outcome: 'cancelled', summary: '', durationMs: 0 },
    ]
    samples.forEach((s, i) => {
      const r = agentEventSchema.safeParse({ v: 1, seq: i + 1, ts, ...s })
      expect(r.success, JSON.stringify(s)).toBe(true)
    })
  })

  it('擋下錯誤：未知種類、多餘欄位、錯的 kind、錯的版本、seq 0、空問題', () => {
    const bad = [
      { v: 1, seq: 1, ts, type: 'unknown' },
      { v: 1, seq: 1, ts, type: 'turn.finished', turn: 1, extra: true },
      {
        v: 1,
        seq: 1,
        ts,
        type: 'tool.started',
        toolUseId: 't',
        tool: 'X',
        kind: 'dancing',
        detail: null,
      },
      { v: 2, seq: 1, ts, type: 'turn.finished', turn: 1 },
      { v: 1, seq: 0, ts, type: 'turn.finished', turn: 1 },
      { v: 1, seq: 1, ts, type: 'waiting.user', question: '' },
      { v: 1, seq: 1, ts, type: 'session.finished', outcome: 'maybe', summary: '', durationMs: 0 },
    ]
    for (const b of bad)
      expect(agentEventSchema.safeParse(b).success, JSON.stringify(b)).toBe(false)
  })

  it('工具種類：讀／寫／跑', () => {
    expect(toolKindOf('Read')).toBe('reading')
    expect(toolKindOf('WebSearch')).toBe('reading')
    expect(toolKindOf('Edit')).toBe('typing')
    expect(toolKindOf('Write')).toBe('typing')
    expect(toolKindOf('Bash')).toBe('running')
    expect(toolKindOf('mcp__x__y')).toBe('running')
  })
})

describe('NDJSON 解析', () => {
  it('正常行、空行、CRLF', () => {
    expect(parseAgentEventLine('')).toBeNull()
    expect(parseAgentEventLine('   ')).toBeNull()
    const line = JSON.stringify({ v: 1, seq: 1, ts, type: 'turn.finished', turn: 2 })
    expect(parseAgentEventLine(`${line}\r`)).toMatchObject({ ok: true, event: { turn: 2 } })
  })

  it('格式錯的行不會丟例外，回報原因', () => {
    const notJson = parseAgentEventLine('npm WARN deprecated')
    expect(notJson).toMatchObject({ ok: false, reason: '不是 JSON' })
    const wrong = parseAgentEventLine('{"v":1,"seq":1,"ts":"x","type":"turn.finished","turn":1}')
    expect(wrong).toMatchObject({ ok: false })
    expect(wrong && !wrong.ok && wrong.reason).toMatch(/事件格式不對：ts/)
    const array = parseAgentEventLine('[1,2,3]')
    expect(array).toMatchObject({ ok: false })
    const long = parseAgentEventLine(`"${'x'.repeat(300_000)}"`)
    expect(long).toMatchObject({ ok: false })
    expect(long && !long.ok && long.line.length).toBeLessThan(600)
  })

  it('LineSplitter：一行拆成多段、多行黏在一起、最後沒換行', () => {
    const s = new LineSplitter()
    expect(s.push('{"a"')).toEqual([])
    expect(s.push(':1}\n{"b":2}\n{"c"')).toEqual(['{"a":1}', '{"b":2}'])
    expect(s.push(':3}')).toEqual([])
    expect(s.end()).toEqual(['{"c":3}'])
    expect(s.end()).toEqual([])
  })
})

describe('工作與 API 格式', () => {
  it('runner 工作內容', () => {
    expect(
      runnerJobSchema.safeParse({ v: 1, runId: 'r', mode: 'fake', prompt: 'p', cwd: '/workspace' })
        .success,
    ).toBe(true)
    expect(
      runnerJobSchema.safeParse({ v: 1, runId: 'r', mode: 'gpt', prompt: 'p', cwd: '/w' }).success,
    ).toBe(false)
  })

  it('開始工作的請求：prompt 必填、fake 劇本可選', () => {
    expect(startRunRequestSchema.safeParse({ prompt: '  ' }).success).toBe(false)
    expect(
      startRunRequestSchema.safeParse({ prompt: '做事', fake: { outcome: 'needs-user-input' } })
        .success,
    ).toBe(true)
    expect(
      startRunRequestSchema.safeParse({ prompt: '做事', fake: { outcome: 'x' } }).success,
    ).toBe(false)
  })

  it('平台事件 quota.paused', () => {
    const snapshot = {
      source: 'fake',
      fiveHour: { remainingPercent: 15, resetsAt: null },
      weekly: { remainingPercent: 80, resetsAt: null },
      updatedAt: ts,
    }
    const r = platformEventSchema.safeParse({
      type: 'quota.paused',
      pause: { reason: '額度不足', windows: ['fiveHour'], at: ts, snapshot, interruptedRunIds: [] },
    })
    expect(r.success).toBe(true)
  })
})
