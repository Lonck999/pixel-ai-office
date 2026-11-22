import { z } from 'zod'

/**
 * 公司容器的環境（看板 #103，docs/20_容器環境說明.md）。
 *
 * - 基礎映像檔（每家公司都有）：Node.js、git、bash、Playwright＋Chromium，加上編譯工具（make、g++）、
 *   python3（只夠 node-gyp 編 npm 的原生模組，沒有 pip）、看連接埠的工具（ss、netstat）、jq。
 * - 選用環境（每家公司各自選，可以複選）：python、postgres、cpp。選了哪幾個就用哪一個映像檔變體
 *   （`<基礎映像檔>-python-postgres` 這種標籤），第一次用到才建。
 * - agent 在容器裡不是 root、也沒有 sudo：不能自己安裝系統套件。
 */

/** 選用環境的 id；順序就是映像檔標籤與畫面上的順序 */
export const COMPANY_ENV_IDS = ['python', 'postgres', 'cpp'] as const
export type CompanyEnvId = (typeof COMPANY_ENV_IDS)[number]
export const companyEnvIdSchema = z.enum(COMPANY_ENV_IDS, {
  error: `環境只能是 ${COMPANY_ENV_IDS.join('、')}`,
})

/** 畫面與說明用的名稱 */
export const COMPANY_ENV_INFO: Record<CompanyEnvId, { name: string; summary: string }> = {
  python: {
    name: 'Python',
    summary: 'python3＋pip＋venv＋uv：Python 專案（裝套件要在 venv 裡）',
  },
  postgres: {
    name: 'PostgreSQL',
    summary: '容器裡一個只給測試用的 PostgreSQL（只聽本機、不用密碼，每次工作用自己的資料庫）',
  },
  cpp: {
    name: 'C/C++（CMake）',
    summary: 'cmake＋ninja（g++、make 基礎映像檔就有）',
  },
}

/** 去掉重複、照固定順序排 */
export function normalizeEnvs(envs: readonly string[] | null | undefined): CompanyEnvId[] {
  const set = new Set(envs ?? [])
  return COMPANY_ENV_IDS.filter((e) => set.has(e))
}

/** 環境的名稱（給人看）：沒有選用環境就是「基礎環境」 */
export function envSetName(envs: readonly CompanyEnvId[]): string {
  const list = normalizeEnvs(envs)
  return list.length === 0
    ? '基礎環境'
    : `基礎環境＋${list.map((e) => COMPANY_ENV_INFO[e].name).join('＋')}`
}

/* ───────── 映像檔變體 ───────── */

/** 映像檔的標籤：base 是 `repo:tag`，變體是 `repo:tag-python-postgres`（沒有選用環境就是 base 本身） */
export function envImageTag(baseImage: string, envs: readonly CompanyEnvId[]): string {
  const list = normalizeEnvs(envs)
  if (list.length === 0) return baseImage
  if (baseImage.includes('@')) {
    throw new Error(`基礎映像檔用 digest 指定（${baseImage}）時不能建環境變體，請改用 repo:tag`)
  }
  const slash = baseImage.lastIndexOf('/')
  const hasTag = baseImage.indexOf(':', slash + 1) !== -1
  return `${hasTag ? baseImage : `${baseImage}:latest`}-${list.join('-')}`
}

/** 映像檔變體記在標籤上的資料：是從哪一個基礎映像檔（id）建的、含哪些環境 */
export const ENV_IMAGE_LABEL_BASE_ID = 'pixel-ai-office.env-base-id'
/**
 * 基礎映像檔上的標籤：裡面的 agent runner（agent-runner/dist＋shared/dist）是哪一版（內容指紋）。
 * 建映像檔時記（scripts/build-base-image.mjs），平台啟動時比（server/src/docker/imageFreshness.ts）；
 * 選用環境的變體是以基礎映像檔為底建的，標籤會跟著
 */
export const RUNNER_FINGERPRINT_LABEL = 'pixel-ai-office.runner-fingerprint'
export const ENV_IMAGE_LABEL_ENVS = 'pixel-ai-office.envs'

