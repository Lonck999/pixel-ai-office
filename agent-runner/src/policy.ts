/**
 * 工具使用規則（#65）：Claude Agent SDK 的 allowedTools／disallowedTools 只能管「哪個工具」，
 * 管不到「寫到哪個路徑」「Bash 跑什麼指令」。這些由 PreToolUse hook 呼叫 checkToolUse() 擋下。
 *
 * 官方文件（https://code.claude.com/docs/en/agent-sdk/permissions ，2026-11-18 讀）：
 * hooks 在權限檢查的第一步執行，回 deny 就直接擋下，任何 permissionMode 都有效。
 *
 * 規則（所有部門都適用）：
 * - 寫檔（Write／Edit／NotebookEdit）：路徑要在工作目錄內，而且符合 toolProfile.writePaths
 * - Bash：照 toolProfile.bash（none／any／allowlist）；deny 片段任何政策都擋
 * - Bash 政策是 any（開發、資料庫、優化、測試、畫面驗證）：只能寫、只能待在這次工作的工作目錄
 *   （工作項目自己的 worktree），不能 cd 出去、不能 git -C 別的路徑、不能碰 .git（#95，見 confine.ts）
 * - 機密：不能讀或碰登入憑證（~/.claude/、.credentials.json）、不能印環境變數、不能碰 token 變數
 *
 * 容器是 Linux，所以一律用 POSIX 路徑判斷（Windows 的反斜線先換成 /）。
 */
import { posix } from 'node:path'
import type { ToolProfile } from '@pixel-ai-office/shared'
import { checkConfinement } from './confine.ts'

export type PolicyDecision = { allow: true } | { allow: false; reason: string }

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const READ_PATH_TOOLS = new Set(['Read', 'Glob', 'Grep'])

/** 任何部門都不能碰的路徑片段（登入憑證、Claude 的全域設定與記憶） */
const SECRET_PATH_PATTERNS: RegExp[] = [
  /(^|\/)\.credentials\.json$/i,
  /(^|\/)\.claude(\/|$)/i,
  /^\/proc\/[^/]+\/environ$/i,
  /(^|\/)\.env(\.[^/]*)?$/i,
]

