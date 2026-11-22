import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { RUNNER_FINGERPRINT_LABEL } from '@pixel-ai-office/shared'
import type { CommandRunner } from './commandRunner.ts'

/**
 * 映像檔是不是比程式舊。
 *
 * 公司容器裡的 agent runner（含 shared 的交付格式檢查）是建映像檔時複製進去的。程式改了卻沒重建映像檔，
 * 平台送出去的工作說明是新的、容器裡檢查交付的卻是舊的：2026-11-23 實跑時架構師照新的工作說明把
 * `commands.install` 寫成 null（#105），被還是舊版的 runner 以格式不對退回，而且看起來像修正沒有生效。
 *
 * 做法：建基礎映像檔時把 agent-runner/dist、shared/dist 的內容指紋記在標籤上（scripts/build-base-image.mjs）；
 * 平台啟動時算一次現在的，跟映像檔上的比，不一樣就警告。只警告、不擋：平台照樣啟動。
 * 指紋的算法跟 scripts/runner-fingerprint.mjs 一樣（測試會比兩邊）。
 */

const FINGERPRINT_DIRS = ['agent-runner/dist', 'shared/dist'] as const
const FINGERPRINT_FILES = ['agent-runner/package.json', 'shared/package.json'] as const

function walk(root: string, rel: string, out: string[]): void {
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const child = `${rel}/${e.name}`
    if (e.isDirectory()) {
      if (e.name !== '__tests__') walk(root, child, out)
    } else if (e.isFile() && e.name.endsWith('.js')) out.push(child)
  }
}

/** 現在的程式（專案資料夾裡建好的 dist）的指紋；dist 還沒建回 null */
export function runnerFingerprint(root: string): string | null {
  const files: string[] = []
  for (const dir of FINGERPRINT_DIRS) {
    if (!existsSync(join(root, dir))) return null
    const before = files.length
    walk(root, dir, files)
    if (files.length === before) return null
  }
  for (const f of FINGERPRINT_FILES) if (existsSync(join(root, f))) files.push(f)
  files.sort()
  const hash = createHash('sha256')
  for (const f of files) {
    hash.update(f)
    hash.update('\0')
    hash.update(readFileSync(join(root, f), 'utf8').replace(/\r\n/g, '\n'))
    hash.update('\0')
  }
  return hash.digest('hex').slice(0, 16)
}

export type ImageFreshness =
  /** 映像檔裡的跟現在的程式一樣 */
  | { state: 'fresh'; fingerprint: string }
  /** 不一樣：要重建 */
  | { state: 'stale'; local: string; image: string }
  /** 映像檔上沒有記（用舊的方式建的），沒辦法確認 */
  | { state: 'unlabelled'; local: string }
  /** 沒辦法比：沒有這個映像檔、專案資料夾裡沒有建好的 dist、或 docker 指令失敗 */
  | { state: 'unknown'; reason: 'no-image' | 'no-dist' | 'docker-error' }

export async function checkImageFreshness(o: {
  bin: string
  image: string
  /** 專案根目錄（裡面有 agent-runner/dist、shared/dist） */
  root: string
  run: CommandRunner
}): Promise<ImageFreshness> {
  let local: string | null
  try {
    local = runnerFingerprint(o.root)
  } catch {
    local = null
  }
  if (!local) return { state: 'unknown', reason: 'no-dist' }
  const r = await o.run(o.bin, [
    'image',
    'inspect',
    '--format',
    `{{index .Config.Labels "${RUNNER_FINGERPRINT_LABEL}"}}`,
    o.image,
  ])
  if (r.code !== 0) {
    const missing = /no such image|not found|no such object/i.test(r.stderr + r.stdout)
    return { state: 'unknown', reason: missing ? 'no-image' : 'docker-error' }
  }
  const label = r.stdout.trim()
  if (label === '' || label === '<no value>') return { state: 'unlabelled', local }
  return label === local
    ? { state: 'fresh', fingerprint: local }
    : { state: 'stale', local, image: label }
}

/** 要印在後端紀錄的話；不用印（一樣、或沒辦法比）回 null */
export function describeImageFreshness(
  f: ImageFreshness,
  image: string,
): { level: 'warn' | 'info'; message: string } | null {
  if (f.state === 'stale') {
    return {
      level: 'warn',
      message:
        `映像檔「${image}」比程式舊：裡面的 agent runner（含交付格式檢查）是 ${f.image}，現在的程式是 ${f.local}。` +
        'agent 照新的工作說明交出來的東西可能被舊的檢查退回。請執行 npm run docker:build-image 重建；' +
        '已經開著的公司容器還是舊的，重建後在公司清單按「換環境」→ 套用才會換到新的',
    }
  }
  if (f.state === 'unlabelled') {
    return {
      level: 'info',
      message: `映像檔「${image}」沒有記它裡面的 agent runner 是哪一版（用舊的方式建的），沒辦法確認是不是最新；用 npm run docker:build-image 重建一次之後就會檢查`,
    }
  }
  return null
}
