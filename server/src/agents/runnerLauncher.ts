import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { RunnerJob } from '@pixel-ai-office/shared'
import type { ClaudeAuthMode } from '../config.ts'
import type { CommandRunner } from '../docker/commandRunner.ts'

/**
 * 啟動 agent-runner 的方式。
 * - DockerExecLauncher：在公司容器裡 `docker exec -i`（正式做法）
 * - LocalLauncher：在主機上直接跑（只能 fake；沒開 Docker 時開發用）
 * 測試用假的 launcher，不需要真的開程序。
 */

/** 這些環境變數是登入機密：除非 auth=oauth-token-env 且是 claude 模式，否則一律不傳給子程序 */
export const SECRET_ENV_NAMES = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
] as const
export const OAUTH_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN'

export interface LaunchSpec {
  job: RunnerJob
  companyId: string
  /** docker：容器名稱 */
  containerName: string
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
  /** 給紀錄看的啟動說明（不含任何機密） */
  readonly description: string
}

export interface RunnerLauncher {
  readonly kind: 'docker' | 'local' | 'fake'
  launch(spec: LaunchSpec): RunnerHandle
}

export interface ExecArgsOptions {
  containerName: string
  runId: string
  runnerPath: string
  workdir: string
  /** true 時加上 `--env CLAUDE_CODE_OAUTH_TOKEN`（只有名稱，值由 docker 從自己的環境變數讀） */
  passOauthToken: boolean
}

/** 產生 docker exec 參數（純函式；機密值絕不會出現在參數裡） */
export function buildExecArgs(o: ExecArgsOptions): string[] {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(o.containerName)) {
    throw new Error(`容器名稱格式不對：${o.containerName}`)
  }
  if (!/^[a-z0-9-]{1,100}$/.test(o.runId)) throw new Error(`工作 id 格式不對：${o.runId}`)
  const args = ['exec', '-i', '--workdir', o.workdir]
  if (o.passOauthToken) args.push('--env', OAUTH_TOKEN_ENV)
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
    return wrapChild(child, spec.job, description, forceKill)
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
    const env = buildChildEnv(this.o.baseEnv ?? process.env, { passOauthToken: false })
    const child = spawn(node, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    return wrapChild(child, spec.job, `${node} ${args.join(' ')}`, async () => undefined)
  }
}
