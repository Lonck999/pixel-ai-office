import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CRITICAL_ALERT_MODES, PLATFORM_RULES } from '@pixel-ai-office/shared'
import type { CriticalAlertMode } from '@pixel-ai-office/shared'
import { isValidTimeZone, parseClock } from './nightMode/window.ts'

/**
 * 伺服器設定：全部從環境變數讀（可放在專案根目錄的 .env，見 .env.example），
 * 不寫死這台電腦的路徑，之後搬到伺服器只改環境變數。
 */
export interface DockerSettings {
  /** false 時不碰 Docker（容器狀態顯示 disabled），方便沒裝 Docker 的環境開發 */
  enabled: boolean
  /** docker 指令（可指定完整路徑） */
  bin: string
  /** 公司容器用的映像檔 */
  image: string
  /** 容器與 volume 名稱前綴 */
  namePrefix: string
  /**
   * 主機上的 Claude 登入憑證「單一檔案」，以唯讀方式掛進容器。
   * null 表示不掛（容器裡就沒有登入）。絕對不可以掛整個 ~/.claude/。
   */
  credentialsFile: string | null
  /** 容器裡的使用者家目錄（映像檔裡的使用者） */
  containerHome: string
  /** 容器裡的工作區位置 */
  containerWorkspace: string
  /**
   * 共用技能庫（#69）：skills/published 以唯讀方式掛到容器的 target（預設 /opt/skills）；
   * null = 不掛（PAO_SKILLS_MOUNT=false）
   */
  skills?: { dir: string; root: string; target: string } | null
  /**
   * #103：選用環境映像檔的建置資料夾（docker/company-env：Dockerfile 與啟動腳本）；
   * 預設是專案裡的那一個，PAO_DOCKER_ENV_DIR 可以改
   */
  envContextDir?: string
}

/**
 * Claude 登入方式（docs/04_agent執行層說明.md「登入方式」）：
 * - none：不登入（預設；使用者 2026-11-18 決定先不登入），只能跑 fake 模式
 * - oauth-token-env：平台的 .env 設 CLAUDE_CODE_OAUTH_TOKEN，執行 docker exec 時以環境變數傳進容器（值不進參數、不記錄）
 * - credentials-file-ro：主機單一憑證檔唯讀掛進容器（#62 骨架原本的做法）
 */
export const CLAUDE_AUTH_MODES = ['none', 'oauth-token-env', 'credentials-file-ro'] as const
export type ClaudeAuthMode = (typeof CLAUDE_AUTH_MODES)[number]

export const QUOTA_PROVIDER_KINDS = ['fake', 'claude-events'] as const
export type QuotaProviderKind = (typeof QUOTA_PROVIDER_KINDS)[number]

/** auto → 依預設模式決定：claude 用真的額度（claude-events），fake 用假額度 */
export function resolveQuotaProvider(
  setting: 'auto' | QuotaProviderKind,
  defaultMode: 'fake' | 'claude',
): QuotaProviderKind {
  if (setting !== 'auto') return setting
  return defaultMode === 'claude' ? 'claude-events' : 'fake'
}

