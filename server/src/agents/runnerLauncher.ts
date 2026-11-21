import { execFile, spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  PG_DROP_RUN_COMMAND,
  PG_RUN_DATABASE_PATTERN,
  pgDatabaseUrl,
} from '@pixel-ai-office/shared'
import type { RunnerJob } from '@pixel-ai-office/shared'
import type { ClaudeAuthMode } from '../config.ts'
import type { CommandRunner } from '../docker/commandRunner.ts'

/**
 * 啟動 agent-runner 的方式。
 * - DockerExecLauncher：在公司容器裡 `docker exec -i`（正式做法）
 * - LocalLauncher：在主機上直接跑（只能 fake；沒開 Docker 時開發用）
 * 測試用假的 launcher，不需要真的開程序。
 */

/**
 * 這些環境變數是登入機密：除非 auth=oauth-token-env 且是 claude 模式，否則一律不傳給子程序。
 * #100：GitHub 的 token（gh／git 用的）也在裡面——推回 GitHub 只在平台（主機）做，agent 與公司容器拿不到
 */
export const SECRET_ENV_NAMES = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
] as const
/** 會讓子程序用到主機 git 憑證的環境變數（不是 token 本身，但一樣不傳給 agent 的程序） */
export const GIT_CREDENTIAL_ENV_NAMES = [
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'SSH_AUTH_SOCK',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GCM_INTERACTIVE',
] as const
export const OAUTH_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN'

/** 一次工作可以用的連接埠區段有幾個（PAO_PORT_COUNT） */
export const RUN_PORT_COUNT = 20

/**
 * 給這次工作的環境變數（都不是機密）：PAO_RUN_ID（平台用它找這次工作留下的程序）、
 * PAO_PORT_BASE／PAO_PORT_COUNT（這次工作可以用的連接埠區段）、PORT（= 區段的第一個）
 */
export function runEnv(
  job: RunnerJob,
  database?: { name: string; url: string },
): Record<string, string> {
  const env: Record<string, string> = { PAO_RUN_ID: job.runId }
  if (database) {
    env.PAO_PG_DATABASE = database.name
    env.PAO_DATABASE_URL = database.url
  }
  if (job.ports) {
    env.PAO_PORT_BASE = String(job.ports.base)
    env.PAO_PORT_COUNT = String(job.ports.count)
    env.PORT = String(job.ports.base)
  }
  return env
}

/** 工作結束後清掉它留下的程序的結果 */
export interface CleanupResult {
  /** 被結束的程序數（不知道就 null） */
  killed: number | null
  /** 怎麼清的、或為什麼沒清（給紀錄看） */
  note: string
}

/**
 * 在公司容器裡找出環境變數有 PAO_RUN_ID=<這次工作> 的程序並結束（node -e 跑；容器裡一定有 node）。
 * 子程序會繼承環境變數，所以 agent 用 Bash 啟動後忘了關的伺服器、背景程序（含 nohup／setsid 的）都找得到；
 * 自己把環境變數清掉的程序找不到
 */
export const CONTAINER_CLEANUP_SCRIPT = [
  "const fs=require('fs');const id='PAO_RUN_ID='+process.argv[1];let n=0;",
  "for(const p of fs.readdirSync('/proc')){if(!/^[0-9]+$/.test(p)||Number(p)===process.pid)continue;",
  "try{if(fs.readFileSync('/proc/'+p+'/environ','utf8').split('\\0').includes(id)){process.kill(Number(p),'SIGKILL');n++}}catch{}}",
  'console.log(n)',
].join('')

/** netstat -ano 的輸出裡，在 [base, base+count) 這段連接埠上聽的程序（Windows；連接埠 → PID） */
export function parseNetstatListeners(
  out: string,
  base: number,
  count: number,
): Map<number, number> {
  const found = new Map<number, number>()
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*TCP\s+\S*:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line)
    if (!m) continue
    const port = Number(m[1])
    const pid = Number(m[2])
    if (port >= base && port < base + count && pid > 0) found.set(port, pid)
  }
  return found
}

/** 列出 Windows 上每個程序的「pid 父程序 pid 建立時間（UTC 毫秒）」，一行一個 */
export const WINDOWS_PROCESS_TABLE_ARGS = [
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }",
]

export interface ProcessRow {
  pid: number
  ppid: number
  createdAt: number
}

/** 解析 WINDOWS_PROCESS_TABLE_ARGS 的輸出；看不懂的行跳過 */
export function parseProcessTable(out: string): ProcessRow[] {
  const rows: ProcessRow[] = []
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line)
    if (!m) continue
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), createdAt: Number(m[3]) })
  }
  return rows
}

