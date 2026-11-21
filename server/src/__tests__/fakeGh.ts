import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * 測試用的假 gh（一支 node 腳本，PAO_GH_BIN 指到它）：不連任何地方，把每次呼叫記在旁邊的 gh-state.json。
 *   gh pr list --head <分支> … → 印出之前「開過」的 PR 網址（沒有就空的）
 *   gh pr create --repo … --base … --head … --title … --body-file … → 記下來、印出假的 PR 網址
 *   gh api repos/<owner>/<name> --jq .size → 印出 state.repoSizeKb（預設 100）
 * state.failCreate = true 時 pr create 失敗（測「分支推上去了、PR 沒開成」）
 */
export const FAKE_GH_SOURCE = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const stateFile = fileURLToPath(new URL('./gh-state.json', import.meta.url))
const args = process.argv.slice(2)
const s = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {}
s.calls = [...(s.calls ?? []), args]
s.prs = s.prs ?? {}
s.created = s.created ?? []
const get = (flag) => {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : null
}
let out = ''
let code = 0
if (args[0] === 'pr' && args[1] === 'list') {
  out = s.prs[get('--head')] ?? ''
} else if (args[0] === 'pr' && args[1] === 'create') {
  if (s.failCreate) {
    process.stderr.write('fake gh: pull request create failed\\n')
    code = 1
  } else {
    const url = 'https://github.example.invalid/' + get('--repo') + '/pull/' + (s.created.length + 1)
    s.prs[get('--head')] = url
    s.created.push({
      repo: get('--repo'),
      base: get('--base'),
      head: get('--head'),
      title: get('--title'),
      body: readFileSync(get('--body-file'), 'utf8'),
      url,
    })
    out = url
  }
} else if (args[0] === 'api') {
  out = String(s.repoSizeKb ?? 100)
} else {
  process.stderr.write('fake gh: unknown command\\n')
  code = 2
}
writeFileSync(stateFile, JSON.stringify(s, null, 2))
if (out) process.stdout.write(out + '\\n')
process.exit(code)
`

export interface FakeGhState {
  calls?: string[][]
  prs?: Record<string, string>
  created?: Array<{
    repo: string
    base: string
    head: string
    title: string
    body: string
    url: string
  }>
  failCreate?: boolean
  repoSizeKb?: number
}

/** 把假 gh 寫到資料夾裡，回腳本路徑（給 GithubSettings.ghBin）與狀態檔路徑 */
export async function writeFakeGh(dir: string): Promise<{ bin: string; stateFile: string }> {
  const bin = join(dir, 'fake-gh.mjs')
  await writeFile(bin, FAKE_GH_SOURCE, 'utf8')
  return { bin, stateFile: join(dir, 'gh-state.json') }
}
