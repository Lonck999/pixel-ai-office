import type { CommandResult, CommandRunner } from '../docker/commandRunner.ts'

/**
 * 測試用的假 docker：記錄每次呼叫，並在記憶體裡模擬容器、volume、映像檔。
 * daemonDown = true 時所有指令都像 Docker Desktop 沒開一樣失敗。
 */
export class FakeDocker {
  calls: string[][] = []
  containers = new Map<string, { state: string; args: string[] }>()
  volumes = new Set<string>()
  images = new Set<string>(['pixel-ai-office/company-base:dev'])
  daemonDown = false
  /** docker exec 的呼叫（#70 初始化工作區 git 倉庫） */
  execs: string[][] = []
  /** true = docker exec 一律失敗 */
  execFails = false

  private ok(stdout = ''): CommandResult {
    return { code: 0, stdout, stderr: '' }
  }

  private fail(stderr: string): CommandResult {
    return { code: 1, stdout: '', stderr }
  }

  runner: CommandRunner = async (_command, argsIn) => {
    const args = [...argsIn]
    this.calls.push(args)
    if (this.daemonDown) {
      return this.fail(
        'error during connect: Get "http://%2F%2F.%2Fpipe%2FdockerDesktopLinuxEngine/v1.48/version": open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.',
      )
    }
    const [cmd, sub] = args
    const last = args[args.length - 1] ?? ''
    if (cmd === 'version') return this.ok('28.0.4\n')
    if (cmd === 'image' && sub === 'inspect') {
      return this.images.has(last)
        ? this.ok('sha256:abc\n')
        : this.fail(`Error: No such image: ${last}`)
    }
    if (cmd === 'volume' && sub === 'create') {
      this.volumes.add(last)
      return this.ok(`${last}\n`)
    }
    if (cmd === 'volume' && sub === 'rm') {
      if (!this.volumes.delete(last))
        return this.fail(`Error response from daemon: get ${last}: no such volume`)
      return this.ok(`${last}\n`)
    }
    if (cmd === 'create') {
      const name = args[args.indexOf('--name') + 1] ?? ''
      if (this.containers.has(name)) {
        return this.fail(
          `Error response from daemon: Conflict. The container name "/${name}" is already in use`,
        )
      }
      this.containers.set(name, { state: 'created', args })
      return this.ok('0123456789abcdef\n')
    }
    const target = this.containers.get(last)
    const noSuch = this.fail(`Error response from daemon: No such container: ${last}`)
    if (cmd === 'start') {
      if (!target) return noSuch
      target.state = 'running'
      return this.ok(`${last}\n`)
    }
    if (cmd === 'stop') {
      if (!target) return noSuch
      target.state = 'exited'
      return this.ok(`${last}\n`)
    }
    if (cmd === 'rm') {
      if (!target) return noSuch
      this.containers.delete(last)
      return this.ok(`${last}\n`)
    }
    if (cmd === 'container' && sub === 'inspect') {
      if (!target) return this.fail(`Error: No such object: ${last}`)
      return this.ok(`${target.state}\n`)
    }
    if (cmd === 'exec') {
      // 初始化工作區 git 倉庫（#70）等：容器要存在而且在跑
      const name = args.find((a) => this.containers.has(a)) ?? ''
      const c = this.containers.get(name)
      if (!c) return this.fail(`Error response from daemon: No such container: ${name}`)
      if (c.state !== 'running')
        return this.fail(`Error response from daemon: container ${name} is not running`)
      if (this.execFails) return this.fail('fatal: could not create work tree dir')
      this.execs.push(args)
      return this.ok('created\n')
    }
    return this.fail(`fake docker 不認得：${args.join(' ')}`)
  }
}