/**
 * rootPid 開出來的所有程序（子、孫…），不含 rootPid 自己。
 * 只算建立時間不早於 since 的程序：早於它的一定不是這次工作開的（父程序的 pid 被重複使用）。
 */
export function descendantPids(
  rows: readonly ProcessRow[],
  rootPid: number,
  since: number,
): Set<number> {
  const out = new Set<number>()
  const queue = [rootPid]
  while (queue.length > 0) {
    const parent = queue.pop()!
    for (const r of rows) {
      if (r.ppid !== parent || r.pid === rootPid || out.has(r.pid)) continue
      if (r.createdAt < since) continue
      out.add(r.pid)
      queue.push(r.pid)
    }
  }
  return out
}

function execText(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(bin, args, { windowsHide: true, timeout: 20_000 }, (_err, stdout) =>
      resolve(String(stdout ?? '')),
    )
  })
}

export interface LaunchSpec {
  job: RunnerJob
  companyId: string
  /** docker：容器名稱 */
  containerName: string
  /**
   * #103：這家公司有 PostgreSQL 時，這次工作自己的資料庫（名稱與連線網址，都不是機密）。
   * 放進環境變數 PAO_PG_DATABASE／PAO_DATABASE_URL；工作結束後平台把這個名稱（與它加底線開頭的）的資料庫刪掉
   */
  database?: { name: string; url: string }
}

export interface RunnerHandle {
  /** stdout 一段段的文字（UTF-8） */
  onStdout(cb: (chunk: string) => void): void
  onStderr(cb: (chunk: string) => void): void
  /** 程序結束（code=null 表示被訊號結束；spawn 失敗時 error 有值） */
  onExit(cb: (info: { code: number | null; error: string | null }) => void): void
  /** 請 runner 自己優雅結束（stdin 送 cancel） */
  requestCancel(): void
  /** 強制結束 */
  kill(): Promise<void>
  /** runner 結束後：把這次工作留下的程序（忘了關的伺服器等）結束掉。沒有實作 = 不清 */
  cleanup?(): Promise<CleanupResult>
  /** 給紀錄看的啟動說明（不含任何機密） */
  readonly description: string
}

/** 清理某件工作留下的東西時需要的資料（平台重新啟動後，原本的 RunnerHandle 已經不在了） */
export interface LeftoverSpec {
  runId: string
  containerName: string
  database?: { name: string; url: string }
}

export interface RunnerLauncher {
  readonly kind: 'docker' | 'local' | 'fake'
  launch(spec: LaunchSpec): RunnerHandle
  /**
   * 平台被直接砍掉（沒有走 close）後重新啟動：上次跑到一半的工作重新排隊之前，
   * 把那件工作在容器裡留下的程序（runner、agent 起的伺服器）與它的資料庫清掉，
   * 免得重跑的那一次（同一個工作 id、同一個資料庫名稱）撞到上一次的。沒有實作 = 不清
   */
  cleanupLeftovers?(spec: LeftoverSpec): Promise<CleanupResult>
}

/** #103：工作結束後，在容器裡刪掉這次工作的資料庫（`pao-pg-drop-run <名稱>`）的 docker 參數 */
export function buildDropRunDatabaseArgs(spec: {
  containerName: string
  database?: { name: string }
}): string[] {
  const name = spec.database?.name ?? ''
  if (!PG_RUN_DATABASE_PATTERN.test(name)) throw new Error(`資料庫名稱格式不對：${name}`)
  return ['exec', spec.containerName, PG_DROP_RUN_COMMAND, name]
}

export interface ExecArgsOptions {
  containerName: string
  runId: string
  runnerPath: string
  workdir: string
  /** true 時加上 `--env CLAUDE_CODE_OAUTH_TOKEN`（只有名稱，值由 docker 從自己的環境變數讀） */
  passOauthToken: boolean
  /** 給這次工作的環境變數（不是機密：工作 id、連接埠區段）；名稱只能是 PAO_*／PORT，值只能是英數與連字號 */
  env?: Record<string, string>
}