/**
 * `docker build` 的參數（不含 docker 本身）。伺服器第一次用到時建、`npm run docker:build-envs` 事先建，
 * 兩邊用同一個函式，建出來的東西才會一樣。
 */
export function envImageBuildArgs(o: {
  baseImage: string
  /** 基礎映像檔的 id（docker image inspect）：記在變體的標籤上，基礎映像檔重建後就知道變體過期了 */
  baseImageId: string
  envs: readonly CompanyEnvId[]
  /** docker/company-env 資料夾（Dockerfile 與啟動腳本） */
  contextDir: string
}): string[] {
  const list = normalizeEnvs(o.envs)
  if (list.length === 0) throw new Error('沒有選用環境時不用建變體')
  const has = (e: CompanyEnvId): string => (list.includes(e) ? '1' : '0')
  return [
    'build',
    '--progress=plain',
    '--tag',
    envImageTag(o.baseImage, list),
    '--build-arg',
    `BASE_IMAGE=${o.baseImage}`,
    '--build-arg',
    `WITH_PYTHON=${has('python')}`,
    '--build-arg',
    `WITH_POSTGRES=${has('postgres')}`,
    '--build-arg',
    `WITH_CPP=${has('cpp')}`,
    '--label',
    `${ENV_IMAGE_LABEL_BASE_ID}=${o.baseImageId}`,
    '--label',
    `${ENV_IMAGE_LABEL_ENVS}=${list.join(',')}`,
    o.contextDir,
  ]
}

/* ───────── PostgreSQL（只給測試用） ───────── */

/** 容器裡測試用 PostgreSQL 的連線資料（不是機密：只聽容器自己的 127.0.0.1、不用密碼） */
export const PG_HOST = '127.0.0.1'
export const PG_PORT = 5432
export const PG_USER = 'node'
/** 在容器裡確認資料庫伺服器有在跑（沒有就啟動）的指令 */
export const PG_ENSURE_COMMAND = 'pao-pg-ensure'
/** 在容器裡刪掉一次工作留下的資料庫的指令（參數：那次工作的資料庫名稱） */
export const PG_DROP_RUN_COMMAND = 'pao-pg-drop-run'
/** 每次工作自己的資料庫名稱樣式 */
export const PG_RUN_DATABASE_PATTERN = /^pao_[a-z0-9_]{1,56}$/

/**
 * 一次工作自己的資料庫名稱：`pao_<工作 id>`（工作 id 的連字號換成底線）。
 * 同一個容器最多同時 3 件工作，各用各的資料庫才不會互相蓋掉；要更多個就在後面加 `_名稱`。
 */
export function pgRunDatabase(runId: string): string {
  const slug = runId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 50)
  return `pao_${slug || 'run'}`
}

/** 連到某個資料庫的網址（沒有密碼） */
export function pgDatabaseUrl(database: string): string {
  return `postgresql://${PG_USER}@${PG_HOST}:${PG_PORT}/${database}`
}

/** 公司容器建立時就設好的環境變數（每次 docker exec 都看得到） */
export function containerEnvFor(envs: readonly CompanyEnvId[]): Record<string, string> {
  const list = normalizeEnvs(envs)
  const env: Record<string, string> = { PAO_ENVS: list.length > 0 ? list.join(',') : 'base' }
  if (list.includes('postgres')) {
    env.PGHOST = PG_HOST
    env.PGPORT = String(PG_PORT)
    env.PGUSER = PG_USER
  }
  return env
}

/* ───────── 公司狀態檔裡的環境 ───────── */

/** 平台在容器裡實際查到的版本（工具名稱 → 版本字串） */
export const envProbeSchema = z
  .object({
    at: z.iso.datetime(),
    /** 查的時候容器用的映像檔 */
    image: z.string().max(300),
    tools: z.record(z.string().max(40), z.string().max(120)),
  })
  .strict()
export type EnvProbe = z.infer<typeof envProbeSchema>

