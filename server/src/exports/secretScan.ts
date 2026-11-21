import { SECRET_RULES } from '@pixel-ai-office/shared'
import type { SecretFinding, SecretRule } from '@pixel-ai-office/shared'
import type { CommandResult } from '../docker/commandRunner.ts'

/**
 * 匯出前的機密掃描（看板 #93）：掃 main 那個 commit 的內容（zip 會包進去的）與
 * main 往回走得到的全部歷史（bundle 會包進去的）。
 *
 * 只回「哪個檔案、哪條規則」，絕不回比對到的內容（指令一律用 -l／--name-only，內容不會進到平台的記憶體）。
 * 規則是 POSIX 延伸正規表示式（git grep -E 與 git log -G 都吃），寧可多擋：擋錯了使用者還能自己看檔案，
 * 漏掉的話 token 就跟著 zip／bundle 流出去了。
 */

/** 內容規則：名稱 → 正規表示式（ERE） */
export const CONTENT_RULES: ReadonlyArray<{ rule: SecretRule; pattern: string }> = [
  // Claude OAuth token／API key 的開頭
  { rule: 'claude-token', pattern: 'sk-ant-[A-Za-z0-9_-]{16,}' },
  // Telegram bot token：<bot id>:<35 個字>
  { rule: 'telegram-bot-token', pattern: '(^|[^0-9A-Za-z])[0-9]{8,10}:[A-Za-z0-9_-]{35}' },
  { rule: 'private-key', pattern: '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----' },
  // XXX_TOKEN=、XXX_SECRET=、XXX_PASSWORD=、XXX_API_KEY= 後面接 20 個字以上的值
  // （值裡不含「.」，所以 FOO_TOKEN = process.env.BAR 這種寫法不算）
  {
    rule: 'secret-assignment',
    pattern:
      '[A-Z0-9_]*(TOKEN|SECRET|PASSWORD|API_KEY)[A-Z0-9_]*[[:space:]]*=[[:space:]]*["\']?[A-Za-z0-9_+/-]{20,}',
  },
]

const ENV_SAFE_SUFFIXES = new Set(['example', 'sample', 'template'])
const CREDENTIAL_NAMES = new Set([
  '.credentials.json',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
])
const CREDENTIAL_EXTENSIONS = ['.key', '.p12', '.pfx']

/** 檔名規則：.env／.env.xxx（.env.example、.env.sample、.env.template 除外）、常見的憑證與私鑰檔 */
export function pathRule(path: string): SecretRule | null {
  const base = (path.split('/').pop() ?? '').toLowerCase()
  if (base === '.env') return 'env-file'
  if (base.startsWith('.env.')) {
    return ENV_SAFE_SUFFIXES.has(base.slice(5)) ? null : 'env-file'
  }
  if (CREDENTIAL_NAMES.has(base)) return 'credential-file'
  if (CREDENTIAL_EXTENSIONS.some((ext) => base.endsWith(ext) && base.length > ext.length)) {
    return 'credential-file'
  }
  return null
}

/** 在公司工作區跑 git（已經綁好公司與工作目錄） */
export type ScanGit = (args: readonly string[]) => Promise<CommandResult>

export interface SecretScanResult {
  findings: SecretFinding[]
  /** 掃了幾個 commit 的歷史 */
  scannedCommits: number
  rules: SecretRule[]
}

export class SecretScanError extends Error {
  override name = 'SecretScanError'
}

function fail(what: string, r: CommandResult): never {
  // stderr 只會有 git 自己的訊息（用的是 -l／--name-only，不會印出檔案內容）
  throw new SecretScanError(`${what}失敗：${(r.stderr || r.stdout).trim().slice(0, 300)}`)
}