export interface AgentSettings {
  /** 沒指定時用哪個模式：fake（預設）或 claude */
  defaultMode: 'fake' | 'claude'
  auth: ClaudeAuthMode
  /** 全平台同時在跑的 agent 上限 */
  maxConcurrent: number
  /** 額度剩下幾 % 以下就全部暫停 */
  quotaPausePercent: number
  /** 每週額度另外的暫停線（PAO_QUOTA_WEEKLY_PAUSE_PERCENT）；null = 跟 quotaPausePercent 一樣（預設） */
  quotaWeeklyPausePercent: number | null
  /** 多久查一次額度（毫秒） */
  quotaPollMs: number
  /**
   * 額度來源（已決定好的）：fake（假的，開發用）或 claude-events（claude 模式工作的 rate_limit 事件）。
   * PAO_QUOTA_PROVIDER=auto（預設）時：PAO_AGENT_MODE=claude 用 claude-events，其他用 fake
   */
  quotaProvider: QuotaProviderKind
  /** 使用者設定的值（auto／fake／claude-events），給啟動紀錄看 */
  quotaProviderSetting: 'auto' | QuotaProviderKind
  /** fake 額度的初始值（%） */
  fakeQuotaFiveHour: number
  fakeQuotaWeekly: number
  /** 怎麼啟動 runner：docker（在公司容器裡）、local（主機上直接跑，只能 fake）、auto（Docker 開著就用 docker） */
  launcher: 'auto' | 'docker' | 'local'
  /** 容器裡 runner 的路徑 */
  containerRunnerPath: string
  /** 主機上 runner 的路徑（local 用） */
  localRunnerPath: string
  /** 取消後等多久還沒結束就強制結束（毫秒） */
  cancelGraceMs: number
  /** 每次工作分的連接埠區段從哪裡開始（PAO_RUN_PORT_BASE，預設 20000；每段 20 個） */
  runPortBase: number
  /** 開發用 API（設定假額度、設定等交付） */
  devRoutes: boolean
  /** claude 模式每件工作最多幾輪（SDK maxTurns；PAO_CLAUDE_MAX_TURNS，預設 30） */
  claudeMaxTurns: number
  /** claude 模式用哪個模型（SDK model；PAO_CLAUDE_MODEL，不設 = SDK 預設） */
  claudeModel: string | null
}

/** 流程引擎（#64）的設定 */
export interface FlowSettings {
  /** 同一個工作項目退件幾次就由專案經理找使用者 */
  maxRejects: number
  /** 執行中幾分鐘沒有進度就算卡住 */
  stuckMinutes: number
  /** 等使用者的問題與確認幾小時提醒一次 */
  reminderHours: number
  /** 多久檢查一次卡住與提醒（毫秒） */
  tickMs: number
  /**
   * 公司工作區的 git 在哪裡跑（PAO_WORKSPACE_GIT）：auto = 有 Docker 就在公司容器裡、沒有就不用 git（預設）；
   * host = 沒有 Docker 時在主機上跑 git（假模式端到端用：worktree、合併檢查、#95 的主線檢查都會做，
   * 假 agent 也會真的寫檔、commit、合併）
   */
  workspaceGit: 'auto' | 'host'
  /** #101：優化案件（kind=optimize）最多幾個優化工作項目（PAO_OPTIMIZE_CASE_MAX_ITEMS，預設 8） */
  optimizeCaseMaxItems: number
}

/**
 * 接手現有專案（#100，docs/18）：從 GitHub 匯入、開 PR 推回去。
 * 全部在主機上用主機已經登入的 git／gh 做；agent 與公司容器拿不到任何憑證。
 */
export interface GithubSettings {
  /**
   * 允許匯入／推回的 owner（PAO_GITHUB_ALLOWED_OWNERS，逗號分隔，不分大小寫）。
   * 空的（預設）= 整個功能關掉
   */
  allowedOwners: string[]
  /** 遠端的開頭（PAO_GITHUB_REMOTE_BASE，預設 https://github.com/）；測試時指到本機的 bare 倉庫資料夾 */
  remoteBase: string
  /** gh 指令（PAO_GH_BIN，預設 gh）；結尾是 .js／.mjs 時用 node 執行（測試用的假 gh） */
  ghBin: string
  /** 匯入的上限：檔案數（PAO_IMPORT_MAX_FILES，預設 20000）、倉庫大小 MB（PAO_IMPORT_MAX_MB，預設 500） */
  maxFiles: number
  maxSizeMb: number
}

/** 技能庫、文件、紀錄、用量（#69）的設定 */
export interface LibrarySettings {
  /** 工作紀錄保留天數的初始值（null = 全部保留）；之後以平台設定檔為準 */
  logRetentionDays: number | null
  /** 計費方式初始值：subscription（只看用量）或 api（看估算金額） */
  billingMode: 'subscription' | 'api'
  /** 用量「每天」以哪個時區算 */
  timeZone: string
}

/**
 * Telegram 機器人（#68）。token 是機密：只放在 .env，不寫進紀錄、錯誤訊息（token 是網址的一部分，一律遮掉）。
 * enabled=false 時平台跟以前一樣跑，完全不連 Telegram。
 */
