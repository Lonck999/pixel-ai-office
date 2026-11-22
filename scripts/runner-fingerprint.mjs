// 映像檔裡的 agent runner 是哪一版：agent-runner/dist 與 shared/dist（映像檔複製進去的那些檔）的內容指紋。
// 建基礎映像檔時記在標籤上（scripts/build-base-image.mjs）；平台啟動時算一次現在的，跟映像檔上的比
// （server/src/docker/imageFreshness.ts——同一個算法，測試會比兩邊算出來的一不一樣）。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** 算進指紋的資料夾（相對專案根目錄）；只算 .js（.d.ts、.map 不影響執行）、不算 __tests__ */
export const RUNNER_FINGERPRINT_DIRS = ['agent-runner/dist', 'shared/dist']
/** 另外算進去的檔案（相依套件改了也要重建） */
export const RUNNER_FINGERPRINT_FILES = ['agent-runner/package.json', 'shared/package.json']

function walk(root, rel, out) {
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const child = `${rel}/${e.name}`
    if (e.isDirectory()) {
      if (e.name !== '__tests__') walk(root, child, out)
    } else if (e.isFile() && e.name.endsWith('.js')) out.push(child)
  }
}

/** 指紋（16 個十六進位字元）；dist 還沒建（資料夾不在或沒有任何 .js）回 null */
export function runnerFingerprint(root) {
  const files = []
  for (const dir of RUNNER_FINGERPRINT_DIRS) {
    if (!existsSync(join(root, dir))) return null
    const before = files.length
    walk(root, dir, files)
    if (files.length === before) return null
  }
  for (const f of RUNNER_FINGERPRINT_FILES) if (existsSync(join(root, f))) files.push(f)
  files.sort()
  const hash = createHash('sha256')
  for (const f of files) {
    hash.update(f)
    hash.update('\0')
    // 換行不同（CRLF／LF）不算不同
    hash.update(readFileSync(join(root, f), 'utf8').replace(/\r\n/g, '\n'))
    hash.update('\0')
  }
  return hash.digest('hex').slice(0, 16)
}