/** 掃 commit 的內容與它的全部歷史；git 指令失敗就丟 SecretScanError（掃不了 = 不能匯出） */
export async function scanForSecrets(git: ScanGit, commit: string): Promise<SecretScanResult> {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new SecretScanError(`commit 格式不對：${commit}`)
  const found = new Map<string, SecretFinding>()
  const add = (f: SecretFinding) => {
    const key = `${f.rule}\0${f.path}`
    const cur = found.get(key)
    // 同一個檔案同一條規則只留一筆；現在的內容（tree）優先
    if (!cur || (cur.where === 'history' && f.where === 'tree')) found.set(key, f)
  }
  const quiet = ['-c', 'core.quotePath=false']

  // 1. main 現在的內容：檔名
  const tree = await git([...quiet, 'ls-tree', '-r', '--name-only', '-z', commit])
  if (tree.code !== 0) fail('列出檔案', tree)
  for (const path of tree.stdout.split('\0')) {
    const rule = path ? pathRule(path) : null
    if (rule) add({ path, rule, where: 'tree', commit: null })
  }

  // 2. main 現在的內容：git grep（-I 跳過二進位檔、-l 只列檔名）。
  //    先所有規則一起掃一次（乾淨的倉庫一次就知道），有找到才每條規則各掃一次，分出是哪條
  const grep = (patterns: readonly string[]) =>
    git([
      ...quiet,
      'grep',
      '-I',
      '-l',
      '-z',
      '-E',
      ...patterns.flatMap((p) => ['-e', p]),
      commit,
      '--',
    ])
  const anyInTree = await grep(CONTENT_RULES.map((r) => r.pattern))
  // 0 = 有找到、1 = 沒找到、其他 = 出錯
  if (anyInTree.code !== 0 && anyInTree.code !== 1) fail('掃描內容', anyInTree)
  for (const { rule, pattern } of anyInTree.code === 0 ? CONTENT_RULES : []) {
    const r = await grep([pattern])
    if (r.code !== 0 && r.code !== 1) fail(`掃描內容（${rule}）`, r)
    if (r.code !== 0) continue
    for (const entry of r.stdout.split('\0')) {
      if (!entry) continue
      // 輸出是「<commit>:<路徑>」
      const path = entry.startsWith(`${commit}:`) ? entry.slice(commit.length + 1) : entry
      add({ path, rule, where: 'tree', commit: null })
    }
  }

  // 3. 歷史：出現過的檔名（main 往回走得到的所有物件）
  const objects = await git([...quiet, 'rev-list', '--objects', commit])
  if (objects.code !== 0) fail('列出歷史物件', objects)
  for (const line of objects.stdout.split('\n')) {
    const sp = line.indexOf(' ')
    if (sp < 0) continue
    const path = line.slice(sp + 1).trim()
    const rule = path ? pathRule(path) : null
    if (rule) add({ path, rule, where: 'history', commit: null })
  }

  // 4. 歷史：哪些 commit 加過或刪過符合規則的那幾行（-G；-m 連合併 commit 自己改的也看）。
  //    一樣先所有規則一起掃一次，有找到才每條規則各掃一次
  const log = (pattern: string) =>
    git([...quiet, 'log', commit, '-m', `-G${pattern}`, '--format=%x01%H', '--name-only'])
  const anyInHistory = await log(CONTENT_RULES.map((r) => `(${r.pattern})`).join('|'))
  if (anyInHistory.code !== 0) fail('掃描歷史', anyInHistory)
  for (const { rule, pattern } of anyInHistory.stdout.trim() ? CONTENT_RULES : []) {
    const r = await log(pattern)
    if (r.code !== 0) fail(`掃描歷史（${rule}）`, r)
    for (const chunk of r.stdout.split('\x01')) {
      const lines = chunk.split('\n').map((l) => l.trim())
      const sha = lines[0] ?? ''
      if (!/^[0-9a-f]{40,64}$/.test(sha)) continue
      for (const path of lines.slice(1)) {
        if (path) add({ path, rule, where: 'history', commit: sha.slice(0, 12) })
      }
    }
  }

  const count = await git(['rev-list', '--count', commit])
  if (count.code !== 0) fail('數 commit', count)
  const order = new Map(SECRET_RULES.map((r, i) => [r, i]))
  const findings = [...found.values()].sort(
    (a, b) =>
      (a.where === b.where ? 0 : a.where === 'tree' ? -1 : 1) ||
      (order.get(a.rule) ?? 0) - (order.get(b.rule) ?? 0) ||
      a.path.localeCompare(b.path),
  )
  return {
    findings,
    scannedCommits: Number(count.stdout.trim()) || 0,
    rules: [...SECRET_RULES],
  }
}