/** 產生 docker exec 參數（純函式；機密值絕不會出現在參數裡） */
export function buildExecArgs(o: ExecArgsOptions): string[] {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(o.containerName)) {
    throw new Error(`容器名稱格式不對：${o.containerName}`)
  }
  if (!/^[a-z0-9-]{1,100}$/.test(o.runId)) throw new Error(`工作 id 格式不對：${o.runId}`)
  const args = ['exec', '-i', '--workdir', o.workdir]
  if (o.passOauthToken) args.push('--env', OAUTH_TOKEN_ENV)
  for (const [k, v] of Object.entries(o.env ?? {})) {
    // PAO_PG_DATABASE／PAO_DATABASE_URL（#103）：只能是平台算出來的那一種寫法（測試用資料庫，沒有密碼）
    const ok =
      k === 'PAO_PG_DATABASE'
        ? PG_RUN_DATABASE_PATTERN.test(v)
        : k === 'PAO_DATABASE_URL'
          ? v.startsWith(pgDatabaseUrl('')) &&
            PG_RUN_DATABASE_PATTERN.test(v.slice(pgDatabaseUrl('').length))
          : /^(PAO_[A-Z_]+|PORT)$/.test(k) && /^[A-Za-z0-9-]{1,100}$/.test(v)
    if (!ok) {
      throw new Error(`工作的環境變數格式不對：${k}`)
    }
    args.push('--env', `${k}=${v}`)
  }
  args.push(o.containerName, 'node', o.runnerPath, '--run-id', o.runId)
  return args
}

/**
 * docker exec 的工作目錄：這件工作的 cwd（例如 /workspace/.worktrees/wi-1，#70 第二次試跑）。
 * 只接受公司工作區本身或它底下的路徑，其他一律用工作區（不讓工作跑到工作區外面）
 */
export function containerWorkdir(workspace: string, cwd: string | undefined): string {
  const base = workspace.replace(/\/+$/, '')
  if (!cwd) return base
  const c = cwd.replace(/\\/g, '/')
  if (c === base) return base
  if (!c.startsWith(`${base}/`)) return base
  if (c.split('/').some((seg) => seg === '..')) return base
  return c
}

/** 要不要把 OAuth token 傳進容器：只有 auth=oauth-token-env 且這件工作是 claude 模式 */
export function shouldPassOauthToken(auth: ClaudeAuthMode, mode: RunnerJob['mode']): boolean {
  return auth === 'oauth-token-env' && mode === 'claude'
}

/** 子程序（docker CLI 或本機 runner）的環境變數：拿掉所有登入機密，必要時只留 OAuth token */
export function buildChildEnv(
  base: NodeJS.ProcessEnv,
  options: { passOauthToken: boolean },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  for (const name of SECRET_ENV_NAMES) {
    if (!(options.passOauthToken && name === OAUTH_TOKEN_ENV)) delete env[name]
  }
  for (const name of GIT_CREDENTIAL_ENV_NAMES) delete env[name]
  for (const name of Object.keys(env)) {
    if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name)) delete env[name]
  }
  return env
}

/**
 * 檢查參數裡沒有任何機密：不能出現機密的值，`--env`／`-e` 也不能用 NAME=VALUE 形式帶機密。
 * 有問題就丟錯（程式寫錯，不可以執行）。
 */
export function assertNoSecretsInArgs(args: readonly string[], env: NodeJS.ProcessEnv): void {
  const secrets = SECRET_ENV_NAMES.map((n) => env[n]).filter(
    (v): v is string => typeof v === 'string' && v.length >= 8,
  )
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? ''
    if (secrets.some((s) => a.includes(s))) throw new Error('參數裡出現登入機密，拒絕執行')
    const isEnvFlag = a === '--env' || a === '-e'
    const value = isEnvFlag ? (args[i + 1] ?? '') : a.startsWith('--env=') ? a.slice(6) : null
    if (
      value !== null &&
      value.includes('=') &&
      SECRET_ENV_NAMES.some((n) => value.startsWith(`${n}=`))
    ) {
      throw new Error('登入機密只能用 --env NAME（不帶值）傳遞')
    }
  }
}

