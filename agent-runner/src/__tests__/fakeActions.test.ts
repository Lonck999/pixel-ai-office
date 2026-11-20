import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fakeScriptSchema, parseAgentEventLine } from '@pixel-ai-office/shared'
import type { AgentEvent } from '@pixel-ai-office/shared'
import { EventWriter } from '../events.ts'
import { runFake } from '../fake.ts'
import { fakeWriteTarget, performFakeAction, workspaceRootOf } from '../fakeActions.ts'

/** #95：假 agent 真的寫檔、commit、合併（假模式端到端用），而且只能寫公司工作區裡面 */

let root = ''
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = ''
})

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

async function repo(): Promise<{ ws: string; wt: string }> {
  root = await mkdtemp(join(tmpdir(), 'pao-fake-actions-'))
  const ws = join(root, 'ws')
  await mkdir(ws, { recursive: true })
  sh(ws, 'init', '-q', '-b', 'main')
  sh(ws, 'config', 'core.autocrlf', 'false')
  sh(
    ws,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    '初始化',
  )
  sh(ws, 'worktree', 'add', '-q', '-b', 'work/wi-1', '.worktrees/wi-1', 'main')
  return { ws, wt: join(ws, '.worktrees', 'wi-1') }
}

describe('假 agent 的檔案動作', { timeout: 30_000 }, () => {
  it('工作目錄是 worktree 時，公司工作區是往上兩層；只能寫工作區裡面、不能寫 .git', async () => {
    const { ws, wt } = await repo()
    expect(workspaceRootOf(wt)).toBe(ws)
    expect(workspaceRootOf(ws)).toBe(ws)
    expect(fakeWriteTarget(wt, 'src/a.txt')).toBe(join(wt, 'src', 'a.txt'))
    expect(fakeWriteTarget(wt, '../../ROGUE.txt')).toBe(join(ws, 'ROGUE.txt'))
    expect(fakeWriteTarget(wt, '../../../outside.txt')).toBeNull()
    expect(fakeWriteTarget(wt, '../../.git/hooks/pre-commit')).toBeNull()
    expect(fakeWriteTarget(ws, '../outside.txt')).toBeNull()
    expect(
      await performFakeAction(wt, { kind: 'write', path: '../../../x.txt', content: 'x' }),
    ).toMatch(/不能寫公司工作區以外/)
    expect(existsSync(join(root, 'x.txt'))).toBe(false)
  })

  it('寫檔＋commit 在工作分支上，合併進 main', async () => {
    const { ws, wt } = await repo()
    expect(
      await performFakeAction(wt, { kind: 'write', path: 'src/a.txt', content: '內容\n' }),
    ).toBeNull()
    expect(await performFakeAction(wt, { kind: 'commit', message: '功能：a' })).toBeNull()
    expect(sh(wt, 'log', '--format=%s', '-1')).toBe('功能：a')
    expect(existsSync(join(ws, 'src', 'a.txt'))).toBe(false)
    expect(await performFakeAction(ws, { kind: 'merge', branch: 'work/wi-1' })).toBeNull()
    expect(await readFile(join(ws, 'src', 'a.txt'), 'utf8')).toBe('內容\n')
    expect(sh(ws, 'log', '--merges', '--format=%s', '-1')).toBe('合併：work/wi-1')
    // 沒有東西可以 commit：回原因，不丟錯
    expect(await performFakeAction(wt, { kind: 'commit', message: '空的' })).not.toBeNull()
  })

  it('劇本有 actions：假 runner 做完才交出交付，每個動作有工具事件', async () => {
    const { wt } = await repo()
    const lines: string[] = []
    const out = new EventWriter((l) => lines.push(l))
    const script = fakeScriptSchema.parse({
      steps: 1,
      stepMs: 0,
      jitter: false,
      actions: [
        { kind: 'write', path: 'src/b.txt', content: 'b\n' },
        { kind: 'commit', message: '功能：b' },
      ],
    })
    await runFake(
      { v: 1, runId: 'r-1', mode: 'fake', prompt: '做事', cwd: wt },
      script,
      out,
      new AbortController().signal,
      { sleep: async () => {} },
    )
    const events: AgentEvent[] = lines.map((l) => {
      const p = parseAgentEventLine(l)
      if (!p || !p.ok) throw new Error(l)
      return p.event
    })
    const tools = events.flatMap((e) =>
      e.type === 'tool.finished' ? [`${e.toolUseId}:${e.ok}`] : [],
    )
    expect(tools).toContain('fake-action-1:true')
    expect(tools).toContain('fake-action-2:true')
    expect(events.at(-1)).toMatchObject({ type: 'session.finished', outcome: 'ok' })
    expect(sh(wt, 'log', '--format=%s', '-1')).toBe('功能：b')
  })
})
