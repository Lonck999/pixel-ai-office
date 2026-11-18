import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DockerSettings } from '../config.ts'
import {
  DockerError,
  DockerManager,
  LABEL_COMPANY,
  MountSecurityError,
  assertSafeMounts,
  parseMountArg,
} from '../docker/dockerManager.ts'
import { FakeDocker } from './fakeDocker.ts'

let tmp: string
let credFile: string
let fake: FakeDocker

function settings(over: Partial<DockerSettings> = {}): DockerSettings {
  return {
    enabled: true,
    bin: 'docker',
    image: 'pixel-ai-office/company-base:dev',
    namePrefix: 'pao',
    credentialsFile: credFile,
    containerHome: '/home/node',
    containerWorkspace: '/workspace',
    ...over,
  }
}

/** 取出所有 --mount 參數 */
function mounts(args: string[]): string[] {
  return args.flatMap((a, i) => (a === '--mount' ? [args[i + 1] ?? ''] : []))
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'pao-docker-test-'))
  // 假的憑證檔（不是真的 ~/.claude/.credentials.json）
  await mkdir(join(tmp, 'home', '.claude'), { recursive: true })
  credFile = join(tmp, 'home', '.claude', '.credentials.json')
  await writeFile(credFile, '{"dummy":true}')
  fake = new FakeDocker()
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('docker create 參數', () => {
  it('容器名稱、標籤、工作區與家目錄 volume', () => {
    const dm = new DockerManager(settings(), fake.runner)
    const args = dm.buildCreateArgs({ companyId: 'acme', workspaceDir: join(tmp, 'ws') })
    expect(args[0]).toBe('create')
    expect(args).toContain('pao-company-acme')
    expect(args).toContain(`${LABEL_COMPANY}=acme`)
    expect(args).toContain('pixel-ai-office.managed=true')
    expect(args[args.length - 1]).toBe('pixel-ai-office/company-base:dev')
    const m = mounts(args).map(parseMountArg)
    expect(m).toContainEqual({
      type: 'bind',
      source: resolve(tmp, 'ws'),
      target: '/workspace',
      readonly: false,
    })
    expect(m).toContainEqual({
      type: 'volume',
      source: 'pao-company-acme-home',
      target: '/home/node',
      readonly: false,
    })
  })

  it('安全規則：碰到 .claude 的掛載只有「單一憑證檔、唯讀」這一個', () => {
    const dm = new DockerManager(settings(), fake.runner)
    const args = dm.buildCreateArgs({ companyId: 'acme', workspaceDir: join(tmp, 'ws') })
    expect(args).not.toContain('-v')
    expect(args).not.toContain('--volume')
    const claude = mounts(args)
      .map(parseMountArg)
      .filter(
        (m) => /[\\/]\.claude([\\/]|$)/.test(m.source) || /[\\/]\.claude([\\/]|$)/.test(m.target),
      )
    expect(claude).toEqual([
      {
        type: 'bind',
        source: resolve(credFile),
        target: '/home/node/.claude/.credentials.json',
        readonly: true,
      },
    ])
    // 沒有任何掛載的來源是 .claude 資料夾本身
    for (const m of mounts(args).map(parseMountArg)) {
      expect(m.source.replace(/[\\/]+$/, '').endsWith('.claude')).toBe(false)
    }
  })

  it('不掛憑證時完全沒有 .claude', () => {
    const dm = new DockerManager(settings({ credentialsFile: null }), fake.runner)
    const args = dm.buildCreateArgs({ companyId: 'acme', workspaceDir: join(tmp, 'ws') })
    expect(args.join(' ')).not.toContain('.claude')
  })

  it('路徑有逗號會被擋（--mount 會解析錯）', () => {
    const dm = new DockerManager(settings(), fake.runner)
    expect(() => dm.buildCreateArgs({ companyId: 'acme', workspaceDir: join(tmp, 'a,b') })).toThrow(
      DockerError,
    )
  })
})