/** 包裝 child_process，變成 RunnerHandle；工作內容寫進 stdin 第一行 */
export function wrapChild(
  child: ChildProcessWithoutNullStreams,
  job: RunnerJob,
  description: string,
  forceKill: () => Promise<void>,
  cleanup?: () => Promise<CleanupResult>,
): RunnerHandle {
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  let exited = false
  const exitCbs: Array<(info: { code: number | null; error: string | null }) => void> = []
  let spawnError: string | null = null
  child.on('error', (err) => {
    spawnError = err.message
    // spawn 失敗不會有 close
    if (child.pid === undefined && !exited) {
      exited = true
      exitCbs.forEach((cb) => cb({ code: null, error: spawnError }))
    }
  })
  child.on('close', (code) => {
    if (exited) return
    exited = true
    exitCbs.forEach((cb) => cb({ code, error: spawnError }))
  })
  child.stdin.on('error', () => {
    // runner 已經結束時寫 stdin 會 EPIPE，不用處理
  })
  child.stdin.write(`${JSON.stringify(job)}\n`)
  return {
    description,
    onStdout: (cb) => child.stdout.on('data', cb),
    onStderr: (cb) => child.stderr.on('data', cb),
    onExit: (cb) => {
      exitCbs.push(cb)
    },
    requestCancel: () => {
      if (!exited && child.stdin.writable) child.stdin.write('{"type":"cancel"}\n')
    },
    kill: async () => {
      if (exited) return
      await forceKill().catch(() => undefined)
      child.kill('SIGKILL')
    },
    ...(cleanup ? { cleanup } : {}),
  }
}

export interface DockerExecLauncherOptions {
  dockerBin: string
  runnerPath: string
  workdir: string
  auth: ClaudeAuthMode
  /** 取消時用來在容器裡 pkill 的指令執行器 */
  run: CommandRunner
  baseEnv?: NodeJS.ProcessEnv
  spawnFn?: typeof spawn
}

export class DockerExecLauncher implements RunnerLauncher {
  readonly kind = 'docker' as const
  private readonly o: DockerExecLauncherOptions

  constructor(options: DockerExecLauncherOptions) {
    this.o = options
  }

  /** 給測試與紀錄用：算出這件工作的 docker 參數與環境變數 */
  prepare(spec: LaunchSpec): { args: string[]; env: NodeJS.ProcessEnv; description: string } {
    const passOauthToken = shouldPassOauthToken(this.o.auth, spec.job.mode)
    const baseEnv = this.o.baseEnv ?? process.env
    if (passOauthToken && !baseEnv[OAUTH_TOKEN_ENV]) {
      throw new Error(
        'PAO_CLAUDE_AUTH=oauth-token-env，但平台的環境變數沒有 CLAUDE_CODE_OAUTH_TOKEN（放在專案根目錄的 .env）',
      )
    }
    const args = buildExecArgs({
      containerName: spec.containerName,
      runId: spec.job.runId,
      runnerPath: this.o.runnerPath,
      workdir: containerWorkdir(this.o.workdir, spec.job.cwd),
      passOauthToken,
      env: runEnv(spec.job, spec.database),
    })
    const env = buildChildEnv(baseEnv, { passOauthToken })
    assertNoSecretsInArgs(args, baseEnv)
    const description = `${this.o.dockerBin} ${args.join(' ')}${
      passOauthToken ? `（${OAUTH_TOKEN_ENV} 以環境變數傳入，值不記錄）` : ''
    }`
    return { args, env, description }
  }

  launch(spec: LaunchSpec): RunnerHandle {
    const { args, env, description } = this.prepare(spec)
    const child = (this.o.spawnFn ?? spawn)(this.o.dockerBin, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    // 主機端的 docker exec 被砍掉時，容器裡的程序不一定會跟著結束，所以另外 pkill
    const forceKill = async () => {
      await this.o.run(this.o.dockerBin, [
        'exec',
        spec.containerName,
        'pkill',
        '-KILL',
        '-f',
        '--',
        `--run-id ${spec.job.runId}`,
      ])
    }
    // runner 結束後：容器裡環境變數帶著這次工作 id 的程序（agent 啟動後沒關的伺服器等）全部結束
    const cleanup = () =>
      this.cleanupLeftovers({
        runId: spec.job.runId,
        containerName: spec.containerName,
        ...(spec.database ? { database: spec.database } : {}),
      })
    return wrapChild(child, spec.job, description, forceKill, cleanup)
  }

  /** 容器裡環境變數帶著這件工作 id 的程序全部結束，再刪這件工作的資料庫（工作結束後、或平台重新啟動後重跑之前） */
  async cleanupLeftovers(spec: LeftoverSpec): Promise<CleanupResult> {
    const r = await this.o.run(this.o.dockerBin, [
      'exec',
      spec.containerName,
      'node',
      '-e',
      CONTAINER_CLEANUP_SCRIPT,
      spec.runId,
    ])
    const n = Number.parseInt(r.stdout.trim(), 10)
    // #103：這次工作留下的資料庫（agent 忘了 dropdb 的）也刪掉——要在程序結束之後，連線才不會擋住
    let dbNote = ''
    if (spec.database) {
      const d = await this.o.run(this.o.dockerBin, buildDropRunDatabaseArgs(spec))
      const dropped = Number.parseInt(d.stdout.trim(), 10)
      dbNote =
        d.code === 0 && Number.isFinite(dropped)
          ? dropped > 0
            ? `；刪掉這次工作留下的資料庫 ${dropped} 個（${spec.database.name}）`
            : ''
          : `；這次工作的資料庫刪不了（${(d.stderr || d.stdout).trim().slice(0, 200)}）`
    }
    return r.code === 0 && Number.isFinite(n)
      ? {
          killed: n,
          note: `容器裡帶 PAO_RUN_ID=${spec.runId} 的程序結束了 ${n} 個${dbNote}`,
        }
      : {
          killed: null,
          note: `清不了（${(r.stderr || r.stdout).trim().slice(0, 200)}）${dbNote}`,
        }
  }
}

export interface LocalLauncherOptions {
  runnerPath: string
  nodeBin?: string
  baseEnv?: NodeJS.ProcessEnv
}

/** 在主機上直接跑 runner（只允許 fake，主機沒有隔離，不能讓真的 agent 在這裡做事） */
export class LocalLauncher implements RunnerLauncher {
  readonly kind = 'local' as const
  private readonly o: LocalLauncherOptions