/** Bash 指令裡任何部門都不能出現的東西（印環境變數、碰登入 token、讀憑證） */
const SECRET_COMMAND_PATTERNS: RegExp[] = [
  /\bprintenv\b/,
  /(^|[\s;&|(])env\s*($|[;&|)])/,
  /(^|[\s;&|(])(export|set|declare)\s*($|[;&|)]|-p\b)/,
  /CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN/,
  /\.credentials\.json/,
  /(^|[\s'"=])~?\/?(home\/node\/)?\.claude(\/|\s|$|['"])/,
  /\/proc\/[^\s/]+\/environ/,
]

/**
 * 照名稱停程序（第二次角色實跑）：同一個容器裡同時有好幾件工作，`pkill -f "server/index.js"`、`killall node`
 * 會把別的工作的伺服器一起停掉。工作說明寫了不要用，真的 Claude 還是用了，所以任何部門都擋。
 * `pkill -P <PID>`（只停某個 PID 的子程序）不是照名稱，可以用。
 */
const KILL_BY_NAME = /(^|[\s;&|(])(pkill|killall)(\s|$)/
const PKILL_BY_PARENT = /(^|[\s;&|(])pkill\s+(-[A-Za-z0-9]+\s+)*-P\s*\d/
export const KILL_BY_NAME_REASON =
  '不能照名稱停程序（pkill、killall）：同一個容器裡別的工作可能也在跑同名的程式。啟動時記下 PID（echo $!），用 kill <PID> 只停你自己啟動的那一個'

/**
 * 只有平台能做的 git 指令（#70 第二次試跑）：每個開發工作項目的 worktree 由平台建立與移除，
 * 任何部門（不管 toolProfile 怎麼設）都不能自己 `git worktree add／remove／prune／move`
 */
export const PLATFORM_ONLY_COMMANDS = ['git worktree'] as const

/** allowlist 模式不能串接或導向（避免 `git diff; rm -rf /` 這種） */
const CHAINING = /[;&|`<>\n\r]|\$\(/

function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

/** 把工具給的路徑換成絕對路徑（相對路徑以工作目錄為準） */
export function resolveToolPath(cwd: string, p: string): string {
  const c = toPosix(cwd)
  const q = toPosix(p)
  return posix.normalize(posix.isAbsolute(q) ? q : posix.join(c, q))
}

/** 在工作目錄內就回相對路徑（例如 docs/a.md），不在就回 null */
export function relativeToCwd(cwd: string, abs: string): string | null {
  const c = posix.normalize(toPosix(cwd)).replace(/\/+$/, '')
  if (abs === c) return ''
  if (!abs.startsWith(`${c}/`)) return null
  return abs.slice(c.length + 1)
}

/** 簡單 glob：`**` 任意多層、`*` 單層內任意字、其他照字面 */
export function globToRegExp(glob: string): RegExp {
  let re = ''
  const g = toPosix(glob).replace(/^\.\//, '')
  for (let i = 0; i < g.length; i++) {
    const ch = g[i]!
    if (ch === '*') {
      if (g[i + 1] === '*') {
        // `**/` 可以是零層
        if (g[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        } else {
          re += '.*'
          i += 1
        }
      } else {
        re += '[^/]*'
      }
    } else if (ch === '?') {
      re += '[^/]'
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${re}$`)
}

export function matchesAny(rel: string, globs: readonly string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(rel))
}

/** 放假值給人照著填的範例檔：不是機密，工程師要寫、審查要看（跟成品匯出的機密掃描同一組例外） */
const ENV_EXAMPLE_PATTERN = /(^|\/)\.env\.(example|sample|template)$/i

function isSecretPath(abs: string): boolean {
  if (ENV_EXAMPLE_PATTERN.test(abs)) return false
  return SECRET_PATH_PATTERNS.some((re) => re.test(abs))
}

/** 工具輸入裡的路徑欄位 */
function pathOf(tool: string, input: Record<string, unknown>): string | null {
  const key =
    tool === 'NotebookEdit'
      ? 'notebook_path'
      : READ_PATH_TOOLS.has(tool) && tool !== 'Read'
        ? 'path'
        : 'file_path'
  const v = input[key]
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null
}

/** 空白正規化（`git   merge` 也要擋得到） */
function squash(cmd: string): string {
  return cmd.replace(/\s+/g, ' ').trim()
}

/** 指令裡有沒有這一段（前後要是指令邊界：開頭結尾、空白、; & | ( )；`git merge-base` 不算 `git merge`） */
export function containsCommand(cmd: string, fragment: string): boolean {
  const f = squash(fragment).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[\\s;&|(])${f}($|[\\s;&|)])`).test(cmd)
}

/**
 * cwd = 這次工作的工作目錄；有給而且 Bash 政策是 any，就加上「只能寫自己的工作目錄」的檢查（#95）。
 * 沒給（舊的呼叫方式）只做原本的檢查。
 */
export function checkBash(profile: ToolProfile, command: string, cwd?: string): PolicyDecision {
  const cmd = squash(command)
  if (profile.bash.policy === 'none') {
    return { allow: false, reason: `「${profile.name}」不能執行指令（Bash）` }
  }
  for (const re of SECRET_COMMAND_PATTERNS) {
    if (re.test(cmd)) return { allow: false, reason: '不能讀取或印出登入憑證、環境變數或 token' }
  }
  if (
    KILL_BY_NAME.test(cmd) &&
    !(PKILL_BY_PARENT.test(cmd) && !/(^|[\s;&|(])killall(\s|$)/.test(cmd))
  ) {
    return { allow: false, reason: KILL_BY_NAME_REASON }
  }
  for (const p of PLATFORM_ONLY_COMMANDS) {
    // `git -C x worktree`、`git -c k=v worktree` 也要擋
    if (containsCommand(cmd, p) || /(^|[\s;&|(])git\s(.*\s)?worktree(\s|$)/.test(cmd)) {
      return {
        allow: false,
        reason: `「${p}」只有平台能用（每個工作項目的 worktree 由平台建立與移除）`,
      }
    }
  }
  for (const d of profile.bash.deny) {
    if (containsCommand(cmd, d)) {
      return { allow: false, reason: `「${profile.name}」不能執行「${d}」` }
    }
  }
  if (profile.bash.policy === 'any' && cwd) {
    // 用原本的指令檢查（換行是指令的分隔，不能先壓成空白）
    const c = checkConfinement(cwd, command)
    if (!c.allow) return c
  }
  if (profile.bash.policy === 'allowlist') {
    if (CHAINING.test(cmd)) {
      return { allow: false, reason: '只能執行單一指令，不能用 ; && | > < ` $( 串接或導向' }
    }
    const ok = profile.bash.allow.some((a) => {
      const p = squash(a)
      return cmd === p || cmd.startsWith(`${p} `)
    })
    if (!ok) {
      return {
        allow: false,
        reason: `「${profile.name}」只能執行：${profile.bash.allow.join('、')}`,
      }
    }
  }
  return { allow: true }
}