export interface TelegramSettings {
  enabled: boolean
  /** BotFather 給的 bot token；enabled=false 時是 null */
  token: string | null
  /** 只接受這些 Telegram 使用者 id（使用者本人） */
  allowedUserIds: number[]
  /** 訊息發到哪個聊天室；不設就是第一個允許的使用者（私訊的 chat id 跟使用者 id 相同） */
  chatId: number | null
  /** Bot API 位址（測試指向本機假伺服器）；預設 https://api.telegram.org */
  apiBase: string
  /** 訊息裡的網頁連結開頭（例如 http://127.0.0.1:5180） */
  webBaseUrl: string
  /** getUpdates 長輪詢等幾秒 */
  pollTimeoutSec: number
  /**
   * 一次 getUpdates 等超過幾秒還沒回來就當成卡住：中斷、記警告、重新連（PAO_TELEGRAM_POLL_STALL_SEC）。
   * 不設 = 長輪詢秒數 × 3 + 30（預設 120）
   */
  pollStallSec: number
}

/** 夜間自動模式（docs/12_夜間自動模式說明.md） */
export interface NightModeSettings {
  /** false = 一直用白天規則（跟以前一樣） */
  enabled: boolean
  /** 「HH:mm」，預設 23:00 */
  start: string
  /** 「HH:mm」，預設 09:00；比 start 早表示跨午夜 */
  end: string
  /** 用哪個時區算（預設 Asia/Taipei，不看主機時區） */
  timeZone: string
  /** 多久檢查一次換時段、自動恢復（毫秒） */
  tickMs: number
  /**
   * 開發用時鐘（PAO_DEV_CLOCK）：可以用 PUT /api/dev/clock 把平台時間設到別的時間，
   * 用來模擬 22:59→23:00→09:00。預設 false；NODE_ENV=production 或關掉開發用 API 時不能開
   */
  devClock: boolean
  /**
   * 重大失敗通知（PAO_CRITICAL_ALERTS）：on = 馬上送 Telegram（夜間同一家公司同一種 60 分鐘最多一次）；
   * morning = 不馬上送，只寫進晨報（網頁照樣顯示）。不給當成 on
   */
  criticalAlerts?: CriticalAlertMode
}

export interface ServerConfig {
  host: string
  port: number
  /** 平台資料目錄：公司狀態、各公司工作區 */
  dataDir: string
  /** 公司範本設定目錄（裡面每個子資料夾是一個範本，例如 defaults/） */
  configDir: string
  /** 開新公司用的範本資料夾名稱 */
  templateName: string
  logLevel: string
  docker: DockerSettings
  agents: AgentSettings
  flow: FlowSettings
  github: GithubSettings
  library: LibrarySettings
  telegram: TelegramSettings
  nightMode: NightModeSettings
  /**
   * 測試用：故意製造狀況（PAO_TEST_FAULTS，見 server/src/testFaults.ts、docs/22）。
   * 環境變數的原始值（JSON 字串或檔案路徑）；沒設 = null = 完全關閉。NODE_ENV=production 時不能設
   */
  testFaults: string | null
}

/** 專案根目錄：server/src 或 server/dist 的上兩層 */
export const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..')

export class ConfigError extends Error {
  override name = 'ConfigError'
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])

/** 把 ~ 開頭的路徑換成家目錄，相對路徑以專案根目錄為準 */
export function expandPath(p: string, home: string = homedir()): string {
  let out = p
  if (out === '~') out = home
  else if (out.startsWith('~/') || out.startsWith('~\\')) out = resolve(home, out.slice(2))
  return isAbsolute(out) ? resolve(out) : resolve(REPO_ROOT, out)
}

function parseBool(value: string | undefined, fallback: boolean, name: string): boolean {
  if (value === undefined || value === '') return fallback
  const v = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(v)) return true
  if (['0', 'false', 'no', 'off'].includes(v)) return false
  throw new ConfigError(`環境變數 ${name} 只能是 true 或 false，目前是「${value}」`)
}

function parseIntIn(
  value: string | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number,
): number {
  if (value === undefined || value.trim() === '') return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`環境變數 ${name} 要是 ${min}～${max} 的整數，目前是「${value}」`)
  }
  return n
}

