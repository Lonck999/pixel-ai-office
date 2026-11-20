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
