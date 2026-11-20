import type { MainCommit, TreeState } from './workspaceGit.ts'

/**
 * 工程師有沒有動到主線工作樹（看板 #95，平台這一側的檢查）。
 *
 * agent-runner 的工具規則（confine.ts）在指令執行前擋掉看得出來的寫法；自己寫的腳本、
 * `node -e` 用算出來的路徑寫檔這些靜態看不出來。所以平台在每次「可以跑任意指令」的工作
 * （工具權限的 Bash 政策是 any：後端、前端、資料庫、優化、測試、畫面驗證）開始前記下主線工作樹
 * 的 HEAD 與沒 commit 的改動，結束後再比一次：多出來的改動如果不是平台、審查或其他在主線工作的
 * 部門（在它自己能寫的範圍內）做的，就還原主線、退回這次交付（算一次退件）。
 *
 * 這個檔案只有比對的邏輯（純函式）；git 操作在 workspaceGit.ts，什麼時候記、什麼時候比在 flowEngine.ts。
 */

/** 一次工作開始前記下的狀態 */
export interface GuardSnapshot {
  /** 記下的順序（跟其他工作的開始／結束比先後） */
  seq: number
  main: TreeState
  /** 這次工作自己的 worktree（null = 在主線工作樹做，例如整體驗收） */
  ownWorkdir: string | null
  /** 這次工作在主線工作樹可以寫的範圍（在自己的 worktree 做的是空的；整體驗收是 verification/**） */
  ownMainGlobs: string[]
  /** 當時沒有人在用的其他 worktree（路徑 → 狀態）：這次工作結束時有變就是被它動到 */
  idleWorktrees: Record<string, TreeState>
}

/** 這段時間在主線工作樹工作的其他部門（它們可以寫的範圍） */
export interface MainWriter {
  runId: string
  globs: string[]
  start: number
  end: number | null
}

export interface GuardFindings {
  /** 主線工作樹被動到的路徑（要還原） */
  paths: string[]
  /** main 上不該有的 commit（不是平台的文件 commit、也不是審查的合併） */
  rogueCommits: string[]
  /** 可以安全退回的 commit（不該有的 commit 都在最後面時 = 它們前一個）；null = 不用退或退不了 */
  resetTo: string | null
  /** 不該有的 commit 後面還有正常的 commit，沒辦法自動退回 */
  resetBlocked: boolean
  /** 主線 .git 的設定或 hooks 被改 */
  gitFiles: string[]
}

/** 簡單 glob：`**` 任意多層、`*` 單層 */
export function globMatch(glob: string, path: string): boolean {
  let re = ''
  const g = glob.replace(/\\/g, '/').replace(/^\.\//, '')
  for (let i = 0; i < g.length; i++) {
    const ch = g[i]!
    if (ch === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        } else {
          re += '.*'
          i += 1
        }
      } else re += '[^/]*'
    } else if (ch === '?') re += '[^/]'
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`).test(path)
}

/** 前後兩次狀態之間「多出來或又被改」的路徑（原本就有、內容沒變的不算；變乾淨的不算） */
export function changedDirtyPaths(before: TreeState, after: TreeState): string[] {
  return Object.keys(after.dirty)
    .filter((p) => before.dirty[p] !== after.dirty[p])
    .sort()
}

export function changedGitFiles(before: TreeState, after: TreeState): string[] {
  const a = before.gitFiles
  const b = after.gitFiles
  if (!a || !b) return []
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort()
}

/**
 * 比對主線工作樹：哪些改動沒有人可以負責。
 * - allowedGlobs：這次工作自己在主線能寫的範圍＋這段時間在主線工作的其他部門能寫的範圍＋平台自己寫的資料夾
 * - allowedPaths：審查這段時間合併的工作分支改到的檔案（合併中、合併有衝突時會出現在沒 commit 的改動裡）
 * - commits：main 上這段時間多出來的 commit（first-parent）；legit 判斷它是不是平台或審查做的
 */
export function findViolations(input: {
  before: TreeState
  after: TreeState
  allowedGlobs: readonly string[]
  allowedPaths: ReadonlySet<string>
  commits: MainCommit[] | null
  legit: (c: MainCommit) => boolean
}): GuardFindings {
  const paths = changedDirtyPaths(input.before, input.after).filter(
    (p) => !input.allowedPaths.has(p) && !input.allowedGlobs.some((g) => globMatch(g, p)),
  )
  const rogueCommits: string[] = []
  let resetTo: string | null = null
  let resetBlocked = false
  if (input.before.head && input.after.head && input.before.head !== input.after.head) {
    if (input.commits === null) {
      // 記下的 HEAD 已經不在 main 的歷史上：main 被改寫了，沒辦法自動判斷要退到哪
      rogueCommits.push(input.after.head)
      resetBlocked = true
    } else {
      let lastGood = input.before.head
      let seenRogue = false
      for (const c of input.commits) {
        if (input.legit(c)) {
          if (seenRogue) resetBlocked = true
          else lastGood = c.commit
        } else {
          rogueCommits.push(c.commit)
          seenRogue = true
        }
      }
      if (rogueCommits.length > 0 && !resetBlocked) resetTo = lastGood
    }
  }
  return {
    paths,
    rogueCommits,
    resetTo,
    resetBlocked,
    gitFiles: changedGitFiles(input.before, input.after),
  }
}

export function hasViolation(f: GuardFindings): boolean {
  return f.paths.length > 0 || f.rogueCommits.length > 0 || f.gitFiles.length > 0
}

/** 給退件原因與時間軸用的白話說明 */
export function describeFindings(f: GuardFindings, max = 8): string {
  const parts: string[] = []
  if (f.paths.length > 0) {
    parts.push(
      `改了主線工作樹的 ${f.paths.length} 個檔案（${f.paths.slice(0, max).join('、')}${f.paths.length > max ? '…' : ''}）`,
    )
  }
  if (f.rogueCommits.length > 0) {
    parts.push(
      `在 main 上多了 ${f.rogueCommits.length} 個不是平台也不是審查做的 commit（${f.rogueCommits
        .slice(0, max)
        .map((c) => c.slice(0, 7))
        .join('、')}）`,
    )
  }
  if (f.gitFiles.length > 0) parts.push(`改了主線的 .git（${f.gitFiles.join('、')}）`)
  return parts.join('；')
}