function parseEnum<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  fallback: T,
  name: string,
): T {
  if (value === undefined || value.trim() === '') return fallback
  const v = value.trim().toLowerCase()
  if (!(allowed as readonly string[]).includes(v)) {
    throw new ConfigError(`環境變數 ${name} 只能是 ${allowed.join('、')}，目前是「${value}」`)
  }
  return v as T
}

function parsePort(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`環境變數 PAO_PORT 要是 1～65535 的整數，目前是「${value}」`)
  }
  return port
}

/** 預設值集中在這裡；文件 docs/03_骨架說明.md 有同一份表 */
export const DEFAULTS = {
  host: '127.0.0.1',
  port: 3170,
  dataDir: 'data',
  configDir: 'config',
  templateName: 'defaults',
  logLevel: 'info',
  dockerBin: 'docker',
  dockerImage: 'pixel-ai-office/company-base:dev',
  dockerNamePrefix: 'pao',
  credentialsFile: '~/.claude/.credentials.json',
  containerHome: '/home/node',
  containerWorkspace: '/workspace',
  claudeAuth: 'none',
  agentMode: 'fake',
  // 全平台最多 3 個、額度剩 20% 暫停（使用者 2026-11-18 決定，見 shared 的 PLATFORM_RULES）
  maxConcurrentAgents: PLATFORM_RULES.maxConcurrentAgents,
  quotaPausePercent: Math.round(PLATFORM_RULES.pauseWhenQuotaRemainingRatio * 100),
  quotaPollMs: 10_000,
  containerRunnerPath: '/opt/agent-runner/dist/main.js',
  localRunnerPath: 'agent-runner/dist/main.js',
  cancelGraceMs: 10_000,
  claudeMaxTurns: 30,
  // 退件 3 次、卡住 30 分鐘找使用者；等使用者每天提醒一次（使用者 2026-11-18 決定）
  flowMaxRejects: PLATFORM_RULES.maxRejectsBeforeEscalate,
  flowStuckMinutes: PLATFORM_RULES.stuckMinutesBeforeEscalate,
  flowReminderHours: 24,
  flowTickMs: 60_000,
  optimizeCaseMaxItems: 8,
  githubRemoteBase: 'https://github.com/',
  ghBin: 'gh',
  importMaxFiles: 20_000,
  importMaxMb: 500,
  skillsMountTarget: '/opt/skills',
  telegramApiBase: 'https://api.telegram.org',
  telegramPollTimeoutSec: 30,
  webPort: 5180,
  // 夜間自動模式：每天 23:00～09:00 台灣時間（使用者 2026-11-20 決定，docs/12）
  nightStart: '23:00',
  nightEnd: '09:00',
  nightTimeZone: 'Asia/Taipei',
  nightTickMs: 15_000,
} as const

/** 讀夜間自動模式設定 */
export function loadNightModeSettings(
  env: NodeJS.ProcessEnv,
  devRoutes: boolean,
): NightModeSettings {
  const start = env.PAO_NIGHT_START?.trim() || DEFAULTS.nightStart
  const end = env.PAO_NIGHT_END?.trim() || DEFAULTS.nightEnd
  for (const [name, v] of [
    ['PAO_NIGHT_START', start],
    ['PAO_NIGHT_END', end],
  ] as const) {
    if (parseClock(v) === null) {
      throw new ConfigError(`環境變數 ${name} 要是「HH:mm」（例如 23:00），目前是「${v}」`)
    }
  }
  if (parseClock(start) === parseClock(end)) {
    throw new ConfigError('PAO_NIGHT_START 與 PAO_NIGHT_END 不能是同一個時間')
  }
  const timeZone = env.PAO_NIGHT_TZ?.trim() || DEFAULTS.nightTimeZone
  if (!isValidTimeZone(timeZone)) {
    throw new ConfigError(
      `環境變數 PAO_NIGHT_TZ 要是時區名稱（例如 Asia/Taipei），目前是「${timeZone}」`,
    )
  }
  const devClock = parseBool(env.PAO_DEV_CLOCK, false, 'PAO_DEV_CLOCK')
  if (devClock && (env.NODE_ENV?.trim() === 'production' || !devRoutes)) {
    throw new ConfigError(
      'PAO_DEV_CLOCK=true 只能在開發環境用（要 PAO_DEV_ROUTES=true，而且 NODE_ENV 不是 production）',
    )
  }
  return {
    enabled: parseBool(env.PAO_NIGHT_MODE_ENABLED, true, 'PAO_NIGHT_MODE_ENABLED'),
    start,
    end,
    timeZone,
    tickMs: parseIntIn(
      env.PAO_NIGHT_TICK_MS,
      DEFAULTS.nightTickMs,
      'PAO_NIGHT_TICK_MS',
      200,
      600_000,
    ),
    devClock,
    criticalAlerts: parseEnum(
      env.PAO_CRITICAL_ALERTS,
      CRITICAL_ALERT_MODES,
      'on',
      'PAO_CRITICAL_ALERTS',
    ),
  }
}