/* ───────── 只掃新的 commit（#100 推回 GitHub 前） ───────── */

/** 內容規則換成 JavaScript 的正規表示式（ERE 的 [[:space:]] 換成 \s，其他寫法兩邊一樣） */
const CONTENT_RULES_JS = CONTENT_RULES.map((r) => ({
  rule: r.rule,
  re: new RegExp(r.pattern.replaceAll('[[:space:]]', '\\s')),
}))

export interface RangeScanResult {
  findings: SecretFinding[]
  /** 掃了幾個 commit */
  scannedCommits: number
}

/**
 * 只掃 base..tip 這段新的 commit：每個 commit **加進去的那幾行**與**新增的檔名**。
 * 匯入進來的舊歷史不掃——別人的專案本來就可能有長得像 token 的測試資料，那不是這個案件加的。
 * 只回檔案路徑、規則、哪個 commit；diff 的內容只在這個函式裡逐行比對，不留、不回傳、不寫進紀錄。
 * git 指令失敗（含 diff 太大讀不完）就丟 SecretScanError（掃不了 = 不能推）。
 */
export async function scanRangeForSecrets(
  git: ScanGit,
  base: string,
  tip: string,
): Promise<RangeScanResult> {
  for (const c of [base, tip]) {
    if (!/^[0-9a-f]{40,64}$/.test(c)) throw new SecretScanError('commit 格式不對')
  }
  const range = `${base}..${tip}`
  const log = await git([
    '-c',
    'core.quotePath=false',
    'log',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '-m',
    '-p',
    '-U0',
    '--no-renames',
    '--format=%x01%H',
    range,
  ])
  if (log.code !== 0) fail('掃描新的 commit', log)
  const found = new Map<string, SecretFinding>()
  const add = (path: string, rule: SecretRule, commit: string) => {
    const key = `${rule}\0${path}`
    if (!found.has(key)) {
      found.set(key, { path, rule, where: 'history', commit: commit.slice(0, 12) })
    }
  }
  let commit = ''
  let path = ''
  let isNew = false
  const commits = new Set<string>()
  for (const line of log.stdout.split('\n')) {
    if (line.startsWith('\x01')) {
      commit = line.slice(1).trim().split(' ')[0] ?? ''
      commits.add(commit)
      path = ''
      continue
    }
    if (line.startsWith('diff --git ')) {
      path = ''
      isNew = false
      continue
    }
    if (line.startsWith('new file mode')) {
      isNew = true
      continue
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim()
      path = p === '/dev/null' ? '' : p.replace(/^b\//, '')
      if (path && isNew) {
        const rule = pathRule(path)
        if (rule) add(path, rule, commit)
      }
      continue
    }
    if (line.startsWith('Binary files ') && isNew) {
      // 新增的二進位檔：沒有 +++ 那一行，檔名在這一行（… and b/<路徑> differ）
      const m = / and b\/(.+) differ$/.exec(line)
      const rule = m?.[1] ? pathRule(m[1]) : null
      if (m?.[1] && rule) add(m[1], rule, commit)
      continue
    }
    if (!path || !line.startsWith('+') || line.startsWith('+++')) continue
    const added = line.slice(1)
    for (const { rule, re } of CONTENT_RULES_JS) {
      if (re.test(added)) add(path, rule, commit)
    }
  }
  const count = await git(['rev-list', '--count', range])
  if (count.code !== 0) fail('數 commit', count)
  const order = new Map(SECRET_RULES.map((r, i) => [r, i]))
  return {
    findings: [...found.values()].sort(
      (a, b) =>
        (order.get(a.rule) ?? 0) - (order.get(b.rule) ?? 0) || a.path.localeCompare(b.path),
    ),
    scannedCommits: Number(count.stdout.trim()) || commits.size,
  }
}
