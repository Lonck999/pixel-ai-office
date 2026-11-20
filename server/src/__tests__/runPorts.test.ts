import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RunnerJob } from '@pixel-ai-office/shared'
import { AgentRunManager, PORT_SECTION_TITLE, withPortSection } from '../agents/agentRunManager.ts'
import { EventBus } from '../agents/eventBus.ts'
import { FakeQuotaProvider } from '../agents/quota.ts'
import {
  CONTAINER_CLEANUP_SCRIPT,
  DockerExecLauncher,
  LocalLauncher,
  buildExecArgs,
  descendantPids,
  parseNetstatListeners,
  parseProcessTable,
  runEnv,
} from '../agents/runnerLauncher.ts'
import type { CleanupResult, LaunchSpec, RunnerHandle } from '../agents/runnerLauncher.ts'
import { RuntimeStore } from '../agents/runtimeStore.ts'
import type { CommandRunner } from '../docker/commandRunner.ts'
import { FakeDirectory, FakeLauncher, flush, waitFor } from './fakeAgents.ts'

/**
 * 看板 #98 A4：每次工作一段不重疊的連接埠（PAO_PORT_BASE／PAO_PORT_COUNT／PORT），
 * 工作結束後平台把它留下的程序結束掉。
 */

/** 等到條件成立 */
const eventually = (pred: () => boolean | Promise<boolean>, ms = 3000) =>
  waitFor(async () => {
    if (!(await pred())) throw new Error('條件還沒成立')
  }, ms)

const job = (over: Partial<RunnerJob> = {}): RunnerJob => ({
  v: 1,
  runId: 'r-abc-1',
  mode: 'fake',
  prompt: '寫說明',
  cwd: '/workspace',
  ...over,
})

describe('連接埠區段：環境變數與 docker 參數', () => {
  it('runEnv：工作 id 一定有；有連接埠區段才有 PAO_PORT_BASE／PAO_PORT_COUNT／PORT', () => {
    expect(runEnv(job())).toEqual({ PAO_RUN_ID: 'r-abc-1' })
    expect(runEnv(job({ ports: { base: 20040, count: 20 } }))).toEqual({
      PAO_RUN_ID: 'r-abc-1',
      PAO_PORT_BASE: '20040',
      PAO_PORT_COUNT: '20',
      PORT: '20040',
    })
  })

  it('docker exec 用 --env 名稱=值 帶進容器；名稱或值不合規定就拒絕', () => {
    const args = buildExecArgs({
      containerName: 'pao-company-acme',
      runId: 'r-abc-1',
      runnerPath: '/opt/agent-runner/dist/main.js',
      workdir: '/workspace',
      passOauthToken: false,
      env: runEnv(job({ ports: { base: 20040, count: 20 } })),
    })
    expect(args).toEqual([
      'exec',
      '-i',
      '--workdir',
      '/workspace',
      '--env',
      'PAO_RUN_ID=r-abc-1',
      '--env',
      'PAO_PORT_BASE=20040',
      '--env',
      'PAO_PORT_COUNT=20',
      '--env',
      'PORT=20040',
      'pao-company-acme',
      'node',
      '/opt/agent-runner/dist/main.js',
      '--run-id',
      'r-abc-1',
    ])
    const bad = (env: Record<string, string>) => () =>
      buildExecArgs({
        containerName: 'c',
        runId: 'r-1',
        runnerPath: '/r.js',
        workdir: '/workspace',
        passOauthToken: false,
        env,
      })
    expect(bad({ CLAUDE_CODE_OAUTH_TOKEN: 'x' })).toThrow(/環境變數格式不對/)
    expect(bad({ PAO_PORT_BASE: '1; rm -rf /' })).toThrow(/環境變數格式不對/)
  })

  it('DockerExecLauncher：工作結束後的清理是在容器裡跑 node，找環境變數帶這次工作 id 的程序', async () => {
    const calls: string[][] = []
    const run: CommandRunner = async (_bin, args) => {
      calls.push([...args])
      return { code: 0, stdout: '2\n', stderr: '' }
    }
    const { EventEmitter } = await import('node:events')
    const { PassThrough } = await import('node:stream')
    const spawnFn = (() => {
      const child = new EventEmitter() as InstanceType<typeof EventEmitter> &
        Record<string, unknown>
      Object.assign(child, {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        pid: 1,
        kill: () => true,
      })
      return child
    }) as never
    const launcher = new DockerExecLauncher({
      dockerBin: 'docker',
      runnerPath: '/r.js',
      workdir: '/workspace',
      auth: 'none',
      run,
      baseEnv: { PATH: '/bin' },
      spawnFn,
    })
    const h = launcher.launch({
      job: job({ ports: { base: 20000, count: 20 } }),
      companyId: 'acme',
      containerName: 'pao-company-acme',
    })
    const r = await h.cleanup!()
    expect(r.killed).toBe(2)
    expect(calls).toEqual([
      ['exec', 'pao-company-acme', 'node', '-e', CONTAINER_CLEANUP_SCRIPT, 'r-abc-1'],
    ])
    // 清理的指令本身沒有帶 PAO_RUN_ID（不會把自己結束掉），腳本是合法的 JavaScript
    expect(calls[0]!.join(' ')).not.toContain('--env')
    expect(
      () => new Function('require', 'process', 'console', CONTAINER_CLEANUP_SCRIPT),
    ).not.toThrow()
    expect(CONTAINER_CLEANUP_SCRIPT).toContain("split('\\0')")
  })

  it('parseProcessTable＋descendantPids：只算這次 runner 開出來、而且是工作開始後才建立的程序', () => {
    const rows = parseProcessTable(
      [
        '100 1 5000',
        '200 100 6000',
        '201 200 6100',
        '300 999 6200',
        '400 100 1000',
        '亂碼',
        '',
      ].join('\r\n'),
    )
    expect(rows).toHaveLength(5)
    // 200 是 runner（100）的子程序、201 是孫程序；300 是別人的；400 的父程序 pid 一樣但早就存在（pid 被重複使用）
    expect([...descendantPids(rows, 100, 5000)].sort()).toEqual([200, 201])
    // 別人的程序（就算剛好在這段連接埠上聽）不在裡面
    expect(descendantPids(rows, 100, 5000).has(300)).toBe(false)
  })

  it('parseNetstatListeners：只看這一段連接埠上 LISTENING 的程序', () => {
    const out = [
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1108',
      '  TCP    127.0.0.1:20001        0.0.0.0:0              LISTENING       4321',
      '  TCP    [::]:20019             [::]:0                 LISTENING       5555',
      '  TCP    0.0.0.0:20020          0.0.0.0:0              LISTENING       6666',
      '  TCP    127.0.0.1:20002        127.0.0.1:51234        ESTABLISHED     7777',
    ].join('\r\n')
    expect([...parseNetstatListeners(out, 20000, 20)]).toEqual([
      [20001, 4321],
      [20019, 5555],
    ])
  })

  it('工作內容最後的連接埠說明：寫出區段與環境變數；重新啟動時換成新的，不會疊兩段', () => {
    const a = withPortSection('做這件事', { base: 20000, count: 20 })
    expect(a).toContain(PORT_SECTION_TITLE)
    expect(a).toContain('只能用 20000～20019')
    expect(a).toContain('`PAO_PORT_BASE=20000`')
    expect(a).toContain('做完要自己停掉')
    const b = withPortSection(a, { base: 20040, count: 20 })
    expect(b.split(PORT_SECTION_TITLE)).toHaveLength(2)
    expect(b).toContain('只能用 20040～20059')
    expect(b).not.toContain('20000')
    expect(b.startsWith('做這件事')).toBe(true)
  })
})