/** 讀 Telegram 設定；token 有問題時錯誤訊息不帶 token 的值 */
export function loadTelegramSettings(env: NodeJS.ProcessEnv): TelegramSettings {
  const token = env.PAO_TELEGRAM_BOT_TOKEN?.trim() || null
  const enabled = parseBool(env.PAO_TELEGRAM_ENABLED, false, 'PAO_TELEGRAM_ENABLED')
  const idsRaw = [env.PAO_TELEGRAM_ALLOWED_USER_IDS, env.PAO_TELEGRAM_ALLOWED_USER_ID]
    .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    .join(',')
  const allowedUserIds: number[] = []
  for (const part of idsRaw.split(/[,\s]+/).filter(Boolean)) {
    if (!/^\d{1,15}$/.test(part)) {
      throw new ConfigError(
        `PAO_TELEGRAM_ALLOWED_USER_IDS 要是 Telegram 使用者 id（數字，多個用逗號分開），目前有「${part}」`,
      )
    }
    if (!allowedUserIds.includes(Number(part))) allowedUserIds.push(Number(part))
  }
  const chatRaw = env.PAO_TELEGRAM_CHAT_ID?.trim()
  if (chatRaw && !/^-?\d{1,20}$/.test(chatRaw)) {
    throw new ConfigError(`PAO_TELEGRAM_CHAT_ID 要是數字，目前是「${chatRaw}」`)
  }
  const apiBase = (env.PAO_TELEGRAM_API_BASE?.trim() || DEFAULTS.telegramApiBase).replace(
    /\/+$/,
    '',
  )
  if (!/^https?:\/\/[^\s]+$/.test(apiBase)) {
    throw new ConfigError(`PAO_TELEGRAM_API_BASE 要是 http(s) 網址，目前是「${apiBase}」`)
  }
  const webPort = parseIntIn(env.PAO_WEB_PORT, DEFAULTS.webPort, 'PAO_WEB_PORT', 1, 65535)
  const webBaseUrl = (env.PAO_WEB_URL?.trim() || `http://127.0.0.1:${webPort}`).replace(/\/+$/, '')
  const pollTimeoutSec = parseIntIn(
    env.PAO_TELEGRAM_POLL_TIMEOUT_SEC,
    DEFAULTS.telegramPollTimeoutSec,
    'PAO_TELEGRAM_POLL_TIMEOUT_SEC',
    0,
    50,
  )
  // 一次請求本身最多等「長輪詢秒數 + 15 秒」，卡住的門檻要比它長，不然正常的等待也會被中斷
  const pollStallSec = parseIntIn(
    env.PAO_TELEGRAM_POLL_STALL_SEC,
    pollTimeoutSec * 3 + 30,
    'PAO_TELEGRAM_POLL_STALL_SEC',
    pollTimeoutSec + 20,
    3600,
  )
  if (!enabled) {
    return {
      enabled: false,
      token: null,
      allowedUserIds,
      chatId: null,
      apiBase,
      webBaseUrl,
      pollTimeoutSec,
      pollStallSec,
    }
  }
  if (!token) {
    throw new ConfigError(
      'PAO_TELEGRAM_ENABLED=true 但沒有設 PAO_TELEGRAM_BOT_TOKEN（向 BotFather 申請，放在 .env，不要貼在對話）',
    )
  }
  // token 格式：數字:英數字（不在錯誤訊息裡印出 token）
  if (!/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(token)) {
    throw new ConfigError('PAO_TELEGRAM_BOT_TOKEN 格式不對（應該像「123456789:ABC…」，值不顯示）')
  }
  if (allowedUserIds.length === 0) {
    throw new ConfigError(
      'PAO_TELEGRAM_ENABLED=true 時一定要設 PAO_TELEGRAM_ALLOWED_USER_IDS（只接受你本人的 Telegram 使用者 id）',
    )
  }
  return {
    enabled: true,
    token,
    allowedUserIds,
    chatId: chatRaw ? Number(chatRaw) : (allowedUserIds[0] as number),
    apiBase,
    webBaseUrl,
    pollTimeoutSec,
    pollStallSec,
  }
}

