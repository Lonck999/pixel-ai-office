import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { startRunRequestSchema } from '@pixel-ai-office/shared'
import type { RunnerJob } from '@pixel-ai-office/shared'
import { runCwd } from '../agents/agentRunManager.ts'
import {
  DockerExecLauncher,
  assertNoSecretsInArgs,
  buildChildEnv,
  buildExecArgs,
  containerWorkdir,
  shouldPassOauthToken,
} from '../agents/runnerLauncher.ts'
import type { CommandRunner } from '../docker/commandRunner.ts'

const TOKEN = 'sk-ant-oat01-THIS-IS-A-DUMMY-TEST-VALUE-0000'
const fakeJob = (mode: RunnerJob['mode']): RunnerJob => ({
  v: 1,
  runId: 'r-abc-1',
  mode,
  prompt: '寫說明',
  cwd: '/workspace',
})

const noopRunner: CommandRunner = async () => ({ code: 0, stdout: '', stderr: '' })

/** 假的 spawn：記錄參數與環境變數，回傳一個不會真的執行的子程序 */
function fakeSpawn() {
  const calls: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv }> = []
  const stdinData: string[] = []
  const fn = ((cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
    calls.push({ cmd, args, env: opts.env })
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>
    const stdin = new PassThrough()
    stdin.on('data', (d: Buffer) => stdinData.push(d.toString()))
    Object.assign(child, {
      stdin,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: 1234,
      kill: () => true,
    })
    return child
  }) as unknown as typeof spawn
  return { fn, calls, stdinData }
}

describe('docker exec 參數', () => {
  it('基本形式：-i、工作目錄、容器、runner、--run-id；工作內容不在參數裡', () => {
    const args = buildExecArgs({
      containerName: 'pao-company-acme',
      runId: 'r-abc-1',
      runnerPath: '/opt/agent-runner/dist/main.js',
      workdir: '/workspace',
      passOauthToken: false,
    })
    expect(args).toEqual([
      'exec',
      '-i',
      '--workdir',
      '/workspace',
      'pao-company-acme',
      'node',
      '/opt/agent-runner/dist/main.js',
      '--run-id',
      'r-abc-1',
    ])
  })

  it('要傳 token 時只放名稱 --env CLAUDE_CODE_OAUTH_TOKEN（不帶值）', () => {
    const args = buildExecArgs({
      containerName: 'c',
      runId: 'r-1',
      runnerPath: '/r.js',
      workdir: '/w',
      passOauthToken: true,
    })
    expect(args.slice(4, 6)).toEqual(['--env', 'CLAUDE_CODE_OAUTH_TOKEN'])
    expect(args.join(' ')).not.toContain('=')
  })

  it('擋下奇怪的容器名稱與工作 id（避免參數注入）', () => {
    const base = { runnerPath: '/r.js', workdir: '/w', passOauthToken: false }
    expect(() => buildExecArgs({ ...base, containerName: '--privileged', runId: 'r-1' })).toThrow()
    expect(() => buildExecArgs({ ...base, containerName: 'c', runId: 'r 1; rm -rf /' })).toThrow()
  })

  it('只有 auth=oauth-token-env 且 claude 模式才傳 token', () => {
    expect(shouldPassOauthToken('oauth-token-env', 'claude')).toBe(true)
    expect(shouldPassOauthToken('oauth-token-env', 'fake')).toBe(false)
    expect(shouldPassOauthToken('none', 'claude')).toBe(false)
    expect(shouldPassOauthToken('credentials-file-ro', 'claude')).toBe(false)
  })

  it('子程序環境變數：預設拿掉所有登入機密；需要時只留 OAuth token', () => {
    const base = {
      PATH: '/bin',
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
      ANTHROPIC_API_KEY: 'sk-ant-api-dummy-123456',
      ANTHROPIC_AUTH_TOKEN: 'dummy-auth-123456',
    }
    const none = buildChildEnv(base, { passOauthToken: false })
    expect(none).toEqual({ PATH: '/bin' })
    const pass = buildChildEnv(base, { passOauthToken: true })
    expect(pass).toEqual({ PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: TOKEN })
    // 不改到原本的物件
    expect(base.ANTHROPIC_API_KEY).toBeDefined()
  })

  it('assertNoSecretsInArgs 擋下參數裡的機密值與 NAME=VALUE', () => {
    const env = { CLAUDE_CODE_OAUTH_TOKEN: TOKEN }
    expect(() =>
      assertNoSecretsInArgs(['exec', '--env', 'CLAUDE_CODE_OAUTH_TOKEN'], env),
    ).not.toThrow()
    expect(() =>
      assertNoSecretsInArgs(['exec', '--env', `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`], env),
    ).toThrow()
    expect(() => assertNoSecretsInArgs(['exec', '-e', 'CLAUDE_CODE_OAUTH_TOKEN=x'], {})).toThrow()
    expect(() => assertNoSecretsInArgs(['exec', `--env=ANTHROPIC_API_KEY=abc`], {})).toThrow()
    expect(() => assertNoSecretsInArgs(['exec', 'c', 'echo', TOKEN], env)).toThrow()
  })
})