/** 匯入時從倉庫內容看出來的環境 */
export const envDetectionSchema = z
  .object({
    envs: z.array(companyEnvIdSchema).max(COMPANY_ENV_IDS.length),
    /** 為什麼：哪個檔案的什麼內容 */
    reasons: z
      .array(
        z
          .object({
            env: companyEnvIdSchema,
            file: z.string().max(500),
            reason: z.string().max(300),
          })
          .strict(),
      )
      .max(60),
  })
  .strict()
export type EnvDetection = z.infer<typeof envDetectionSchema>

export const companyEnvironmentSchema = z
  .object({
    /** 這家公司選的選用環境（空的 = 只有基礎環境） */
    envs: z.array(companyEnvIdSchema).max(COMPANY_ENV_IDS.length).default([]),
    /** 容器現在用的映像檔（還沒建立容器、沒開 Docker 就是 null） */
    image: z.string().max(300).nullable().default(null),
    /** 平台實際查到的版本（還沒查過就是 null） */
    probe: envProbeSchema.nullable().default(null),
    /** 匯入時偵測到的環境（不是匯入的、或舊的公司就是 null） */
    detected: envDetectionSchema.nullable().default(null),
  })
  .strict()
export type CompanyEnvironment = z.infer<typeof companyEnvironmentSchema>

export const EMPTY_COMPANY_ENVIRONMENT: CompanyEnvironment = {
  envs: [],
  image: null,
  probe: null,
  detected: null,
}

/* ───────── 給 agent 看的「這家公司的環境」 ───────── */

export const ENV_SECTION_TITLE = '## 這家公司的環境'

/** 平台會去查版本的工具（順序＝說明裡的順序）；probe 指令印出 `名稱=版本`，沒有的就不印 */
export const ENV_PROBE_TOOLS = [
  'node',
  'npm',
  'git',
  'playwright',
  'python3',
  'g++',
  'make',
  'jq',
  'ss',
  'pip',
  'uv',
  'psql',
  'cmake',
  'ninja',
] as const

/** 在容器裡查版本的指令（sh -c 跑）；每個工具一行 `名稱=版本`，查不到就沒有那一行 */
export const ENV_PROBE_SCRIPT = [
  'p(){ v=$("$@" 2>/dev/null | head -n 1) && [ -n "$v" ] && echo "$N=$v"; }',
  'N=node; p node --version',
  'N=npm; p npm --version',
  'N=git; p git --version',
  'N=playwright; p playwright --version',
  'N=python3; p python3 --version',
  'N=g++; p g++ -dumpfullversion',
  'N=make; p make --version',
  'N=jq; p jq --version',
  'N=ss; p ss -V',
  'N=pip; p python3 -m pip --version',
  'N=uv; p uv --version',
  'N=psql; p psql --version',
  'N=cmake; p cmake --version',
  'N=ninja; p ninja --version',
  'true',
].join('; ')

/** probe 指令的輸出 → 工具與版本 */
export function parseEnvProbe(stdout: string): Record<string, string> {
  const tools: Record<string, string> = {}
  for (const line of stdout.split(/\r?\n/)) {
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const name = line.slice(0, eq).trim()
    const value = line
      .slice(eq + 1)
      .trim()
      .slice(0, 120)
    if ((ENV_PROBE_TOOLS as readonly string[]).includes(name) && value !== '') tools[name] = value
  }
  return tools
}

function shortVersion(raw: string): string {
  // 「git version 2.39.5」「Python 3.11.2」「pip 23.0.1 from …」→ 只留版本號那一段
  const m = /\d+(?:\.\d+)+[\w.+-]*/.exec(raw)
  return m ? m[0] : raw
}

export interface EnvSectionInput {
  envs: readonly CompanyEnvId[]
  probe: EnvProbe | null
  /** false = 沒開 Docker（工作在主機上跑，容器的說明只是參考） */
  inContainer?: boolean
  /** 這次工作自己的資料庫名稱（有 postgres 而且在容器裡跑才有） */
  runDatabase?: string | null
}

/**
 * 每次派工作時平台寫進工作內容的「這家公司的環境」：裝了什麼（實際查到的版本）、沒裝什麼、
 * PostgreSQL 怎麼連、不能安裝系統套件。工作說明（prompts/*.md）不再寫死「沒有 Python」這種話，一律以這一段為準。
 */
