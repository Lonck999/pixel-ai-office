import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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
} as const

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
  const cred = env.PAO_CLAUDE_CREDENTIALS_FILE
  const credentialsFile =
    cred !== undefined && ['', 'none', 'off'].includes(cred.trim().toLowerCase())
      ? null
      : expandPath(cred?.trim() || DEFAULTS.credentialsFile, home)
  const namePrefix = env.PAO_DOCKER_NAME_PREFIX?.trim() || DEFAULTS.dockerNamePrefix
  if (!/^[a-z][a-z0-9-]{0,20}$/.test(namePrefix)) {
    throw new ConfigError(
      `PAO_DOCKER_NAME_PREFIX 只能用小寫英文、數字與連字號，目前是「${namePrefix}」`,
    )
  }
  return {
    host,
    port: parsePort(env.PAO_PORT, DEFAULTS.port),
    dataDir: expandPath(env.PAO_DATA_DIR?.trim() || DEFAULTS.dataDir, home),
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
    },
  }
}
