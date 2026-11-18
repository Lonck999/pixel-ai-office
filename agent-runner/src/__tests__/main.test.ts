import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LineSplitter, parseAgentEventLine } from '@pixel-ai-office/shared'
import type { AgentEvent } from '@pixel-ai-office/shared'

const MAIN = fileURLToPath(new URL('../main.ts', import.meta.url))

/** 真的開一個 runner 程序（fake 模式），照平台的方式從 stdin 送工作、讀 stdout 事件 */
function startRunner(firstLine: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, [MAIN, '--run-id', 'r-proc'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
    windowsHide: true,
  })
  const events: AgentEvent[] = []
  const bad: string[] = []
  const splitter = new LineSplitter()
  const onLine = (line: string) => {
    const p = parseAgentEventLine(line)
    if (p === null) return
    if (p.ok) events.push(p.event)
    else bad.push(p.reason)
  }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => splitter.push(chunk).forEach(onLine))
  const exited = new Promise<number | null>((resolve) =>
    child.on('close', (code) => {
      splitter.end().forEach(onLine)
      resolve(code)
    }),
  )
  child.stdin.write(`${firstLine}\n`)
  return { child, events, bad, exited }
}

describe('runner 程序（stdin／stdout 協定）', () => {
  it('完整跑一次 fake 工作，stdout 只有合法事件，做完自己結束', async () => {
    const job = {
      v: 1,
      runId: 'r-proc',
      mode: 'fake',
      prompt: '測試',
      cwd: '.',
      fake: { steps: 2, stepMs: 5 },
    }
    const r = startRunner(JSON.stringify(job))
    const code = await r.exited
    expect(code).toBe(0)
    expect(r.bad).toEqual([])
    expect(r.events[0]?.type).toBe('session.started')
    expect(r.events.at(-1)).toMatchObject({ type: 'session.finished', outcome: 'ok' })
  })

  it('stdin 送 cancel → cancelled', async () => {
    const job = {
      v: 1,
      runId: 'r-proc',
      mode: 'fake',
      prompt: '測試',
      cwd: '.',
      fake: { steps: 20, stepMs: 200 },
    }
    const r = startRunner(JSON.stringify(job))
    await new Promise((resolve) => setTimeout(resolve, 300))
    r.child.stdin.write('{"type":"cancel"}\n')
    await r.exited
    expect(r.events.at(-1)).toMatchObject({ type: 'session.finished', outcome: 'cancelled' })
  })

  it('stdin 關閉（平台斷線）也當成取消', async () => {
    const job = {
      v: 1,
      runId: 'r-proc',
      mode: 'fake',
      prompt: '測試',
      cwd: '.',
      fake: { steps: 20, stepMs: 200 },
    }
    const r = startRunner(JSON.stringify(job))
    await new Promise((resolve) => setTimeout(resolve, 200))
    r.child.stdin.end()
    await r.exited
    expect(r.events.at(-1)).toMatchObject({ type: 'session.finished', outcome: 'cancelled' })
  })

  it('工作內容格式錯 → error＋failed', async () => {
    const r = startRunner('{"v":1,"mode":"fake"}')
    await r.exited
    expect(r.events.map((e) => e.type)).toEqual(['error', 'session.finished'])
    expect(r.events.at(-1)).toMatchObject({ outcome: 'failed' })
  })

  it('claude 模式但容器裡沒有登入 → 不連網，直接 failed', async () => {
    const job = { v: 1, runId: 'r-proc', mode: 'claude', prompt: '測試', cwd: '.' }
    const r = startRunner(JSON.stringify(job), {
      HOME: fileURLToPath(new URL('./', import.meta.url)),
      USERPROFILE: fileURLToPath(new URL('./', import.meta.url)),
    })
    await r.exited
    expect(r.events[0]).toMatchObject({ type: 'error', fatal: true })
    expect(r.events.at(-1)).toMatchObject({ type: 'session.finished', outcome: 'failed' })
  })
})