/** 可以控制「清理什麼時候做完」的假 launcher */
class CleanupLauncher extends FakeLauncher {
  readonly cleanups: Array<{ runId: string; done: () => void }> = []
  /** true = 清理馬上做完（測試收尾用） */
  auto = false
  override launch(spec: LaunchSpec): RunnerHandle {
    const h = super.launch(spec)
    h.cleanup = () =>
      new Promise<CleanupResult>((resolve) => {
        if (this.auto) return resolve({ killed: 0, note: '' })
        this.cleanups.push({
          runId: spec.job.runId,
          done: () => resolve({ killed: 1, note: '測試' }),
        })
      })
    return h
  }
}

describe('AgentRunManager：同時在跑的工作各分一段不重疊的連接埠', () => {
  let tmp: string
  let manager: AgentRunManager
  let launcher: CleanupLauncher
  let n: number

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'pao-ports-test-'))
    const dir = new FakeDirectory()
    dir.add('alpha')
    launcher = new CleanupLauncher()
    n = 0
    manager = new AgentRunManager({
      directory: dir,
      launcher,
      quota: new FakeQuotaProvider(),
      store: new RuntimeStore(join(tmp, 'data')),
      bus: new EventBus(),
      settings: {
        maxConcurrent: 3,
        quotaPausePercent: 20,
        quotaPollMs: 60_000,
        cancelGraceMs: 200,
        defaultMode: 'fake',
        auth: 'none',
        containerWorkspace: '/workspace',
        ports: { base: 20000, count: 20 },
      },
      newRunId: () => `r-${++n}`,
    })
    await manager.init({ startPolling: false })
  })

  afterEach(async () => {
    launcher.auto = true
    for (const c of launcher.cleanups) c.done()
    await manager.close()
    await rm(tmp, { recursive: true, force: true })
  })

  const AGENTS = [
    { departmentId: 'research', agentId: 'requirement-research' },
    { departmentId: 'research', agentId: 'tech-research' },
    { departmentId: 'development', agentId: 'developer' },
    { departmentId: 'verification', agentId: 'verifier' },
  ]
  const start = (i: number) =>
    manager.startRun({ companyId: 'alpha', ...AGENTS[i]! }, { prompt: `工作 ${i}` })
  const portsOf = (runId: string) => launcher.launched.find((l) => l.job.runId === runId)!.job.ports

  it('3 件同時跑：區段不重疊、寫進 job 與工作內容；結束後要等清理做完才讓給下一件', async () => {
    for (let i = 0; i < 4; i++) await start(i)
    await flush()
    expect(launcher.launched.map((l) => l.job.ports)).toEqual([
      { base: 20000, count: 20 },
      { base: 20020, count: 20 },
      { base: 20040, count: 20 },
    ])
    for (const l of launcher.launched) {
      expect(l.job.prompt).toContain(PORT_SECTION_TITLE)
      expect(l.job.prompt).toContain(`\`PAO_PORT_BASE=${l.job.ports!.base}\``)
    }
    // 工作紀錄裡的工作內容也是啟動時實際送出去的那一份
    expect(manager.getRun('r-2').prompt).toContain('只能用 20020～20039')

    // 第 2 件結束：清理還沒做完，它那一段（20020）不能馬上給排隊的第 4 件
    launcher.handle('r-2').finish('ok')
    await eventually(() => launcher.launched.length === 4)
    expect(portsOf('r-4')).toEqual({ base: 20060, count: 20 })
    expect(launcher.cleanups.map((c) => c.runId)).toEqual(['r-2'])

    // 清理做完之後，那一段才會再被用到
    launcher.cleanups[0]!.done()
    await flush()
    launcher.handle('r-1').finish('ok')
    await flush()
    launcher.cleanups.find((c) => c.runId === 'r-1')!.done()
    await flush()
    await start(0)
    await eventually(() => launcher.launched.length === 5)
    expect(portsOf('r-5')).toEqual({ base: 20000, count: 20 })
    // 名額滿了（3 件）：先讓第 3 件結束；它的清理還沒做完，所以下一件拿到的是已經清完的 20020
    launcher.handle('r-3').finish('ok')
    await flush()
    await start(1)
    await eventually(() => launcher.launched.length === 6)
    expect(portsOf('r-6')).toEqual({ base: 20020, count: 20 })
    // 任何時候同時在跑的區段都不一樣
    const live = launcher.live().map((h) => h.spec.job.ports!.base)
    expect(new Set(live).size).toBe(live.length)
  })
})