/** 讀「接手現有專案」的設定（#100） */
export function loadGithubSettings(env: NodeJS.ProcessEnv): GithubSettings {
  const owners = (env.PAO_GITHUB_ALLOWED_OWNERS ?? '')
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter((x) => x !== '')
  for (const o of owners) {
    if (!/^[a-z0-9][a-z0-9-]{0,38}$/.test(o)) {
      throw new ConfigError(
        `環境變數 PAO_GITHUB_ALLOWED_OWNERS 要是用逗號分開的 GitHub 帳號或組織名稱，目前有「${o}」`,
      )
    }
  }
  let remoteBase = env.PAO_GITHUB_REMOTE_BASE?.trim() || DEFAULTS.githubRemoteBase
  // 設定值不能夾帶憑證（錯誤訊息不印出設定值）
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(remoteBase)) {
    throw new ConfigError(
      '環境變數 PAO_GITHUB_REMOTE_BASE 不能帶帳號、密碼或 token（平台用主機已經登入的 git／gh）',
    )
  }
  if (!remoteBase.endsWith('/')) remoteBase += '/'
  return {
    allowedOwners: [...new Set(owners)],
    remoteBase,
    ghBin: env.PAO_GH_BIN?.trim() || DEFAULTS.ghBin,
    maxFiles: parseIntIn(
      env.PAO_IMPORT_MAX_FILES,
      DEFAULTS.importMaxFiles,
      'PAO_IMPORT_MAX_FILES',
      1,
      1_000_000,
    ),
    maxSizeMb: parseIntIn(
      env.PAO_IMPORT_MAX_MB,
      DEFAULTS.importMaxMb,
      'PAO_IMPORT_MAX_MB',
      1,
      100_000,
    ),
  }
}