describe('DockerExecLauncher', () => {
  const baseEnv = { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: TOKEN }

  it('auth=none：fake 工作不傳 token；參數、說明、環境變數都沒有 token；工作從 stdin 送', () => {
    const sp = fakeSpawn()
    const launcher = new DockerExecLauncher({
      dockerBin: 'docker',
      runnerPath: '/opt/agent-runner/dist/main.js',
      workdir: '/workspace',
      auth: 'none',
      run: noopRunner,
      baseEnv,
      spawnFn: sp.fn,
    })
    const h = launcher.launch({
      job: fakeJob('fake'),
      companyId: 'acme',
      containerName: 'pao-company-acme',
    })
    const call = sp.calls[0]!
    expect(call.cmd).toBe('docker')
    // 只帶工作 id（不是機密）；沒有任何 token
    expect(call.args.filter((a) => a === '--env')).toHaveLength(1)
    expect(call.args[call.args.indexOf('--env') + 1]).toMatch(/^PAO_RUN_ID=/)
    expect(call.args).not.toContain('CLAUDE_CODE_OAUTH_TOKEN')
    expect(call.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    expect(JSON.stringify(call)).not.toContain(TOKEN)
    expect(h.description).not.toContain(TOKEN)
    expect(sp.stdinData.join('')).toContain('"prompt":"寫說明"')
    expect(call.args.join(' ')).not.toContain('寫說明')
  })

  it('auth=oauth-token-env＋claude：token 只在 docker CLI 的環境變數，參數只有名稱，說明不含值', () => {
    const sp = fakeSpawn()
    const launcher = new DockerExecLauncher({
      dockerBin: 'docker',
      runnerPath: '/r.js',
      workdir: '/workspace',
      auth: 'oauth-token-env',
      run: noopRunner,
      baseEnv,
      spawnFn: sp.fn,
    })
    const h = launcher.launch({
      job: fakeJob('claude'),
      companyId: 'acme',
      containerName: 'pao-company-acme',
    })
    const call = sp.calls[0]!
    expect(call.args).toContain('CLAUDE_CODE_OAUTH_TOKEN')
    expect(call.args.join(' ')).not.toContain(TOKEN)
    expect(call.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN)
    expect(h.description).not.toContain(TOKEN)
    expect(h.description).toMatch(/值不記錄/)
    expect(sp.stdinData.join('')).not.toContain(TOKEN)
  })

  it('auth=oauth-token-env 但平台沒有設 token → 不啟動，錯誤訊息不含任何值', () => {
    const sp = fakeSpawn()
    const launcher = new DockerExecLauncher({
      dockerBin: 'docker',
      runnerPath: '/r.js',
      workdir: '/workspace',
      auth: 'oauth-token-env',
      run: noopRunner,
      baseEnv: { PATH: '/bin' },
      spawnFn: sp.fn,
    })
    expect(() =>
      launcher.launch({ job: fakeJob('claude'), companyId: 'a', containerName: 'c' }),
    ).toThrow(/沒有 CLAUDE_CODE_OAUTH_TOKEN/)
    expect(sp.calls).toHaveLength(0)
  })

  it('取消：stdin 送 cancel；強制結束時在容器裡 pkill 這件工作', async () => {
    const sp = fakeSpawn()
    const pk: string[][] = []
    const launcher = new DockerExecLauncher({
      dockerBin: 'docker',
      runnerPath: '/r.js',
      workdir: '/workspace',
      auth: 'none',
      run: async (_cmd, args) => {
        pk.push([...args])
        return { code: 0, stdout: '', stderr: '' }
      },
      baseEnv,
      spawnFn: sp.fn,
    })
    const h = launcher.launch({
      job: fakeJob('fake'),
      companyId: 'acme',
      containerName: 'pao-company-acme',
    })
    h.requestCancel()
    expect(sp.stdinData.join('')).toContain('{"type":"cancel"}')
    await h.kill()
    expect(pk[0]).toEqual([
      'exec',
      'pao-company-acme',
      'pkill',
      '-KILL',
      '-f',
      '--',
      '--run-id r-abc-1',
    ])
  })
})

describe('工作目錄（#70 第二次試跑：開發工作項目各自一個 git worktree）', () => {
  it('docker exec --workdir 用這件工作的 cwd；工作區外面、有 .. 的一律退回工作區', () => {
    expect(containerWorkdir('/workspace', '/workspace/.worktrees/wi-1')).toBe(
      '/workspace/.worktrees/wi-1',
    )
    expect(containerWorkdir('/workspace', '/workspace')).toBe('/workspace')
    expect(containerWorkdir('/workspace/', undefined)).toBe('/workspace')
    expect(containerWorkdir('/workspace', '/etc')).toBe('/workspace')
    expect(containerWorkdir('/workspace', '/workspace2/x')).toBe('/workspace')
    expect(containerWorkdir('/workspace', '/workspace/../etc')).toBe('/workspace')
  })

  it('launch 時把 job.cwd 帶進 docker exec', () => {
    const sp = fakeSpawn()
    const launcher = new DockerExecLauncher({
      dockerBin: 'docker',
      runnerPath: '/r.js',
      workdir: '/workspace',
      auth: 'none',
      run: noopRunner,
      baseEnv: { PATH: '/bin' },
      spawnFn: sp.fn,
    })
    launcher.launch({
      job: { ...fakeJob('fake'), cwd: '/workspace/.worktrees/wi-2' },
      companyId: 'acme',
      containerName: 'pao-company-acme',
    })
    const args = sp.calls[0]!.args
    expect(args.slice(0, 4)).toEqual(['exec', '-i', '--workdir', '/workspace/.worktrees/wi-2'])
  })

  it('runCwd：子目錄接在工作區後面（容器用 POSIX 路徑）', () => {
    expect(runCwd('/workspace', null, true)).toBe('/workspace')
    expect(runCwd('/workspace', '.worktrees/wi-1', true)).toBe('/workspace/.worktrees/wi-1')
  })

  it('開始工作的資料：workdir 只能是工作區裡的相對路徑', () => {
    expect(
      startRunRequestSchema.safeParse({ prompt: 'x', workdir: '.worktrees/wi-1' }).success,
    ).toBe(true)
    for (const bad of ['../x', '/etc', '.worktrees/../..', 'a//b', './a']) {
      expect(startRunRequestSchema.safeParse({ prompt: 'x', workdir: bad }).success).toBe(false)
    }
  })
})
