/**
 * 指令只能寫自己的工作目錄（看板 #95）。
 *
 * Bash 政策是 any 的工具權限（開發、資料庫、優化、測試、畫面驗證）以前只擋幾個 git 指令，
 * 技術上還是可以 `cd /workspace` 改主線工作樹或別的工作項目的 worktree（整合試跑第二、三次記下的問題）。
 * 這裡在指令執行前（PreToolUse）做靜態檢查，擋掉看得出來的寫法：
 *
 * - `cd`／`pushd` 到工作目錄以外（主線工作樹、別人的 worktree、家目錄、`cd -`、`cd $變數`）
 * - `git -C <別的路徑>`、`--git-dir`、`--work-tree`、`GIT_DIR`／`GIT_WORK_TREE` 等環境變數
 * - 碰 `.git`（設定、hooks）、改 git 設定（只留 user.name／user.email）、直接改分支指到哪（update-ref 等）
 * - 導向（`>`、`>>`、`2>`、`&>`）與常見寫檔指令（rm、mv、cp、tee、sed -i、touch、mkdir、chmod、ln…）
 *   的目標在工作目錄以外（絕對路徑或 `..` 跳出去）
 * - `bash -c`／`sh -c`／`eval` 裡面的指令一樣檢查；`node -e`／`python -c` 裡提到工作目錄以外的工作區路徑
 *
 * 選擇：**完全不能 cd 出工作目錄**（只有 /tmp 例外）。讀主線工作樹的檔案仍可以用 Read 工具或
 * `cat /workspace/...` 這種唯讀指令（技能庫、文件要讀得到），但不能進去、不能在那裡跑 git。
 *
 * 靜態檢查看不出來的（自己寫的腳本、`node -e` 用算出來的路徑寫檔、變數組出來的路徑）由平台在
 * 每次工作結束後檢查主線工作樹有沒有被動到（server 的 worktreeGuard），所以這裡寧可簡單、寧可多擋。
 *
 * 容器是 Linux，一律用 POSIX 路徑判斷。
 */
import { posix } from 'node:path'

export type ConfineDecision = { allow: true } | { allow: false; reason: string }

type Token =
  | { t: 'word'; v: string; /** 沒有 $變數、`指令` 這種執行時才知道的東西 */ fixed: boolean }
  | { t: 'op'; v: string }

const CONTROL_OPS = new Set(['&&', '||', ';', ';;', '|', '|&', '&', '(', ')', '\n'])
const REDIRECT_OUT = new Set(['>', '>>', '>|', '&>', '&>>'])
const RESERVED = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'while',
  'until',
  'do',
  'done',
  '!',
  '{',
  '}',
  'time',
])
/** 前面可以加的包裝指令（後面才是真正的指令） */
const WRAPPERS = new Set(['sudo', 'command', 'builtin', 'exec', 'nohup', 'nice', 'env', 'xargs'])
/** 所有路徑參數都是寫入目標 */
const WRITE_ALL = new Set([
  'rm',
  'rmdir',
  'touch',
  'mkdir',
  'truncate',
  'tee',
  'mv',
  'shred',
  'unlink',
  'mkfifo',
])
/** 第一個參數是權限／擁有者，其餘是寫入目標 */
const WRITE_SKIP_FIRST = new Set(['chmod', 'chown', 'chgrp'])
/** 最後一個參數（或 -t 的值）是寫入目標 */
const WRITE_LAST = new Set(['cp', 'ln', 'install', 'rsync', 'scp'])
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ash'])
const SCRIPT_EVAL: Record<string, string[]> = {
  node: ['-e', '--eval', '-p', '--print'],
  nodejs: ['-e', '--eval', '-p', '--print'],
  python: ['-c'],
  python3: ['-c'],
  perl: ['-e', '-E'],
  ruby: ['-e'],
  php: ['-r'],
}
/** 可以寫的工作目錄以外的地方（暫存、丟掉輸出） */
const OUTSIDE_OK = [
  /^\/dev\/(null|stdout|stderr|tty|zero)$/,
  /^\/dev\/fd\/\d+$/,
  /^\/tmp(\/|$)/,
  /^\/var\/tmp(\/|$)/,
]
const GIT_ENV =
  /\bGIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG[A-Z_]*|EXEC_PATH|SSH_COMMAND|EXTERNAL_DIFF|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)\b/
