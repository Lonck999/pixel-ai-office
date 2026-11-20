import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { FakeAction } from '@pixel-ai-office/shared'

/**
 * 假 agent 真的在工作目錄做的事（#95）：寫檔、commit、合併工作分支。
 * 讓沒有登入 Claude 的假模式也能走到真的 git worktree、合併檢查，以及「工程師動到主線工作樹」的檢查。
 * 假 agent 不經過工具規則（那是擋真的 Claude 的工具呼叫），所以這裡自己限制只能寫公司工作區裡面。
 */

const IDENTITY = ['-c', 'user.name=假 agent', '-c', 'user.email=fake-agent@pixel-ai-office.invalid']

/** 這次工作的工作目錄所在的公司工作區（工作目錄是 <工作區>/.worktrees/<id> 時是 <工作區>，否則就是工作目錄） */
export function workspaceRootOf(cwd: string): string {
  const abs = resolve(cwd)
  const parent = dirname(abs)
  return /[\\/]\.worktrees$/.test(parent) ? dirname(parent) : abs
}

/** 寫檔的目標：一定要在公司工作區裡，而且不能是 .git */
export function fakeWriteTarget(cwd: string, path: string): string | null {
  const target = resolve(cwd, path)
  const rel = relative(workspaceRootOf(cwd), target)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
  if (rel.split(/[\\/]/).includes('.git')) return null
  return target
}

export function describeFakeAction(a: FakeAction): string {
  if (a.kind === 'write') return a.path
  if (a.kind === 'commit') return `git add -A && git commit -m "${a.message}"`
  return `git merge --no-ff ${a.branch}`
}

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((done) => {
    execFile(
      'git',
      [...IDENTITY, ...args],
      { cwd, windowsHide: true, timeout: 60_000 },
      (error, stdout, stderr) => {
        done(
          error
            ? `${String(stderr || stdout || error.message)
                .trim()
                .slice(0, 300)}`
            : null,
        )
      },
    )
  })
}

/** 做一個動作；成功回 null，失敗回原因（不丟錯：假 agent 照樣交出交付） */
export async function performFakeAction(cwd: string, a: FakeAction): Promise<string | null> {
  try {
    if (a.kind === 'write') {
      const target = fakeWriteTarget(cwd, a.path)
      if (!target) return `不能寫公司工作區以外的路徑：${a.path}`
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, a.content ?? '')
      return null
    }
    if (a.kind === 'commit') {
      const add = await git(cwd, ['add', '-A'])
      if (add) return add
      return await git(cwd, ['commit', '-q', '--no-verify', '-m', a.message])
    }
    return await git(cwd, ['merge', '--no-ff', '-q', '-m', `合併：${a.branch}`, a.branch])
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}
