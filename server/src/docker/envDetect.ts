import { COMPANY_ENV_IDS, normalizeEnvs } from '@pixel-ai-office/shared'
import type { CompanyEnvId, EnvDetection } from '@pixel-ai-office/shared'

/**
 * 從倉庫內容看出這個專案需要哪些選用環境（看板 #103，docs/20_容器環境說明.md）。
 * 只看「有哪些檔案」與少數幾個設定檔的內容；不執行任何東西。結果只是建議，使用者開公司時可以改。
 *
 * python：pyproject.toml、requirements*.txt、setup.py、Pipfile
 * cpp：CMakeLists.txt
 * postgres：
 *   - docker-compose／compose 檔裡有 postgres 的 image
 *   - package.json 的相依套件有 pg、postgres、pg-promise（knex＋pg 也是看 pg）
 *   - Prisma 的 schema 用 postgresql
 *   - 進版控的 .env.example（.env.sample、.env.template…）裡 DATABASE_URL 是 postgres://
 *   - Python 的相依套件有 psycopg／asyncpg（requirements*.txt、pyproject.toml）
 */

/** 倉庫的內容：檔案清單（相對路徑，用 /）與讀檔（讀不到回 null） */
export interface RepoFiles {
  list: readonly string[]
  read(path: string): Promise<string | null>
}

/** 不看的資料夾（別人的套件、建置產物） */
const SKIP_DIRS = new Set([
  'node_modules',
  'vendor',
  'third_party',
  'third-party',
  'dist',
  'build',
  'out',
  'target',
  '.venv',
  'venv',
  'site-packages',
  '.git',
  '.tox',
])
/** 只看到這麼深（monorepo 的 packages/api/package.json 是 3 層） */
const MAX_DEPTH = 4
/** 每一種檔案最多讀幾個、每個檔案最多讀多少 */
const MAX_READ_PER_KIND = 12
const MAX_READ_BYTES = 200_000
const MAX_REASONS_PER_ENV = 8

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

function eligible(path: string): boolean {
  const parts = path.split('/')
  if (parts.length > MAX_DEPTH) return false
  return !parts.slice(0, -1).some((p) => SKIP_DIRS.has(p))
}

const PYTHON_FILE = /^(pyproject\.toml|requirements[\w.-]*\.txt|setup\.py|Pipfile)$/
const COMPOSE_FILE = /^(docker-)?compose[\w.-]*\.ya?ml$/
const ENV_EXAMPLE_FILE = /^\.env\.(example|sample|template|dist|defaults)$|^(example|sample)\.env$/
const PG_NPM_PACKAGES = ['pg', 'postgres', 'pg-promise', 'pg-pool', '@types/pg'] as const

/** compose 檔裡有沒有 postgres 的映像檔（postgres、postgis/postgis、bitnami/postgresql、timescale/timescaledb-ha:pg…） */
export function composeUsesPostgres(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*image:\s*["']?([^\s"'#]+)/.exec(line)
    if (!m?.[1]) continue
    const image = m[1].toLowerCase()
    if (/(^|\/)(postgres|postgresql|postgis|timescaledb|pgvector)([:@\-/]|$)/.test(image)) {
      return m[1]
    }
  }
  return null
}

/** package.json 的相依套件裡跟 PostgreSQL 有關的 */
export function packageJsonPostgresDeps(text: string): string[] {
  let data: unknown
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    return []
  }
  if (typeof data !== 'object' || data === null) return []
  const found = new Set<string>()
  for (const key of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    const deps = (data as Record<string, unknown>)[key]
    if (typeof deps !== 'object' || deps === null) continue
    for (const name of PG_NPM_PACKAGES) if (name in deps) found.add(name)
  }
  return [...found]
}

/** Prisma schema 的資料庫是不是 postgresql */
export function prismaUsesPostgres(text: string): boolean {
  return /datasource\s+\w+\s*\{[^}]*provider\s*=\s*"(postgresql|postgres)"/s.test(text)
}

/** .env.example 的 DATABASE_URL（或 *_DATABASE_URL、POSTGRES_URL）是不是 postgres:// */
export function envExampleUsesPostgres(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const m =
      /^\s*(?:export\s+)?([A-Z0-9_]*(?:DATABASE_URL|POSTGRES_URL|PG_URL))\s*=\s*["']?postgres(?:ql)?:\/\//.exec(
        line,
      )
    if (m?.[1]) return m[1]
  }
  return null
}

/** Python 的相依套件裡跟 PostgreSQL 有關的 */
export function pythonPostgresDeps(text: string): string | null {
  const m = /(^|[\s"'[,=(])(psycopg2-binary|psycopg2|psycopg|asyncpg|pg8000)\b/im.exec(text)
  return m?.[2] ?? null
}

export async function detectEnvironments(repo: RepoFiles): Promise<EnvDetection> {
  const reasons: EnvDetection['reasons'] = []
  const count = new Map<CompanyEnvId, number>()
  const add = (env: CompanyEnvId, file: string, reason: string): void => {
    const n = count.get(env) ?? 0
    count.set(env, n + 1)
    if (n < MAX_REASONS_PER_ENV) reasons.push({ env, file: file.slice(0, 500), reason })
  }
  const files = repo.list.filter(eligible).sort((a, b) => a.split('/').length - b.split('/').length)
  const read = async (path: string): Promise<string> =>
    ((await repo.read(path)) ?? '').slice(0, MAX_READ_BYTES)
  const pick = (test: (name: string, path: string) => boolean): string[] =>
    files.filter((p) => test(baseName(p), p)).slice(0, MAX_READ_PER_KIND)

  // python
  for (const p of pick((n) => PYTHON_FILE.test(n))) {
    add('python', p, `有 ${baseName(p)}（Python 專案的設定檔）`)
    if (baseName(p) !== 'setup.py' && baseName(p) !== 'Pipfile') {
      const dep = pythonPostgresDeps(await read(p))
      if (dep) add('postgres', p, `Python 相依套件有 ${dep}`)
    }
  }
  // cpp
  for (const p of pick((n) => n === 'CMakeLists.txt')) add('cpp', p, '有 CMakeLists.txt')
  // postgres
  for (const p of pick((n) => COMPOSE_FILE.test(n))) {
    const image = composeUsesPostgres(await read(p))
    if (image) add('postgres', p, `compose 檔用了 ${image.slice(0, 80)} 映像檔`)
  }
  for (const p of pick((n) => n === 'package.json')) {
    const deps = packageJsonPostgresDeps(await read(p))
    if (deps.length > 0) add('postgres', p, `相依套件有 ${deps.join('、')}`)
  }
  for (const p of pick((n) => n.endsWith('.prisma'))) {
    if (prismaUsesPostgres(await read(p))) add('postgres', p, 'Prisma 的資料庫是 postgresql')
  }
  for (const p of pick((n) => ENV_EXAMPLE_FILE.test(n))) {
    const key = envExampleUsesPostgres(await read(p))
    if (key) add('postgres', p, `${key} 是 postgres:// 開頭`)
  }
  return {
    envs: normalizeEnvs(COMPANY_ENV_IDS.filter((e) => (count.get(e) ?? 0) > 0)),
    reasons,
  }
}
