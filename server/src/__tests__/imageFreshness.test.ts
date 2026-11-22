import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { RUNNER_FINGERPRINT_LABEL } from '@pixel-ai-office/shared'
import { REPO_ROOT } from '../config.ts'
import type { CommandResult, CommandRunner } from '../docker/commandRunner.ts'
import {
  checkImageFreshness,
  describeImageFreshness,
  runnerFingerprint,
} from '../docker/imageFreshness.ts'

/** 假的專案資料夾：只有算指紋會看的檔 */
function fakeRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'pao-fingerprint-'))
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true })
    writeFileSync(join(root, rel), text)
  }
  return root
}

const BASE = {
  'agent-runner/dist/index.js': 'console.log("runner")\n',
  'agent-runner/dist/deliverable.js': 'export const a = 1\n',
  'agent-runner/package.json': '{"name":"runner"}\n',
  'shared/dist/index.js': 'export const s = 1\n',
  'shared/dist/schemas/deliverableDetails.js': 'export const install = "string"\n',
  'shared/package.json': '{"name":"shared"}\n',
}

/** 假的 docker：image inspect 回指定的標籤值（null = 沒有這個映像檔） */
function fakeDocker(label: string | null, calls: string[][] = []): CommandRunner {
  return (_bin, args): Promise<CommandResult> => {
    calls.push([...args])
    if (label === null) {
      return Promise.resolve({ code: 1, stdout: '', stderr: 'Error: No such image: x' })
    }
    return Promise.resolve({ code: 0, stdout: `${label}\n`, stderr: '' })
  }
}