describe('assertSafeMounts', () => {
  const home = resolve('/home/someone')
  const cred = join(home, '.claude', '.credentials.json')

  it('擋下掛整個 ~/.claude 資料夾', () => {
    expect(() =>
      assertSafeMounts(
        [
          'create',
          '--mount',
          `type=bind,source=${join(home, '.claude')},target=/home/node/.claude`,
        ],
        cred,
      ),
    ).toThrow(MountSecurityError)
  })

  it('擋下可寫入的憑證檔', () => {
    expect(() =>
      assertSafeMounts(
        ['--mount', `type=bind,source=${cred},target=/home/node/.claude/.credentials.json`],
        cred,
      ),
    ).toThrow(MountSecurityError)
  })

  it('擋下不是設定指定的檔案', () => {
    const other = join(home, '.claude', 'settings.json')
    expect(() =>
      assertSafeMounts(
        [
          '--mount',
          `type=bind,source=${other},target=/home/node/.claude/.credentials.json,readonly`,
        ],
        cred,
      ),
    ).toThrow(MountSecurityError)
  })

  it('擋下把東西掛到容器的 .claude 資料夾', () => {
    expect(() =>
      assertSafeMounts(
        ['--mount', `type=volume,source=shared-memory,target=/home/node/.claude`],
        cred,
      ),
    ).toThrow(MountSecurityError)
  })

  it('擋下 -v／--volume 寫法', () => {
    expect(() => assertSafeMounts(['-v', `${home}:/home/node`], cred)).toThrow(MountSecurityError)
    expect(() => assertSafeMounts(['--volume=/x:/y'], cred)).toThrow(MountSecurityError)
  })

  it('允許唯讀的單一憑證檔', () => {
    expect(() =>
      assertSafeMounts(
        [
          '--mount',
          `type=bind,source=${cred},target=/home/node/.claude/.credentials.json,readonly`,
        ],
        cred,
      ),
    ).not.toThrow()
  })
})

describe('容器生命週期（假 docker）', () => {
  it('create → start → status → stop → remove', async () => {
    const dm = new DockerManager(settings(), fake.runner)
    expect(await dm.status('acme')).toBe('missing')
    await dm.create({ companyId: 'acme', workspaceDir: join(tmp, 'ws') })
    expect(fake.volumes.has('pao-company-acme-home')).toBe(true)
    expect(await dm.status('acme')).toBe('created')
    await dm.start('acme')
    expect(await dm.status('acme')).toBe('running')
    await dm.stop('acme')
    expect(await dm.status('acme')).toBe('exited')
    await dm.remove('acme')
    expect(await dm.status('acme')).toBe('missing')
    // 預設保留家目錄 volume
    expect(fake.volumes.has('pao-company-acme-home')).toBe(true)
    await dm.remove('acme', { removeVolume: true })
    expect(fake.volumes.size).toBe(0)
  })

  it('真正執行的 create 指令也過了安全檢查', async () => {
    const dm = new DockerManager(settings(), fake.runner)
    await dm.create({ companyId: 'acme', workspaceDir: join(tmp, 'ws') })
    const createCall = fake.calls.find((c) => c[0] === 'create')
    expect(createCall).toBeDefined()
    expect(() => assertSafeMounts(createCall ?? [], credFile)).not.toThrow()
  })

  it('憑證設定成資料夾會被擋', async () => {
    const dm = new DockerManager(
      settings({ credentialsFile: join(tmp, 'home', '.claude') }),
      fake.runner,
    )
    // 參數層就擋（目標檔名對但來源是資料夾 .claude）
    await expect(
      dm.create({ companyId: 'acme', workspaceDir: join(tmp, 'ws') }),
    ).rejects.toBeInstanceOf(MountSecurityError)
    expect(fake.calls.some((c) => c[0] === 'create')).toBe(false)
  })

  it('憑證檔不存在：中文錯誤，不呼叫 docker create', async () => {
    const dm = new DockerManager(settings({ credentialsFile: join(tmp, 'nope.json') }), fake.runner)
    await expect(dm.create({ companyId: 'acme', workspaceDir: join(tmp, 'ws') })).rejects.toThrow(
      /找不到 Claude 憑證檔/,
    )
    expect(fake.calls.some((c) => c[0] === 'create')).toBe(false)
  })

  it('找不到映像檔會提示先建映像檔', async () => {
    fake.images.clear()
    const dm = new DockerManager(settings(), fake.runner)
    await expect(dm.create({ companyId: 'acme', workspaceDir: join(tmp, 'ws') })).rejects.toThrow(
      /npm run docker:build-image/,
    )
  })

  it('Docker Desktop 沒開：中文說明', async () => {
    fake.daemonDown = true
    const dm = new DockerManager(settings(), fake.runner)
    expect(await dm.isAvailable()).toBe(false)
    await expect(dm.status('acme')).rejects.toThrow(/連不到 Docker/)
  })

  it('刪除不存在的容器不算錯', async () => {
    const dm = new DockerManager(settings(), fake.runner)
    await expect(dm.remove('ghost', { removeVolume: true })).resolves.toBeUndefined()
  })

  it('關掉 Docker 時狀態是 disabled，動作會丟錯', async () => {
    const dm = new DockerManager(settings({ enabled: false }), fake.runner)
    expect(await dm.status('acme')).toBe('disabled')
    await expect(dm.start('acme')).rejects.toThrow(/已在設定中關閉/)
    expect(fake.calls).toHaveLength(0)
  })
})
