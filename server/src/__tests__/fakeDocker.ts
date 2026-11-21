import {
  ENV_IMAGE_LABEL_BASE_ID,
  ENV_PROBE_SCRIPT,
  PG_DROP_RUN_COMMAND,
  PG_ENSURE_COMMAND,
} from '@pixel-ai-office/shared'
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
  /** #103：映像檔的 id（沒設就是 sha256:abc）與「從哪個基礎映像檔建的」標籤 */
  imageIds = new Map<string, string>()
  imageBaseIds = new Map<string, string>()
  /** #103：docker build 的呼叫；buildFails = 建不起來（訊息是 buildError） */
  builds: string[][] = []
  buildFails = false
  buildError =
    'E: Unable to locate package postgresql\nERROR: failed to solve: process "/bin/sh -c apt-get install" did not complete successfully: exit code: 100'
  /** #103：容器裡的 pao-pg-ensure、查版本、刪資料庫的呼叫（不算在 execs 裡） */
  pgEnsures: string[][] = []
  pgFails = false
  probes: string[][] = []
  probeOutput =
    'node=v24.22.3\nnpm=11.19.1\ngit=git version 2.39.5\nplaywright=Version 1.65.1\npython3=Python 3.11.2\ng++=12.2.0\nmake=GNU Make 4.3\njq=jq-1.6\nss=ss utility, iproute2-6.1.0\n'
  pgDrops: string[][] = []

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
      if (!this.images.has(last)) return this.fail(`Error: No such image: ${last}`)
      const id = this.imageIds.get(last) ?? 'sha256:abc'
      return args.some((a) => a.includes(ENV_IMAGE_LABEL_BASE_ID))
        ? this.ok(`${id}|${this.imageBaseIds.get(last) ?? '<no value>'}\n`)
        : this.ok(`${id}\n`)
    }
    if (cmd === 'build') {
      this.builds.push(args)
      if (this.buildFails) return { code: 1, stdout: '', stderr: this.buildError }
      const tag = args[args.indexOf('--tag') + 1] ?? ''
      const label = args.find((a) => a.startsWith(`${ENV_IMAGE_LABEL_BASE_ID}=`)) ?? ''
      this.images.add(tag)
      this.imageIds.set(tag, `sha256:built-${this.builds.length}`)
      this.imageBaseIds.set(tag, label.slice(ENV_IMAGE_LABEL_BASE_ID.length + 1))
      return this.ok('')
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
      // {{.Config.Image}}：建立容器時用的映像檔（docker create 的最後一個參數）
      if (args.includes('{{.Config.Image}}')) return this.ok(`${target.args.at(-1) ?? ''}\n`)
      return this.ok(`${target.state}\n`)
    }
    if (cmd === 'exec') {
      // 初始化工作區 git 倉庫（#70）等：容器要存在而且在跑
      const name = args.find((a) => this.containers.has(a)) ?? ''
      const c = this.containers.get(name)
      if (!c) return this.fail(`Error response from daemon: No such container: ${name}`)
      if (c.state !== 'running')
        return this.fail(`Error response from daemon: container ${name} is not running`)
      if (args.includes(PG_ENSURE_COMMAND)) {
        this.pgEnsures.push(args)
        return this.pgFails ? this.fail('PostgreSQL 重建之後還是啟動不了') : this.ok('started\n')
      }
      if (args.includes(ENV_PROBE_SCRIPT)) {
        this.probes.push(args)
        return this.ok(this.probeOutput)
      }
      if (args.includes(PG_DROP_RUN_COMMAND)) {
        this.pgDrops.push(args)
        return this.ok('1\n')
      }
      if (this.execFails) return this.fail('fatal: could not create work tree dir')
      this.execs.push(args)
      return this.ok('created\n')
    }
    return this.fail(`fake docker 不認得：${args.join(' ')}`)
  }
}
