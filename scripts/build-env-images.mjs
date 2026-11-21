#!/usr/bin/env node
// 事先建公司容器「選用環境」的映像檔（看板 #103，docs/20_容器環境說明.md）。
// 平台第一次有公司用到某一組環境時會自己建；先建好的話，開公司就不用等。
//
//   npm run docker:build-envs                         python、postgres、cpp 各建一個
//   npm run docker:build-envs -- python+postgres      只建這一組（用 + 把環境接起來）
//   npm run docker:build-envs -- python cpp python+postgres+cpp
//
// 基礎映像檔要先有（npm run docker:build-image）。映像檔名稱用 PAO_DOCKER_IMAGE（預設 pixel-ai-office/company-base:dev），
// 變體的標籤是「<基礎映像檔>-python-postgres」這種寫法——跟伺服器用的是同一個函式（shared 的 envImageBuildArgs）。
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  COMPANY_ENV_IDS,
  envImageBuildArgs,
  envImageTag,
  envSetName,
  normalizeEnvs,
} from '@pixel-ai-office/shared'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const bin = process.env.PAO_DOCKER_BIN?.trim() || 'docker'
const baseImage = process.env.PAO_DOCKER_IMAGE?.trim() || 'pixel-ai-office/company-base:dev'
const contextDir = resolve(root, process.env.PAO_DOCKER_ENV_DIR?.trim() || 'docker/company-env')

const args = process.argv.slice(2)
const sets = (args.length > 0 ? args : COMPANY_ENV_IDS.map((e) => e)).map((a) => {
  const parts = a.split(/[+,]/).filter((x) => x !== '')
  const bad = parts.filter((x) => !COMPANY_ENV_IDS.includes(x))
  if (bad.length > 0 || parts.length === 0) {
    console.error(`不認得的環境「${a}」：只能用 ${COMPANY_ENV_IDS.join('、')}，多個用 + 接起來`)
    process.exit(2)
  }
  return normalizeEnvs(parts)
})

const inspect = spawnSync(bin, ['image', 'inspect', '--format', '{{.Id}}', baseImage], {
  encoding: 'utf8',
})
if (inspect.status !== 0) {
  console.error(
    `找不到基礎映像檔「${baseImage}」（或連不到 Docker）。請先執行 npm run docker:build-image。\n${inspect.stderr ?? ''}`,
  )
  process.exit(1)
}
const baseImageId = inspect.stdout.trim()

const results = []
for (const envs of sets) {
  const tag = envImageTag(baseImage, envs)
  console.log(`\n=== 建「${envSetName(envs)}」：${tag} ===`)
  const start = Date.now()
  const r = spawnSync(bin, envImageBuildArgs({ baseImage, baseImageId, envs, contextDir }), {
    stdio: 'inherit',
  })
  const seconds = Math.round((Date.now() - start) / 1000)
  if (r.status !== 0) {
    console.error(
      `\n「${envSetName(envs)}」的映像檔（${tag}）建不起來（${seconds} 秒，結束代碼 ${r.status}）。上面是 docker 的訊息。`,
    )
    process.exit(1)
  }
  const size = spawnSync(bin, ['image', 'inspect', '--format', '{{.Size}}', tag], {
    encoding: 'utf8',
  })
  results.push({ tag, seconds, mb: Math.round(Number(size.stdout.trim()) / 1e6) })
}
console.log('\n建好了：')
for (const r of results) console.log(`- ${r.tag}（${r.seconds} 秒，${r.mb} MB）`)