export function describeCompanyEnvironment(input: EnvSectionInput): string {
  const envs = normalizeEnvs(input.envs)
  const probe = input.probe
  const tools = probe?.tools ?? null
  const has = (e: CompanyEnvId): boolean => envs.includes(e)
  /** 有查過就照查到的寫（含版本）；沒查過就照映像檔預期的寫 */
  const item = (tool: string, label: string, expected: boolean): string | null => {
    if (tools) return tools[tool] ? `${label} ${shortVersion(tools[tool])}` : null
    return expected ? label : null
  }
  const present = (list: Array<string | null>): string =>
    list.filter((x): x is string => x !== null).join('、')
  const lines: string[] = [ENV_SECTION_TITLE]
  lines.push(
    `- 這家公司的容器是「${envSetName(envs)}」。${
      probe
        ? `下面的版本是平台在這個容器裡實際查到的（${probe.at.slice(0, 10)}）。`
        : '平台還沒有在這個容器裡實際查過版本，下面是映像檔預期有的東西；要用之前先用 `command -v <指令>` 確認。'
    }${input.inContainer === false ? '（這個平台沒有開 Docker：工作直接在主機上跑，下面的內容只是容器的說明，實際有什麼要自己確認。）' : ''}`,
  )
  const base = present([
    item('node', 'Node.js', true),
    item('npm', 'npm', true),
    item('git', 'git', true),
    'bash',
    item('playwright', 'Playwright＋Chromium（驗證用）', true),
  ])
  lines.push(`- 基本：${base}。`)
  const build = present([
    item('g++', 'g++', true),
    item('make', 'make', true),
    item('python3', 'python3', true),
    item('jq', 'jq', true),
    item('ss', '看連接埠的 `ss`／`netstat`', true),
  ])
  lines.push(
    build
      ? `- 編譯與小工具：${build}。npm 套件要編原生模組（node-gyp）可以直接裝。`
      : '- 編譯與小工具：**沒有** g++、make、python3、jq（這個容器是舊的映像檔建的）；需要編原生模組的 npm 套件裝不起來。',
  )
  const missing: string[] = []
  // Python
  const pipOk = tools ? !!tools.pip : has('python')
  if (pipOk) {
    lines.push(
      `- Python 專案：${present([item('python3', 'python3', true), item('pip', 'pip', true), item('uv', 'uv', true)])}。**裝套件一定要在虛擬環境裡**（\`python3 -m venv .venv && . .venv/bin/activate && pip install …\`，或用 \`uv\`）；直接對系統的 Python 執行 pip install 會被擋下。`,
    )
  } else {
    const py = tools ? !!tools.python3 : true
    missing.push(
      py
        ? 'Python 專案的工具（pip、venv、uv）——容器裡的 python3 只是給 node-gyp 編譯用的，不能拿來裝 Python 套件、跑 Python 專案'
        : 'Python（python3、pip、venv）',
    )
  }
  // C/C++
  const cmakeOk = tools ? !!tools.cmake : has('cpp')
  if (cmakeOk) {
    lines.push(
      `- C/C++ 專案：${present([item('cmake', 'cmake', true), item('ninja', 'ninja', true), item('g++', 'g++', true), item('make', 'make', true)])}。建置資料夾放在你自己的工作目錄裡（例如 \`build/\`）。`,
    )
  } else {
    missing.push('cmake、ninja（C/C++ 專案的建置工具）')
  }
  // PostgreSQL
  const pgOk = tools ? !!tools.psql : has('postgres')
  if (pgOk) {
    const db = input.runDatabase ?? null
    lines.push(
      `- PostgreSQL（${item('psql', 'psql', true) ?? 'psql'}）：容器裡有一個**只給測試用**的資料庫伺服器，平台啟動容器時就開好了；只聽容器自己的 \`${PG_HOST}:${PG_PORT}\`、使用者 \`${PG_USER}\`、**不用密碼**（環境變數 \`PGHOST\`、\`PGPORT\`、\`PGUSER\` 已經設好，\`psql\`、\`createdb\` 直接能用）。這些連線資料不是機密，可以寫進測試設定。`,
      db
        ? `  - **只用你這次工作自己的資料庫**：名稱是 \`${db}\`（環境變數 \`PAO_PG_DATABASE\`；完整網址在 \`PAO_DATABASE_URL\` = \`${pgDatabaseUrl(db)}\`）。先 \`createdb "$PAO_PG_DATABASE"\` 再用；專案讀 \`DATABASE_URL\` 的話，在你自己的指令前面加 \`DATABASE_URL="$PAO_DATABASE_URL"\`。還要第二個資料庫就在後面加底線與名稱（\`${db}_test\`）。`
        : '  - **只用你這次工作自己的資料庫**：名稱用環境變數 `PAO_PG_DATABASE`（`pao_<這次工作的 id>`；完整網址在 `PAO_DATABASE_URL`）。先 `createdb "$PAO_PG_DATABASE"` 再用。',
      '  - 同一個容器裡同時有別的工作在用同一個伺服器：**不要用 `postgres` 這個預設資料庫放資料、不要動別人的資料庫（`pao_` 開頭但不是你的）、不要停掉或重設伺服器**。做完用 `dropdb` 刪掉自己的資料庫；沒刪的，這次工作結束後平台會刪。',
      `  - 連不上時跑 \`${PG_ENSURE_COMMAND}\`（平台提供的指令，會確認伺服器有在跑、沒有就啟動）；還是不行就照實寫在交付裡。資料只是測試用的，容器重建或資料庫版本換了會整個重來。`,
    )
  } else {
    missing.push('資料庫伺服器（PostgreSQL、MySQL、Redis…；SQLite 這種 npm 裝得到的可以用）')
  }
  missing.push(
    'Docker（容器裡不能再開容器）',
    '其他語言的執行環境（Java、Go、Rust、.NET、PHP、Ruby…）',
  )
  lines.push(`- **沒有**：${missing.join('；')}。`)
  lines.push(
    '- **不能安裝系統套件**：你不是 root、也沒有 sudo，`apt-get install` 用不了；不要想辦法繞過。npm 套件（還有 venv 裡的 pip 套件）可以裝在專案資料夾裡。',
    '- 規劃、選技術、寫驗收條件、跑測試，都以這一段為準。需要這裡沒有的東西：不要假裝有、也不要改專案去將就；在交付裡寫清楚缺什麼（驗不了的寫進「驗不了」那一欄），由使用者決定要不要替這家公司換環境（平台的公司清單可以改）。',
  )
  return lines.join('\n')
}