describe('映像檔是不是比程式舊（實跑 2026-11-23：改了 shared 沒重建映像檔，#105 的修正在容器裡沒有生效）', () => {
  it('指紋：內容一樣就一樣；改了 shared 或 agent-runner 的程式、套件設定就不一樣', () => {
    const a = runnerFingerprint(fakeRoot(BASE))
    expect(a).toMatch(/^[0-9a-f]{16}$/)
    expect(runnerFingerprint(fakeRoot(BASE))).toBe(a)
    // 實跑的情況：shared 的交付格式改了（install 可以是 null）
    expect(
      runnerFingerprint(
        fakeRoot({
          ...BASE,
          'shared/dist/schemas/deliverableDetails.js': 'export const install = "string|null"\n',
        }),
      ),
    ).not.toBe(a)
    expect(
      runnerFingerprint(fakeRoot({ ...BASE, 'agent-runner/dist/index.js': 'console.log(2)\n' })),
    ).not.toBe(a)
    expect(
      runnerFingerprint(fakeRoot({ ...BASE, 'agent-runner/package.json': '{"name":"r2"}\n' })),
    ).not.toBe(a)
    expect(
      runnerFingerprint(fakeRoot({ ...BASE, 'shared/dist/extra.js': 'export {}\n' })),
    ).not.toBe(a)
  })

  it('指紋：不影響執行的檔不算（.d.ts、.map、__tests__）；換行 CRLF／LF 不算不同', () => {
    const a = runnerFingerprint(fakeRoot(BASE))
    expect(
      runnerFingerprint(
        fakeRoot({
          ...BASE,
          'shared/dist/index.d.ts': 'export declare const s = 1\n',
          'shared/dist/index.js.map': '{}',
          'shared/dist/__tests__/x.test.js': 'test()\n',
          'agent-runner/dist/__tests__/y.test.js': 'test()\n',
        }),
      ),
    ).toBe(a)
    const crlf = Object.fromEntries(
      Object.entries(BASE).map(([k, v]) => [k, v.replace(/\n/g, '\r\n')]),
    )
    expect(runnerFingerprint(fakeRoot(crlf))).toBe(a)
  })

  it('指紋：dist 還沒建（沒有資料夾、或裡面沒有 .js）回 null', () => {
    expect(runnerFingerprint(fakeRoot({ 'shared/package.json': '{}' }))).toBeNull()
    expect(
      runnerFingerprint(
        fakeRoot({ 'agent-runner/dist/index.js': 'x\n', 'shared/dist/readme.txt': 'x' }),
      ),
    ).toBeNull()
  })

  it('跟建映像檔那支（scripts/runner-fingerprint.mjs）算出來的一樣', async () => {
    const mod = (await import(
      pathToFileURL(join(REPO_ROOT, 'scripts', 'runner-fingerprint.mjs')).href
    )) as { runnerFingerprint: (root: string) => string | null }
    const root = fakeRoot({
      ...BASE,
      'shared/dist/index.d.ts': 'x',
      'shared/dist/__tests__/x.test.js': 'test()\n',
      'shared/dist/schemas/deep/more.js': 'export const m = "中文"\r\n',
    })
    expect(mod.runnerFingerprint(root)).toBe(runnerFingerprint(root))
    expect(mod.runnerFingerprint(root)).not.toBeNull()
    expect(mod.runnerFingerprint(fakeRoot({ 'shared/package.json': '{}' }))).toBeNull()
  })

  it('比映像檔上的標籤：一樣 = fresh；不一樣 = stale（警告，寫怎麼處理）', async () => {
    const root = fakeRoot(BASE)
    const local = runnerFingerprint(root)!
    const calls: string[][] = []
    const fresh = await checkImageFreshness({
      bin: 'docker',
      image: 'img:dev',
      root,
      run: fakeDocker(local, calls),
    })
    expect(fresh).toEqual({ state: 'fresh', fingerprint: local })
    expect(calls).toEqual([
      [
        'image',
        'inspect',
        '--format',
        `{{index .Config.Labels "${RUNNER_FINGERPRINT_LABEL}"}}`,
        'img:dev',
      ],
    ])
    expect(describeImageFreshness(fresh, 'img:dev')).toBeNull()

    const stale = await checkImageFreshness({
      bin: 'docker',
      image: 'img:dev',
      root,
      run: fakeDocker('0123456789abcdef'),
    })
    expect(stale).toEqual({ state: 'stale', local, image: '0123456789abcdef' })
    const note = describeImageFreshness(stale, 'img:dev')!
    expect(note.level).toBe('warn')
    expect(note.message).toContain('img:dev')
    expect(note.message).toContain('比程式舊')
    expect(note.message).toContain('npm run docker:build-image')
    expect(note.message).toContain('換環境')
    expect(note.message).toContain(local)
    expect(note.message).toContain('0123456789abcdef')
  })

  it('映像檔上沒有記（舊的建法）= unlabelled，只提示；沒有映像檔、沒有 dist、docker 失敗 = 不比也不吵', async () => {
    const root = fakeRoot(BASE)
    for (const label of ['', '<no value>']) {
      const f = await checkImageFreshness({
        bin: 'docker',
        image: 'img',
        root,
        run: fakeDocker(label),
      })
      expect(f.state, label).toBe('unlabelled')
      const note = describeImageFreshness(f, 'img')!
      expect(note.level).toBe('info')
      expect(note.message).toContain('npm run docker:build-image')
    }
    const noImage = await checkImageFreshness({
      bin: 'docker',
      image: 'img',
      root,
      run: fakeDocker(null),
    })
    expect(noImage).toEqual({ state: 'unknown', reason: 'no-image' })
    expect(describeImageFreshness(noImage, 'img')).toBeNull()

    const broken: CommandRunner = () =>
      Promise.resolve({ code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' })
    expect(await checkImageFreshness({ bin: 'docker', image: 'img', root, run: broken })).toEqual({
      state: 'unknown',
      reason: 'docker-error',
    })

    // 沒有建好的 dist：不去問 docker
    const calls: string[][] = []
    const noDist = await checkImageFreshness({
      bin: 'docker',
      image: 'img',
      root: fakeRoot({ 'shared/package.json': '{}' }),
      run: fakeDocker('abc', calls),
    })
    expect(noDist).toEqual({ state: 'unknown', reason: 'no-dist' })
    expect(calls).toEqual([])
  })
})