const GIT_DIR_FLAGS = /(^|[\s'"=])--(git-dir|work-tree|namespace|exec-path|config-env)\b/
/** `.git`（檔案或資料夾）：`.gitignore`、`.github/`、`repo.git` 不算 */
const DOT_GIT = /(^|[\s'"=/:(<>])\.git([/'"\s;&|)*?[\]]|$)/
const GIT_CONFIG_DENY =
  /^(core\.(worktree|hookspath|bare|fsmonitor|sshcommand|editor|pager)|alias\.)/i
const GIT_CONFIG_WRITE_OK = new Set(['user.name', 'user.email'])

const deny = (reason: string): ConfineDecision => ({ allow: false, reason })
const OK: ConfineDecision = { allow: true }

function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

/** 拿掉 here-document 的內容（`cat > a.txt <<EOF … EOF`），內容不是指令 */
function stripHeredocs(cmd: string): string {
  return cmd.replace(
    /<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g,
    (_m, _q, _d, rest: string) => ` ${rest}`,
  )
}

/** `$( … )` 與反引號裡的指令（不管在不在引號裡都抓出來，另外檢查） */
export function extractSubstitutions(cmd: string): string[] {
  const out: string[] = []
  for (let i = 0; i < cmd.length; i++) {
    if (cmd[i] === '$' && cmd[i + 1] === '(' && cmd[i + 2] !== '(') {
      let depth = 1
      let j = i + 2
      for (; j < cmd.length && depth > 0; j++) {
        if (cmd[j] === '(') depth += 1
        else if (cmd[j] === ')') depth -= 1
      }
      out.push(cmd.slice(i + 2, depth === 0 ? j - 1 : j))
    } else if (cmd[i] === '`') {
      const j = cmd.indexOf('`', i + 1)
      if (j > i) {
        out.push(cmd.slice(i + 1, j))
        i = j
      }
    }
  }
  return out
}

/** 同一串指令裡寫死的變數（`D=/workspace; rm -rf $D/src`） */
function staticAssignments(cmd: string): Map<string, string> {
  const vars = new Map<string, string>()
  const re =
    /(?:^|[;&|\s(])(?:export\s+|local\s+|readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)=("[^"$`\\]*"|'[^']*'|[^\s;&|()$`'"\\]*)/g
  for (const m of cmd.matchAll(re)) {
    const raw = m[2] ?? ''
    vars.set(m[1]!, /^["']/.test(raw) ? raw.slice(1, -1) : raw)
  }
  return vars
}

export function tokenize(cmd: string, vars: ReadonlyMap<string, string> = new Map()): Token[] {
  const out: Token[] = []
  let cur = ''
  let has = false
  let fixed = true
  const push = () => {
    if (has) out.push({ t: 'word', v: cur, fixed })
    cur = ''
    has = false
    fixed = true
  }
  /** 讀 `$名稱`／`${名稱}`：寫死的變數就代入，其他標成「執行時才知道」 */
  const dollar = (i: number): number => {
    const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(cmd.slice(i))
    const name = m?.[1] ?? m?.[2]
    has = true
    if (m && name && vars.has(name)) {
      cur += vars.get(name)
      return i + m[0].length - 1
    }
    fixed = false
    cur += '$'
    return i
  }
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!
    if (ch === '\\') {
      if (cmd[i + 1] === '\n') {
        i += 1
        continue
      }
      cur += cmd[i + 1] ?? ''
      has = true
      i += 1
    } else if (ch === "'") {
      const j = cmd.indexOf("'", i + 1)
      const end = j < 0 ? cmd.length : j
      cur += cmd.slice(i + 1, end)
      has = true
      i = end
    } else if (ch === '"') {
      has = true
      let j = i + 1
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        if (cmd[j] === '\\' && j + 1 < cmd.length) {
          cur += cmd[j + 1]
          j += 1
        } else if (cmd[j] === '$') {
          j = dollar(j)
        } else {
          if (cmd[j] === '`') fixed = false
          cur += cmd[j]
        }
      }
      i = j
    } else if (ch === '$') {
      i = dollar(i)
    } else if (ch === '`') {
      fixed = false
      has = true
      cur += ch
    } else if (ch === '\n' || ch === '\r') {
      push()
      out.push({ t: 'op', v: '\n' })
    } else if (ch === ' ' || ch === '\t') {
      push()
    } else if (ch === '#' && !has) {
      // 註解：到行尾
      const j = cmd.indexOf('\n', i)
      i = j < 0 ? cmd.length : j - 1
    } else if (';&|()<>'.includes(ch)) {
      const rest = cmd.slice(i)
      const m = /^(&>>|&>|&&|\|\||\|&|;;|>>|>\||>&|<<<|<<|<&|[;&|()<>])/.exec(rest)!
      const op = m[1]!
      // `2>`、`1>>` 前面的數字是檔案代號，不是參數
      if ((op.startsWith('>') || op.startsWith('<')) && has && /^\d+$/.test(cur) && fixed) {
        cur = ''
        has = false
      }
      push()
      out.push({ t: 'op', v: op })
      i += op.length - 1
    } else {
      cur += ch
      has = true
    }
  }
  push()
  return out
}

interface Ctx {
  /** 這次工作的工作目錄（絕對路徑） */
  cwd: string
  /** 照 cd 追蹤到的目前目錄 */
  cur: string
  stack: string[]
  depth: number
}

type Resolved = { kind: 'path'; abs: string } | { kind: 'home' } | { kind: 'unknown'; raw: string }

function resolve(ctx: Ctx, w: { v: string; fixed: boolean }): Resolved {
  const v = toPosix(w.v)
  if (/^~/.test(v)) return { kind: 'home' }
  if (!w.fixed) {
    // `$HOME/x`、`$變數` 開頭：不知道在哪；中間有變數但前面是寫死的相對路徑，照寫死的部分算
    if (v.startsWith('$') || v.includes('..')) return { kind: 'unknown', raw: w.v }
  }
  return { kind: 'path', abs: posix.normalize(posix.isAbsolute(v) ? v : posix.join(ctx.cur, v)) }
}

/** 在工作目錄裡（而且不是 .git、不是別人的 worktree 資料夾） */
function inside(cwd: string, abs: string): boolean {
  const c = posix.normalize(toPosix(cwd)).replace(/\/+$/, '')
  if (abs !== c && !abs.startsWith(`${c}/`)) return false
  const rel = abs === c ? '' : abs.slice(c.length + 1)
  const seg = rel.split('/')
  if (seg.includes('.git')) return false
  if (seg[0] === '.worktrees') return false
  return true
}

function writable(cwd: string, abs: string): boolean {
  return inside(cwd, abs) || OUTSIDE_OK.some((re) => re.test(abs))
}

function checkTarget(ctx: Ctx, w: { v: string; fixed: boolean }, what: string): ConfineDecision {
  const r = resolve(ctx, w)
  if (r.kind === 'home') return deny(`${what}不能寫到家目錄（${w.v}）`)
  if (r.kind === 'unknown') {
    return w.v.includes('..')
      ? deny(`${what}的路徑有 .. 而且用了變數，無法確認在工作目錄裡（${w.v}）`)
      : OK
  }
  if (!writable(ctx.cwd, r.abs)) {
    return deny(
      `${what}只能寫自己的工作目錄（${ctx.cwd}）裡的檔案，不能寫 ${r.abs}（主線工作樹與其他工作項目的 worktree 不能動）`,
    )
  }
  return OK
}

/** 選項以外的參數 */
function positionals(args: Token[]): Array<{ v: string; fixed: boolean }> {
  const out: Array<{ v: string; fixed: boolean }> = []
  let literal = false
  for (const a of args) {
    if (a.t !== 'word') continue
    if (!literal && a.v === '--') {
      literal = true
      continue
    }
    if (!literal && a.v.startsWith('-') && a.v.length > 1) continue
    out.push(a)
  }
  return out
}

function optionValue(args: Token[], names: string[]): { v: string; fixed: boolean } | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a.t !== 'word') continue
    for (const n of names) {
      if (a.v === n) {
        const next = args[i + 1]
        if (next?.t === 'word') return next
      } else if (n.startsWith('--') && a.v.startsWith(`${n}=`)) {
        return { v: a.v.slice(n.length + 1), fixed: a.fixed }
      } else if (!n.startsWith('--') && a.v.startsWith(n) && a.v.length > n.length) {
        return { v: a.v.slice(n.length), fixed: a.fixed }
      }
    }
  }
  return null
}

function checkCd(ctx: Ctx, name: string, args: Token[]): ConfineDecision {
  const pos = positionals(args)
  if (name === 'popd') {
    ctx.cur = ctx.stack.pop() ?? ctx.cwd
    return OK
  }
  const target = pos[0]
  const where = `工作目錄（${ctx.cwd}）`
  if (!target) return deny(`不能 ${name} 到${where}以外（沒有寫目錄會到家目錄）`)
  if (target.v === '-') return deny(`不能用 ${name} - 離開${where}`)
  const r = resolve(ctx, target)
  if (r.kind !== 'path' || !target.fixed) {
    return deny(`不能 ${name} 到無法確認的目錄（${target.v}）：只能在${where}裡移動`)
  }
  if (!writable(ctx.cwd, r.abs)) {
    return deny(
      `不能 ${name} 到${where}以外（${r.abs}）：主線工作樹與其他工作項目的 worktree 不能進去；要讀檔請用 Read 或寫完整路徑`,
    )
  }
  if (name === 'pushd') ctx.stack.push(ctx.cur)
  ctx.cur = r.abs
  return OK
}

function checkGit(ctx: Ctx, args: Token[]): ConfineDecision {
  let i = 0
  const word = (k: number) =>
    args[k]?.t === 'word' ? (args[k] as Extract<Token, { t: 'word' }>) : null
  // git 自己的選項（在子指令前面）
  for (; i < args.length; i++) {
    const a = word(i)
    if (!a || !a.v.startsWith('-')) break
    if (a.v === '-C') {
      const p = word(i + 1)
      if (!p) return deny('git -C 沒有寫路徑')
      const r = resolve(ctx, p)
      if (r.kind !== 'path' || !p.fixed || !writable(ctx.cwd, r.abs)) {
        return deny(
          `不能用 git -C 到工作目錄（${ctx.cwd}）以外（${p.v}）：主線工作樹與其他工作項目的 worktree 不能動`,
        )
      }
      i += 1
    } else if (a.v === '-c') {
      const kv = word(i + 1)?.v ?? ''
      if (GIT_CONFIG_DENY.test(kv)) return deny(`不能用 git -c 改「${kv.split('=')[0]}」`)
      i += 1
    } else if (/^--(git-dir|work-tree|namespace|exec-path|config-env)(=|$)/.test(a.v)) {
      return deny(`不能用 git ${a.v.split('=')[0]}（只能在自己的工作目錄用 git）`)
    }
  }
  const sub = word(i)?.v ?? ''
  const rest = args.slice(i + 1)
  const flags = rest.flatMap((a) => (a.t === 'word' && a.v.startsWith('-') ? [a.v] : []))
  const pos = positionals(rest)
  if (sub === 'config') {
    if (flags.some((f) => /^(--global|--system|--file|-f|--worktree|--edit|-e)(=|$)/.test(f))) {
      return deny('不能改全域或其他位置的 git 設定')
    }
    const read =
      flags.some((f) => /^(--get|--get-all|--get-regexp|--list|-l|--show-origin)$/.test(f)) ||
      pos[0]?.v === 'get' ||
      pos[0]?.v === 'list'
    const write = flags.some((f) =>
      /^(--unset|--unset-all|--add|--replace-all|--rename-section|--remove-section)$/.test(f),
    )
    const key = (pos[0]?.v === 'set' ? pos[1]?.v : pos[0]?.v) ?? ''
    const setting = write || (!read && pos.length >= (pos[0]?.v === 'set' ? 3 : 2))
    if (setting && !GIT_CONFIG_WRITE_OK.has(key.toLowerCase())) {
      return deny(
        `不能改 git 設定「${key || '?'}」（worktree 的設定跟主線共用；只能設 user.name／user.email）`,
      )
    }
  } else if (sub === 'update-ref' || sub === 'replace' || sub === 'filter-branch') {
    return deny(`不能用 git ${sub}（直接改分支會動到主線或別人的分支）`)
  } else if (sub === 'symbolic-ref' && pos.length >= 2) {
    return deny('不能用 git symbolic-ref 改 HEAD 指到哪')
  } else if (sub === 'branch') {
    if (
      flags.some((f) => /^(-[a-zA-Z]*[fFdDmMcC][a-zA-Z]*|--force|--delete|--move|--copy)$/.test(f))
    ) {
      return deny('不能刪除、改名或強制移動分支（只能在平台開好的工作分支上 commit）')
    }
  } else if (sub === 'fetch' || sub === 'pull') {
    if (pos.some((p) => p.v.includes(':'))) {
      return deny(`不能用 git ${sub} 的「來源:目的」寫法改別的分支`)
    }
  } else if (sub === 'clone' || sub === 'init') {
    const last = pos.at(-1)
    if (last && (sub === 'init' || pos.length >= 2)) {
      const r = checkTarget(ctx, last, `git ${sub}`)
      if (!r.allow) return r
    }
  }
  return OK
}

function checkSimple(ctx: Ctx, words: Token[]): ConfineDecision {
  let w = words.filter((x): x is Extract<Token, { t: 'word' }> => x.t === 'word')
  // 前面的保留字、變數指定、包裝指令
  for (;;) {
    const first = w[0]
    if (!first) return OK
    if (RESERVED.has(first.v) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(first.v)) {
      w = w.slice(1)
    } else if (WRAPPERS.has(first.v)) {
      w = w.slice(1)
      // 包裝指令自己的選項與 `名稱=值`
      while (w[0] && (w[0].v.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0].v))) {
        w = w.slice(1)
      }
    } else if (first.v === 'timeout') {
      w = w.slice(1)
      while (w[0] && w[0].v.startsWith('-')) w = w.slice(1)
      w = w.slice(1)
    } else break
  }
  const name = posix.basename(toPosix(w[0]!.v))
  const args: Token[] = w.slice(1)
  if (name === 'cd' || name === 'pushd' || name === 'popd') return checkCd(ctx, name, args)
  if (name === 'git') return checkGit(ctx, args)
  if (SHELLS.has(name)) {
    const code = optionValue(args, ['-c'])
    if (code) return confine(ctx.cwd, code.v, ctx.depth + 1, ctx.cur)
    return OK
  }
  if (name === 'eval') {
    return confine(
      ctx.cwd,
      args.map((a) => (a.t === 'word' ? a.v : '')).join(' '),
      ctx.depth + 1,
      ctx.cur,
    )
  }
  const pos = positionals(args)
  const each = (list: Array<{ v: string; fixed: boolean }>): ConfineDecision => {
    for (const p of list) {
      const r = checkTarget(ctx, p, name)
      if (!r.allow) return r
    }
    return OK
  }
  if (name === 'sed' || name === 'perl') {
    const inPlace = args.some(
      (a) => a.t === 'word' && (/^-[a-zA-Z]*i/.test(a.v) || a.v.startsWith('--in-place')),
    )
    if (inPlace) {
      // -e／-f 後面那個參數是腳本，不是檔案；都沒有時第一個參數是腳本
      const files: Array<{ v: string; fixed: boolean }> = []
      let scriptFlag = false
      for (let k = 0; k < args.length; k++) {
        const a = args[k]!
        if (a.t !== 'word') continue
        if (/^(-[a-zA-Z]*[efE]|--expression|--file)$/.test(a.v)) {
          scriptFlag = true
          k += 1
        } else if (!a.v.startsWith('-')) files.push(a)
      }
      return each(scriptFlag ? files : files.slice(1))
    }
  }
  const evalFlags = SCRIPT_EVAL[name]
  if (evalFlags) {
    const code = optionValue(args, evalFlags)
    if (code) return checkInlineCode(ctx, name, code.v)
    return OK
  }
  if (WRITE_ALL.has(name)) return each(pos)
  if (WRITE_SKIP_FIRST.has(name)) {
    // `--reference=檔案` 以外第一個參數是權限或擁有者
    return each(pos.slice(1))
  }
  if (WRITE_LAST.has(name)) {
    const t = optionValue(args, ['-t', '--target-directory'])
    const last = pos.at(-1)
    return each([...(t ? [t] : []), ...(last && !t ? [last] : [])])
  }
  if (name === 'dd') {
    const of = pos.find((p) => p.v.startsWith('of='))
    return of ? checkTarget(ctx, { v: of.v.slice(3), fixed: of.fixed }, 'dd') : OK
  }
  if (name === 'tar' || name === 'unzip' || name === 'make') {
    const d = optionValue(args, name === 'unzip' ? ['-d'] : ['-C', '--directory'])
    return d ? checkTarget(ctx, d, name) : OK
  }
  if (name === 'curl' || name === 'wget') {
    const o = optionValue(
      args,
      name === 'curl'
        ? ['-o', '--output', '--output-dir']
        : ['-O', '-P', '--output-document', '--directory-prefix'],
    )
    return o ? checkTarget(ctx, o, name) : OK
  }
  if (name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'npx') {
    const d = optionValue(args, ['--prefix', '-C', '--dir', '--cwd'])
    return d ? checkTarget(ctx, d, name) : OK
  }
  if (name === 'find') {
    const acts = args.some(
      (a) => a.t === 'word' && /^-(delete|exec|execdir|ok|okdir|fprint|fprintf|fls)$/.test(a.v),
    )
    if (!acts) return OK
    const starts: Array<{ v: string; fixed: boolean }> = []
    for (const a of args) {
      if (a.t !== 'word' || a.v.startsWith('-') || a.v === '(' || a.v === '!') break
      starts.push(a)
    }
    return each(starts)
  }
  if (name === 'patch') {
    const d = optionValue(args, ['-d', '--directory', '-o', '--output'])
    const r = d ? checkTarget(ctx, d, name) : OK
    return r.allow ? each(pos.slice(0, 1)) : r
  }
  return OK
}

/** `node -e`、`python -c` 的程式：提到工作目錄以外的工作區路徑、或用 ../.. 跳出去就擋 */
function checkInlineCode(ctx: Ctx, name: string, code: string): ConfineDecision {
  const c = posix.normalize(toPosix(ctx.cwd)).replace(/\/+$/, '')
  const m = /^(.*)\/\.worktrees\/[^/]+$/.exec(c)
  const root = m?.[1]
  const text = toPosix(code)
  if (root) {
    const esc = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // 工作區根目錄底下、但不是自己這個 worktree 的路徑
    const re = new RegExp(
      `${esc}(?![A-Za-z0-9_.-])(?!/\\.worktrees/${c.slice(root.length + 12).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_.-]))`,
    )
    if (re.test(text)) {
      return deny(
        `${name} 的程式裡提到工作目錄（${c}）以外的工作區路徑：主線工作樹與其他工作項目的 worktree 不能動`,
      )
    }
  }
  if (/\.\.\/\.\./.test(text) || /chdir\(\s*['"]\.\.['"]/.test(text)) {
    return deny(`${name} 的程式裡用 .. 跳出工作目錄（${c}）`)
  }
  if (DOT_GIT.test(text)) return deny(`${name} 的程式不能碰 .git`)
  return OK
}

function confine(cwd: string, command: string, depth: number, cur?: string): ConfineDecision {
  if (depth > 6) return deny('指令巢狀太多層，無法檢查')
  if (GIT_ENV.test(command)) {
    return deny('不能設定 GIT_DIR、GIT_WORK_TREE 這類變數（只能在自己的工作目錄用 git）')
  }
  // `git rev-parse --git-dir` 只是查詢，不算
  if (GIT_DIR_FLAGS.test(command.replace(/\bgit\s+rev-parse\b[^;&|\n]*/g, ' '))) {
    return deny('不能用 --git-dir／--work-tree（只能在自己的工作目錄用 git）')
  }
  if (DOT_GIT.test(command)) {
    return deny('不能碰 .git（git 設定、hooks 與主線共用；請用 git 指令）')
  }
  const text = stripHeredocs(command)
  for (const inner of extractSubstitutions(text)) {
    const r = confine(cwd, inner, depth + 1, cur)
    if (!r.allow) return r
  }
  const base = posix.normalize(toPosix(cwd)).replace(/\/+$/, '') || '/'
  const ctx: Ctx = { cwd: base, cur: cur ?? base, stack: [], depth }
  const tokens = tokenize(text, staticAssignments(text))
  let words: Token[] = []
  const flush = (): ConfineDecision => {
    const r = words.length > 0 ? checkSimple(ctx, words) : OK
    words = []
    return r
  }
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (tok.t === 'word') {
      words.push(tok)
      continue
    }
    if (CONTROL_OPS.has(tok.v)) {
      const r = flush()
      if (!r.allow) return r
      continue
    }
    const next = tokens[i + 1]
    if (REDIRECT_OUT.has(tok.v)) {
      if (next?.t !== 'word') return deny('導向（>）後面沒有寫檔名')
      const r = checkTarget(ctx, next, '導向（>）')
      if (!r.allow) return r
    }
    // 導向的目標不是指令的參數
    if (next?.t === 'word') i += 1
  }
  return flush()
}

/**
 * 檢查一串 Bash 指令有沒有寫到（或進到）工作目錄以外。
 * cwd = 這次工作的工作目錄（工作項目的 worktree，或主線工作樹）。
 */
export function checkConfinement(cwd: string, command: string): ConfineDecision {
  return confine(cwd, command, 0)
}
