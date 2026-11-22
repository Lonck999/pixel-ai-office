#!/usr/bin/env node
// 建公司容器的基礎映像檔（npm run docker:build-image 會先建 shared 與 agent-runner 的 dist 再跑這支）。
// 跟以前直接下 docker build 一樣，多做一件事：把「這次放進映像檔的 agent runner 是哪一版」記在映像檔的標籤上，
// 平台啟動時拿來比——程式改了（agent-runner 或 shared）卻沒重建映像檔時會警告（docs/20_容器環境說明.md）。
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RUNNER_FINGERPRINT_LABEL } from '@pixel-ai-office/shared'
import { runnerFingerprint } from './runner-fingerprint.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const bin = process.env.PAO_DOCKER_BIN?.trim() || 'docker'
const image = process.env.PAO_DOCKER_IMAGE?.trim() || 'pixel-ai-office/company-base:dev'

const fingerprint = runnerFingerprint(root)
if (!fingerprint) {
  console.error(
    '找不到 agent-runner/dist 或 shared/dist（還沒建置）。請用 npm run docker:build-image（會先建置再建映像檔）。',
  )
  process.exit(1)
}
console.log(`建基礎映像檔 ${image}（agent runner 版本指紋 ${fingerprint}）`)
const r = spawnSync(
  bin,
  [
    'build',
    '-f',
    'docker/company-base/Dockerfile',
    '-t',
    image,
    '--label',
    `${RUNNER_FINGERPRINT_LABEL}=${fingerprint}`,
    // 其他參數原樣交給 docker build（例如 --build-arg WITH_BROWSER=0）
    ...process.argv.slice(2),
    '.',
  ],
  { cwd: root, stdio: 'inherit' },
)
if (r.error) {
  console.error(`執行 ${bin} 失敗：${String(r.error)}`)
  process.exit(1)
}
if (r.status === 0) {
  console.log(
    '\n建好了。已經開著的公司容器還是用舊的映像檔：要換到新的，在公司清單按「換環境」→ 套用。',
  )
}
process.exit(r.status ?? 1)