  constructor(options: LocalLauncherOptions) {
    this.o = options
  }

  launch(spec: LaunchSpec): RunnerHandle {
    if (spec.job.mode !== 'fake') throw new Error('主機上（local）只能跑 fake 模式')
    const node = this.o.nodeBin ?? process.execPath
    const args = [this.o.runnerPath, '--run-id', spec.job.runId]
    const env = {
      ...buildChildEnv(this.o.baseEnv ?? process.env, { passOauthToken: false }),
      ...runEnv(spec.job),
    }
    const win = process.platform === 'win32'
    const ports = spec.job.ports
    // Windows：開始前先記下這段連接埠上原本就在聽的程序（不是這次工作開的，不能動）
    const before =
      win && ports
        ? execText('netstat', ['-ano', '-p', 'TCP']).then((out) =>
            parseNetstatListeners(out, ports.base, ports.count),
          )
        : Promise.resolve(new Map<number, number>())
    // 其他系統：runner 自己一個程序群組，結束後整組結束
    const startedAt = Date.now() - 2000
    const child = spawn(node, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: !win,
    })
    const cleanup = async (): Promise<CleanupResult> => {
      if (!win) {
        if (child.pid === undefined) return { killed: null, note: 'runner 沒有啟動' }
        try {
          process.kill(-child.pid, 'SIGKILL')
          return { killed: null, note: `結束 runner 的程序群組（${child.pid}）` }
        } catch {
          return { killed: 0, note: '程序群組裡沒有留下的程序' }
        }
      }
      if (!ports) return { killed: 0, note: '這次工作沒有連接埠區段，不清' }
      const was = await before
      const now = parseNetstatListeners(
        await execText('netstat', ['-ano', '-p', 'TCP']),
        ports.base,
        ports.count,
      )
      // 只結束「這次 runner 開出來的程序」：光看連接埠會誤殺剛好在這段連接埠上聽的別人的程序
      // （主機上跑的其他程式）。Windows 的程序結束後，子程序的 ParentProcessId 不會變，所以從 runner 的
      // pid 往下找得到它留下的程序；建立時間早於 runner 的不算（pid 被重複使用）。
      let mine: Set<number>
      try {
        mine =
          child.pid === undefined
            ? new Set<number>()
            : descendantPids(
                parseProcessTable(await execText('powershell', WINDOWS_PROCESS_TABLE_ARGS)),
                child.pid,
                startedAt,
              )
      } catch {
        return { killed: 0, note: '讀不到程序清單，為了不誤殺別的程序，這次不清' }
      }
      const pids = new Set<number>()
      let skipped = 0
      for (const [port, pid] of now) {
        if (was.get(port) === pid || pid === process.pid) continue
        if (mine.has(pid)) pids.add(pid)
        else skipped += 1
      }
      for (const pid of pids) await execText('taskkill', ['/F', '/T', '/PID', String(pid)])
      return {
        killed: pids.size,
        note:
          `連接埠 ${ports.base}～${ports.base + ports.count - 1} 上這次工作留下的程序結束了 ${pids.size} 個` +
          (skipped > 0 ? `；另有 ${skipped} 個在這段連接埠上聽的程序不是這次工作開的，沒有動` : ''),
      }
    }
    return wrapChild(child, spec.job, `${node} ${args.join(' ')}`, async () => undefined, cleanup)
  }
}