/**
 * PreToolUse 時檢查一次工具使用。tools 清單外的工具 SDK 本來就不給（tools 選項），
 * 這裡再擋一次（例如設定改壞、SDK 行為改變時）。
 */
export function checkToolUse(
  profile: ToolProfile,
  cwd: string,
  tool: string,
  rawInput: unknown,
): PolicyDecision {
  const input = (typeof rawInput === 'object' && rawInput !== null ? rawInput : {}) as Record<
    string,
    unknown
  >
  // AskUserQuestion 由 runner 另外攔下（轉成「等使用者」），這裡不處理
  if (tool === 'AskUserQuestion') return { allow: true }
  const builtin = /^[A-Z][A-Za-z]+$/.test(tool)
  if (builtin && !(profile.tools as readonly string[]).includes(tool)) {
    return { allow: false, reason: `「${profile.name}」不能用 ${tool}` }
  }
  if (tool === 'Bash') {
    const cmd = typeof input.command === 'string' ? input.command : ''
    return checkBash(profile, cmd, cwd)
  }
  const p = pathOf(tool, input)
  if (p !== null) {
    const abs = resolveToolPath(cwd, p)
    if (isSecretPath(abs)) return { allow: false, reason: '不能讀寫登入憑證或 Claude 設定' }
    if (WRITE_TOOLS.has(tool)) {
      const rel = relativeToCwd(cwd, abs)
      if (rel === null || rel === '') {
        return { allow: false, reason: `只能寫工作目錄（${toPosix(cwd)}）裡的檔案：${abs}` }
      }
      // #95：.git（git 設定、hooks 跟主線共用）與別的工作項目的 worktree 資料夾，任何部門都不能用寫檔工具改
      const seg = rel.split('/')
      if (seg.includes('.git')) {
        return { allow: false, reason: `不能寫 .git（git 設定與 hooks）：${abs}` }
      }
      if (seg[0] === '.worktrees') {
        return {
          allow: false,
          reason: `不能寫其他工作項目的 worktree（${abs}）：只能寫這次工作的工作目錄（${toPosix(cwd)}）`,
        }
      }
      if (!matchesAny(rel, profile.writePaths)) {
        return {
          allow: false,
          reason:
            profile.writePaths.length === 0
              ? `「${profile.name}」不能寫檔`
              : `「${profile.name}」只能寫：${profile.writePaths.join('、')}（這次是 ${rel}）`,
        }
      }
    }
  } else if (WRITE_TOOLS.has(tool)) {
    return { allow: false, reason: `${tool} 沒有給檔案路徑` }
  }
  if (tool === 'Grep' || tool === 'Glob') {
    const pattern = typeof input.pattern === 'string' ? input.pattern : ''
    if (/\.credentials|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY/.test(pattern)) {
      return { allow: false, reason: '不能搜尋登入憑證或 token' }
    }
  }
  return { allow: true }
}