/* ───────── API ───────── */

/** PUT /api/companies/:id/environment：換這家公司的環境（重建容器；工作區與家目錄 volume 都保留） */
export const changeEnvironmentRequestSchema = z
  .object({
    envs: z.array(companyEnvIdSchema).max(COMPANY_ENV_IDS.length),
  })
  .strict()
export type ChangeEnvironmentRequest = z.infer<typeof changeEnvironmentRequestSchema>

export interface EnvImageInfo {
  envs: CompanyEnvId[]
  /** 映像檔標籤 */
  image: string
  /** built = 已經建好可以用；stale = 建過但基礎映像檔重建了，下次用到會重建；missing = 還沒建 */
  state: 'built' | 'stale' | 'missing'
}

/** GET /api/environments：有哪些選用環境、每一組的映像檔建好了沒 */
export interface EnvironmentsResponse {
  dockerEnabled: boolean
  baseImage: string
  /** 基礎映像檔在不在（不在就要先 npm run docker:build-image） */
  baseBuilt: boolean
  options: Array<{ id: CompanyEnvId; name: string; summary: string }>
  images: EnvImageInfo[]
}

/** POST /api/github/detect-environment：匯入前先看這個倉庫需要哪些環境（不會建立任何東西） */
export interface DetectEnvironmentResponse {
  repo: string
  branch: string
  commit: string
  fileCount: number
  detection: EnvDetection
}