export function loadServerConfig(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): ServerConfig {
  const host = env.PAO_HOST?.trim() || DEFAULTS.host
  // 第一版沒有登入，只能聽本機（docs「建置決定」→ 登入）
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new ConfigError(
      `第一版沒有登入，只能聽本機（127.0.0.1、::1、localhost）；PAO_HOST 目前是「${host}」`,
    )
  }
  const auth = parseEnum(
    env.PAO_CLAUDE_AUTH,
    CLAUDE_AUTH_MODES,
    DEFAULTS.claudeAuth,
    'PAO_CLAUDE_AUTH',
  )
  const cred = env.PAO_CLAUDE_CREDENTIALS_FILE
  // 憑證檔只有 auth=credentials-file-ro 才掛；預設 none 不掛任何登入資料
  const credentialsFile =
    auth !== 'credentials-file-ro' ||
    (cred !== undefined && ['', 'none', 'off'].includes(cred.trim().toLowerCase()))
      ? null
      : expandPath(cred?.trim() || DEFAULTS.credentialsFile, home)
  if (auth === 'credentials-file-ro' && credentialsFile === null) {
    throw new ConfigError(
      'PAO_CLAUDE_AUTH=credentials-file-ro 時，PAO_CLAUDE_CREDENTIALS_FILE 不能是 none',
    )
  }
  const dataDir = expandPath(env.PAO_DATA_DIR?.trim() || DEFAULTS.dataDir, home)
  const skillsTarget = env.PAO_SKILLS_MOUNT_TARGET?.trim() || DEFAULTS.skillsMountTarget
  if (!/^\/[a-z0-9/_-]+$/.test(skillsTarget) || skillsTarget.includes('..')) {
    throw new ConfigError(`PAO_SKILLS_MOUNT_TARGET 要是容器裡的絕對路徑，目前是「${skillsTarget}」`)
  }
  const skills = parseBool(env.PAO_SKILLS_MOUNT, true, 'PAO_SKILLS_MOUNT')
    ? {
        root: resolve(dataDir, 'skills'),
        dir: resolve(dataDir, 'skills', 'published'),
        target: skillsTarget,
      }
    : null
  const retention = env.PAO_LOG_RETENTION_DAYS?.trim()
  const namePrefix = env.PAO_DOCKER_NAME_PREFIX?.trim() || DEFAULTS.dockerNamePrefix
  if (!/^[a-z][a-z0-9-]{0,20}$/.test(namePrefix)) {
    throw new ConfigError(
      `PAO_DOCKER_NAME_PREFIX 只能用小寫英文、數字與連字號，目前是「${namePrefix}」`,
    )
  }
  const defaultMode = parseEnum(
    env.PAO_AGENT_MODE,
    ['fake', 'claude'] as const,
    DEFAULTS.agentMode,
    'PAO_AGENT_MODE',
  )
  const devRoutes = parseBool(env.PAO_DEV_ROUTES, true, 'PAO_DEV_ROUTES')
  const quotaProviderSetting = parseEnum(
    env.PAO_QUOTA_PROVIDER,
    ['auto', ...QUOTA_PROVIDER_KINDS] as const,
    'auto',
    'PAO_QUOTA_PROVIDER',
  )
  return {
    host,
    port: parsePort(env.PAO_PORT, DEFAULTS.port),
    dataDir,
    configDir: expandPath(env.PAO_CONFIG_DIR?.trim() || DEFAULTS.configDir, home),
    templateName: env.PAO_TEMPLATE?.trim() || DEFAULTS.templateName,
    logLevel: env.PAO_LOG_LEVEL?.trim() || DEFAULTS.logLevel,
    docker: {
      enabled: parseBool(env.PAO_DOCKER_ENABLED, true, 'PAO_DOCKER_ENABLED'),
      bin: env.PAO_DOCKER_BIN?.trim() || DEFAULTS.dockerBin,
      image: env.PAO_DOCKER_IMAGE?.trim() || DEFAULTS.dockerImage,
      namePrefix,
      credentialsFile,
      containerHome: env.PAO_CONTAINER_HOME?.trim() || DEFAULTS.containerHome,
      containerWorkspace: env.PAO_CONTAINER_WORKSPACE?.trim() || DEFAULTS.containerWorkspace,
      skills,
      envContextDir: expandPath(env.PAO_DOCKER_ENV_DIR?.trim() || 'docker/company-env', home),
    },
    agents: {
      defaultMode,
      auth,
      maxConcurrent: parseIntIn(
        env.PAO_MAX_CONCURRENT_AGENTS,
        DEFAULTS.maxConcurrentAgents,
        'PAO_MAX_CONCURRENT_AGENTS',
        1,
        50,
      ),
      runPortBase: parseIntIn(env.PAO_RUN_PORT_BASE, 20_000, 'PAO_RUN_PORT_BASE', 1024, 60_000),
      quotaPausePercent: parseIntIn(
        env.PAO_QUOTA_PAUSE_PERCENT,
        DEFAULTS.quotaPausePercent,
        'PAO_QUOTA_PAUSE_PERCENT',
        0,
        100,
      ),
      quotaWeeklyPausePercent:
        env.PAO_QUOTA_WEEKLY_PAUSE_PERCENT === undefined ||
        env.PAO_QUOTA_WEEKLY_PAUSE_PERCENT.trim() === ''
          ? null
          : parseIntIn(
              env.PAO_QUOTA_WEEKLY_PAUSE_PERCENT,
              0,
              'PAO_QUOTA_WEEKLY_PAUSE_PERCENT',
              0,
              100,
            ),
      quotaPollMs: parseIntIn(
        env.PAO_QUOTA_POLL_MS,
        DEFAULTS.quotaPollMs,
        'PAO_QUOTA_POLL_MS',
        200,
        3_600_000,
      ),
      quotaProvider: resolveQuotaProvider(quotaProviderSetting, defaultMode),
      quotaProviderSetting,
      fakeQuotaFiveHour: parseIntIn(env.PAO_FAKE_QUOTA_5H, 100, 'PAO_FAKE_QUOTA_5H', 0, 100),
      fakeQuotaWeekly: parseIntIn(env.PAO_FAKE_QUOTA_WEEKLY, 100, 'PAO_FAKE_QUOTA_WEEKLY', 0, 100),
      launcher: parseEnum(
        env.PAO_AGENT_LAUNCHER,
        ['auto', 'docker', 'local'] as const,
        'auto',
        'PAO_AGENT_LAUNCHER',
      ),
      containerRunnerPath: env.PAO_CONTAINER_RUNNER_PATH?.trim() || DEFAULTS.containerRunnerPath,
      localRunnerPath: expandPath(
        env.PAO_LOCAL_RUNNER_PATH?.trim() || DEFAULTS.localRunnerPath,
        home,
      ),
      cancelGraceMs: parseIntIn(
        env.PAO_CANCEL_GRACE_MS,
        DEFAULTS.cancelGraceMs,
        'PAO_CANCEL_GRACE_MS',
        100,
        600_000,
      ),
      devRoutes,
      claudeMaxTurns: parseIntIn(
        env.PAO_CLAUDE_MAX_TURNS,
        DEFAULTS.claudeMaxTurns,
        'PAO_CLAUDE_MAX_TURNS',
        1,
        500,
      ),
      claudeModel: env.PAO_CLAUDE_MODEL?.trim() || null,
    },
    flow: {
      maxRejects: parseIntIn(
        env.PAO_FLOW_MAX_REJECTS,
        DEFAULTS.flowMaxRejects,
        'PAO_FLOW_MAX_REJECTS',
        1,
        100,
      ),
      stuckMinutes: parseIntIn(
        env.PAO_FLOW_STUCK_MINUTES,
        DEFAULTS.flowStuckMinutes,
        'PAO_FLOW_STUCK_MINUTES',
        1,
        10_000,
      ),
      reminderHours: parseIntIn(
        env.PAO_FLOW_REMINDER_HOURS,
        DEFAULTS.flowReminderHours,
        'PAO_FLOW_REMINDER_HOURS',
        1,
        24 * 30,
      ),
      tickMs: parseIntIn(
        env.PAO_FLOW_TICK_MS,
        DEFAULTS.flowTickMs,
        'PAO_FLOW_TICK_MS',
        200,
        3_600_000,
      ),
      workspaceGit: parseEnum(
        env.PAO_WORKSPACE_GIT,
        ['auto', 'host'] as const,
        'auto',
        'PAO_WORKSPACE_GIT',
      ),
      optimizeCaseMaxItems: parseIntIn(
        env.PAO_OPTIMIZE_CASE_MAX_ITEMS,
        DEFAULTS.optimizeCaseMaxItems,
        'PAO_OPTIMIZE_CASE_MAX_ITEMS',
        1,
        50,
      ),
    },
    github: loadGithubSettings(env),
    library: {
      logRetentionDays:
        retention === undefined || retention === '' || retention === '0'
          ? null
          : parseIntIn(retention, 0, 'PAO_LOG_RETENTION_DAYS', 1, 3650),
      billingMode: parseEnum(
        env.PAO_BILLING_MODE,
        ['subscription', 'api'] as const,
        'subscription',
        'PAO_BILLING_MODE',
      ),
      timeZone: env.PAO_TIMEZONE?.trim() || 'Asia/Taipei',
    },
    telegram: loadTelegramSettings(env),
    nightMode: loadNightModeSettings(env, devRoutes),
    testFaults: loadTestFaults(env),
  }
}

/** PAO_TEST_FAULTS：只能在測試環境用；正式環境設了直接啟動失敗（不會默默忽略） */
function loadTestFaults(env: NodeJS.ProcessEnv): string | null {
  const value = env.PAO_TEST_FAULTS?.trim() ?? ''
  if (value === '') return null
  if (env.NODE_ENV?.trim() === 'production') {
    throw new ConfigError(
      'PAO_TEST_FAULTS（測試用：故意製造狀況）不能在 NODE_ENV=production 時設定',
    )
  }
  return value
}