describe('LocalLauncher：真的啟動程序，結束後清掉它留下的伺服器', { timeout: 60_000 }, () => {
  let tmp = ''
  afterEach(async () => {
    if (tmp) await rm(tmp, { recursive: true, force: true })
  })

  const freePort = () =>
    new Promise<number>((resolve, reject) => {
      const s = createServer()
      s.once('error', reject)
      s.listen(0, '127.0.0.1', () => {
        const port = (s.address() as { port: number }).port
        s.close(() => resolve(port))
      })
    })
  const canListen = (port: number) =>
    new Promise<boolean>((resolve) => {
      const s = createServer()
      s.once('error', () => resolve(false))
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
    })
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  it('runner 啟動一個聽在 PORT 的伺服器就結束（沒關）→ cleanup 把那個程序結束、連接埠空出來', async () => {
    tmp = await mkdtemp(join(tmpdir(), 'pao-local-launch-'))
    const base = await freePort()
    // 假的 runner：照環境變數 PORT 開一個伺服器（另一個程序），印出它的 pid 與收到的環境變數後自己結束
    const runner = join(tmp, 'runner.cjs')
    await writeFile(
      runner,
      [
        "const { spawn } = require('node:child_process')",
        "const server = \"require('node:net').createServer().listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready'))\"",
        "const child = spawn(process.execPath, ['-e', server], { detached: process.platform === 'win32', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })",
        "child.stdout.once('data', () => {",
        '  console.log(JSON.stringify({ pid: child.pid, base: process.env.PAO_PORT_BASE, count: process.env.PAO_PORT_COUNT, port: process.env.PORT, run: process.env.PAO_RUN_ID }))',
        '  child.unref()',
        '  process.exit(0)',
        '})',
      ].join('\n'),
    )
    const launcher = new LocalLauncher({ runnerPath: runner })
    const h = launcher.launch({
      job: job({ runId: 'r-local-1', ports: { base, count: 20 } }),
      companyId: 'acme',
      containerName: 'unused',
    })
    let out = ''
    h.onStdout((c) => {
      out += c
    })
    const exit = await new Promise<{ code: number | null }>((resolve) => h.onExit(resolve))
    expect(exit.code).toBe(0)
    const info = JSON.parse(out.trim().split(/\r?\n/).at(-1)!) as Record<string, string | number>
    expect(info).toMatchObject({
      base: String(base),
      count: '20',
      port: String(base),
      run: 'r-local-1',
    })
    const pid = Number(info.pid)
    // runner 結束了，它開的伺服器還在
    expect(alive(pid)).toBe(true)
    expect(await canListen(base)).toBe(false)
    const r = await h.cleanup!()
    expect(r.note).not.toBe('')
    await eventually(() => !alive(pid), 10_000)
    await eventually(() => canListen(base), 10_000)
    if (process.platform === 'win32') expect(r.killed).toBe(1)
  })
})
