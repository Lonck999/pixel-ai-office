import { mkdir, stat } from 'node:fs/promises'
import { basename, posix, relative, resolve, isAbsolute } from 'node:path'
import type { ContainerState } from '@pixel-ai-office/shared'
import {
  CONTAINER_STATES,
  ENV_PROBE_SCRIPT,
  PG_ENSURE_COMMAND,
  parseEnvProbe,
} from '@pixel-ai-office/shared'
import type { DockerSettings } from '../config.ts'
import type { CommandResult, CommandRunner } from './commandRunner.ts'
import { EnvImages } from './envImages.ts'

/** 所有平台建立的 Docker 物件都掛這兩個標籤，方便查詢與清理 */
export const LABEL_MANAGED = 'pixel-ai-office.managed'
export const LABEL_COMPANY = 'pixel-ai-office.company'

/** 憑證檔案在容器裡的檔名（Claude Code 讀 ~/.claude/.credentials.json） */
export const CREDENTIALS_FILENAME = '.credentials.json'

/**
 * 在容器裡初始化工作區 git 倉庫的指令（#70）。已經有 .git 就不動。
 * 用 -c 帶 safe.directory 與身分，舊映像檔（沒有 git 系統設定）也能用。
 */
export const WORKSPACE_REPO_SCRIPT = [
  'if [ -e .git ]; then echo exists; exit 0; fi',
  'git -c safe.directory="$PWD" init -q -b main',
  'git -c safe.directory="$PWD" -c user.name="Pixel AI Office" -c user.email="platform@pixel-ai-office.invalid" commit -q --allow-empty -m "初始化公司工作區"',
  'echo created',
].join(' && ')

export class DockerError extends Error {
  override name = 'DockerError'
  readonly result: CommandResult | undefined
  constructor(message: string, result?: CommandResult) {
    super(message)
    this.result = result
  }
}

/** 掛載安全檢查沒過（程式寫錯或設定錯，絕對不能執行） */
export class MountSecurityError extends Error {
  override name = 'MountSecurityError'
}

export interface ContainerTarget {
  companyId: string
  /** 主機上這家公司的工作區資料夾（綁定到容器的 /workspace） */
  workspaceDir: string
  /** #103：這家公司用的映像檔（選用環境的變體）；不給 = 基礎映像檔 */
  image?: string
  /** #103：容器建立時就設好的環境變數（不是機密：PAO_ENVS、PGHOST…）；名稱只能是大寫英文與底線 */
  env?: Record<string, string>
}

interface MountSpec {
  type: string
  source: string
  target: string
  readonly: boolean
}

/** 解析 `--mount type=bind,source=...,target=...,readonly` */
export function parseMountArg(value: string): MountSpec {
  const spec: MountSpec = { type: 'volume', source: '', target: '', readonly: false }
  for (const part of value.split(',')) {
    const eq = part.indexOf('=')
    const key = (eq === -1 ? part : part.slice(0, eq)).trim()
    const val = eq === -1 ? '' : part.slice(eq + 1).trim()
    if (key === 'type') spec.type = val
    else if (key === 'source' || key === 'src') spec.source = val
    else if (key === 'target' || key === 'destination' || key === 'dst') spec.target = val
    else if (key === 'readonly' || key === 'ro')
      spec.readonly = val === '' || val === 'true' || val === '1'
  }
  return spec
}

function hasClaudeSegment(p: string): boolean {
  return p.split(/[\\/]+/).some((seg) => seg.toLowerCase() === '.claude')
}

/** 共用技能庫的掛載設定（#69）：只能把「已放進技能庫」的資料夾唯讀掛到固定位置 */
export interface SkillsMount {
  /** 主機上的 skills/published（只有已放進技能庫的版本） */
  dir: string
  /** 主機上整個技能庫資料夾 skills/（草稿也在這裡，絕對不能掛進容器） */
  root: string
  /** 容器裡的位置（例如 /opt/skills） */
  target: string
}

function samePath(a: string, b: string): boolean {
  const x = resolve(a)
  const y = resolve(b)
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

/** child 是不是 parent 本身或在它裡面（主機路徑） */
function isInside(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function posixTarget(t: string): string {
  return posix.normalize(t.replace(/\\/g, '/')).replace(/\/+$/, '') || '/'
}

/**
 * 共用技能庫掛載的規則（#69，跟 .claude 的規則一起檢查）：
 * - 容器裡 /opt/skills（或它底下）只能有一個掛載：bind、唯讀、來源剛好是 skills/published
 * - 任何 bind 掛載的來源都不能是技能庫資料夾 skills/ 本身或裡面的其他地方（草稿、紀錄）、
 *   也不能是包含它的上層資料夾（例如整個平台資料目錄）——那樣容器就寫得到技能庫
 */
export function assertSafeSkillsMounts(args: readonly string[], skills: SkillsMount | null): void {
  let count = 0
  for (let i = 0; i < args.length; i++) {
    const flag = args[i] ?? ''
    let value: string | undefined
    if (flag === '--mount') value = args[i + 1]
    else if (flag.startsWith('--mount=')) value = flag.slice('--mount='.length)
    if (value === undefined) continue
    const m = parseMountArg(value)
    const target = posixTarget(m.target)
    const skillsTarget = skills ? posixTarget(skills.target) : '/opt/skills'
    const touchesTarget = target === skillsTarget || target.startsWith(`${skillsTarget}/`)
    const bind = m.type === 'bind'
    const touchesSource =
      bind &&
      skills !== null &&
      m.source !== '' &&
      (isInside(m.source, skills.root) || isInside(skills.root, m.source))
    if (!touchesTarget && !touchesSource) continue
    const ok =
      skills !== null &&
      bind &&
      m.readonly &&
      samePath(m.source, skills.dir) &&
      target === skillsTarget
    if (!ok) {
      throw new MountSecurityError(
        `不允許的掛載「${value}」：共用技能庫只能把 skills/published 以唯讀方式掛到 ${skillsTarget}，不能掛整個技能庫或可寫`,
      )
    }
    count++
    if (count > 1) throw new MountSecurityError('共用技能庫只能掛一次')
  }
}

/**
 * 安全規則（docs「建置決定」→ 角色共用與長期記憶 ①）：
 * 不可以把主機的 ~/.claude/ 整個掛進容器；唯一允許碰到 .claude 的掛載，
 * 是「設定指定的那一個憑證檔」、唯讀、bind、目標檔名是 .credentials.json。
 * 產生 docker 參數後一定先過這關才執行。
 */
export function assertSafeMounts(args: readonly string[], credentialsFile: string | null): void {
  for (let i = 0; i < args.length; i++) {
    const flag = args[i] ?? ''
    if (
      flag === '-v' ||
      flag === '--volume' ||
      flag.startsWith('-v=') ||
      flag.startsWith('--volume=')
    ) {
      // 一律用 --mount：-v 在 Windows 路徑（有冒號）上容易解析錯，也難以檢查
      throw new MountSecurityError('不允許用 -v／--volume 掛載，請用 --mount')
    }
    let value: string | undefined
    if (flag === '--mount') value = args[i + 1]
    else if (flag.startsWith('--mount=')) value = flag.slice('--mount='.length)
    if (value === undefined) continue
    const m = parseMountArg(value)
    if (!hasClaudeSegment(m.source) && !hasClaudeSegment(m.target)) continue
    const ok =
      credentialsFile !== null &&
      m.type === 'bind' &&
      m.readonly &&
      resolve(m.source) === resolve(credentialsFile) &&
      basename(m.target) === CREDENTIALS_FILENAME &&
      basename(m.source) !== '.claude'
    if (!ok) {
      throw new MountSecurityError(
        `不允許的掛載「${value}」：.claude 只能以唯讀方式掛「設定指定的單一憑證檔」，不可以掛整個資料夾`,
      )
    }
  }
}

/** docker 的錯誤訊息轉成中文說明 */
function explain(action: string, result: CommandResult): string {
  const raw = (result.stderr || result.stdout).trim()
  let hint = ''
  if (
    /error during connect|cannot connect to the docker daemon|dockerDesktopLinuxEngine|the system cannot find the file specified/i.test(
      raw,
    )
  ) {
    hint = '連不到 Docker（Docker Desktop 有開嗎？）'
  } else if (/ENOENT|not recognized|command not found/i.test(raw) || result.code === 127) {
    hint = '找不到 docker 指令（PAO_DOCKER_BIN 設定對嗎？）'
  } else if (/no such image|pull access denied|unable to find image/i.test(raw)) {
    hint = '找不到公司映像檔，請先執行 npm run docker:build-image'
  } else if (/already in use/i.test(raw)) {
    hint = '容器名稱已被使用'
  }
  return `${action}失敗${hint ? `：${hint}` : ''}（docker 訊息：${raw || `結束代碼 ${result.code}`}）`
}

function isNoSuchObject(result: CommandResult): boolean {
  return /no such (container|object|volume)/i.test(result.stderr + result.stdout)
}

function assertSafeHostPath(p: string, what: string): void {
  // --mount 以逗號分隔欄位，路徑裡有逗號或引號會被解析錯
  if (/[,"\n\r]/.test(p)) throw new DockerError(`${what}路徑不能包含逗號、引號或換行：${p}`)
}

/**
 * 每家公司一個 Docker 容器的建立／啟動／停止／刪除／狀態。
 * 只透過 CommandRunner 呼叫 docker CLI，測試時可換成假的。
 */
export class DockerManager {
  private readonly settings: DockerSettings
  private readonly run: CommandRunner
  /** #103：選用環境的映像檔變體（第一次用到才建） */
  readonly images: EnvImages

  constructor(
    settings: DockerSettings,
    run: CommandRunner,
    log?: (level: 'info' | 'warn' | 'error', message: string, data?: object) => void,
  ) {
    this.settings = settings
    this.run = run
    this.images = new EnvImages({
      bin: settings.bin,
      baseImage: settings.image,
      contextDir: settings.envContextDir ?? resolve('docker', 'company-env'),
      run,
      ...(log ? { log } : {}),
    })
  }

  get enabled(): boolean {
    return this.settings.enabled
  }

  containerName(companyId: string): string {
    return `${this.settings.namePrefix}-company-${companyId}`
  }

  /** 這家公司容器自己的家目錄（容器裡的 ~/.claude 等都在這，屬於這家公司） */
  homeVolumeName(companyId: string): string {
    return `${this.settings.namePrefix}-company-${companyId}-home`
  }

  private labels(companyId: string): string[] {
    return ['--label', `${LABEL_MANAGED}=true`, '--label', `${LABEL_COMPANY}=${companyId}`]
  }

  /** 產生 `docker create` 的參數（不執行）；測試用來檢查掛載 */
  buildCreateArgs(target: ContainerTarget): string[] {
    const { companyId, workspaceDir } = target
    const s = this.settings
    assertSafeHostPath(workspaceDir, '工作區')
    const args = [
      'create',
      '--name',
      this.containerName(companyId),
      '--hostname',
      `company-${companyId}`.slice(0, 63),
      ...this.labels(companyId),
      '--mount',
      `type=bind,source=${resolve(workspaceDir)},target=${s.containerWorkspace}`,
      '--mount',
      `type=volume,source=${this.homeVolumeName(companyId)},target=${s.containerHome}`,
    ]
    if (s.credentialsFile !== null) {
      assertSafeHostPath(s.credentialsFile, '憑證檔')
      args.push(
        '--mount',
        `type=bind,source=${resolve(s.credentialsFile)},target=${s.containerHome}/.claude/${CREDENTIALS_FILENAME},readonly`,
      )
    }
    if (s.skills) {
      // 共用技能庫（#69）：只有已放進技能庫的版本，唯讀
      assertSafeHostPath(s.skills.dir, '技能庫')
      args.push(
        '--mount',
        `type=bind,source=${resolve(s.skills.dir)},target=${s.skills.target},readonly`,
      )
    }
    for (const [k, v] of Object.entries(target.env ?? {})) {
      if (!/^[A-Z][A-Z0-9_]{0,40}$/.test(k) || !/^[A-Za-z0-9.,_-]{0,100}$/.test(v)) {
        throw new DockerError(`容器的環境變數格式不對：${k}`)
      }
      args.push('--env', `${k}=${v}`)
    }
    args.push('--workdir', s.containerWorkspace, '--init', target.image ?? s.image)
    assertSafeMounts(args, s.credentialsFile)
    assertSafeSkillsMounts(args, s.skills ?? null)
    return args
  }

  private async exec(action: string, args: string[]): Promise<CommandResult> {
    const result = await this.run(this.settings.bin, args)
    if (result.code !== 0) throw new DockerError(explain(action, result), result)
    return result
  }

  /** Docker 能不能用（daemon 有沒有在跑） */
  async isAvailable(): Promise<boolean> {
    if (!this.enabled) return false
    const result = await this.run(this.settings.bin, ['version', '--format', '{{.Server.Version}}'])
    return result.code === 0 && result.stdout.trim() !== ''
  }

  /** 憑證必須是一個存在的「檔案」，不能是資料夾 */
  private async checkCredentialsFile(): Promise<void> {
    const file = this.settings.credentialsFile
    if (file === null) return
    let info
    try {
      info = await stat(file)
    } catch {
      throw new DockerError(
        `找不到 Claude 憑證檔「${file}」。請確認已登入 Claude Code，或用 PAO_CLAUDE_CREDENTIALS_FILE 指定（設成 none 表示不掛憑證）`,
      )
    }
    if (!info.isFile()) {
      throw new MountSecurityError(
        `PAO_CLAUDE_CREDENTIALS_FILE 必須是單一檔案，不能是資料夾：${file}`,
      )
    }
  }

  /** 建立這家公司的容器（工作區資料夾、家目錄 volume、容器），不啟動 */
  async create(target: ContainerTarget): Promise<string> {
    this.assertEnabled()
    const args = this.buildCreateArgs(target)
    await this.checkCredentialsFile()
    await mkdir(target.workspaceDir, { recursive: true })
    if (this.settings.skills) await mkdir(this.settings.skills.dir, { recursive: true })
    await this.exec('檢查映像檔', [
      'image',
      'inspect',
      '--format',
      '{{.Id}}',
      target.image ?? this.settings.image,
    ])
    await this.exec('建立 volume', [
      'volume',
      'create',
      ...this.labels(target.companyId),
      this.homeVolumeName(target.companyId),
    ])
    const result = await this.exec('建立容器', args)
    return result.stdout.trim()
  }

  async start(companyId: string): Promise<void> {
    this.assertEnabled()
    await this.exec('啟動容器', ['start', this.containerName(companyId)])
  }

  async stop(companyId: string): Promise<void> {
    this.assertEnabled()
    await this.exec('停止容器', ['stop', '--time', '10', this.containerName(companyId)])
  }

  /** `docker exec` 參數：在容器裡把工作區初始化成 git 倉庫（測試用來檢查） */
  buildInitWorkspaceRepoArgs(companyId: string): string[] {
    return [
      'exec',
      '--workdir',
      this.settings.containerWorkspace,
      this.containerName(companyId),
      'sh',
      '-c',
      WORKSPACE_REPO_SCRIPT,
    ]
  }

  /**
   * 工作區還不是 git 倉庫就初始化：主線 main＋一個空的初始提交（整合試跑 #70：以前工作區不是 git 倉庫，
   * 開發部門自己 `git init` 在工作分支上，沒有 main，審查部門沒有東西可以合併）。
   * 已經是 git 倉庫就不動。失敗不丟錯（不讓開公司失敗），回傳結果由呼叫端記錄。
   */
  async initWorkspaceRepo(companyId: string): Promise<{ ok: boolean; result: string }> {
    if (!this.enabled) return { ok: false, result: 'docker 沒開' }
    const r = await this.run(this.settings.bin, this.buildInitWorkspaceRepoArgs(companyId))
    if (r.code !== 0) return { ok: false, result: explain('初始化工作區 git 倉庫', r) }
    return { ok: true, result: r.stdout.trim() }
  }

  /**
   * #103：確認容器裡測試用的 PostgreSQL 有在跑（映像檔的啟動指令已經開過一次；這裡等它好、沒開就開）。
   * 以容器裡的一般使用者執行，不需要 root。失敗不丟錯，回原因
   */
  async ensurePostgres(companyId: string): Promise<{ ok: boolean; result: string }> {
    if (!this.enabled) return { ok: false, result: 'docker 沒開' }
    const r = await this.run(
      this.settings.bin,
      ['exec', this.containerName(companyId), PG_ENSURE_COMMAND],
      { timeoutMs: 240_000 },
    )
    const out = (r.stdout.trim().split(/\r?\n/).at(-1) ?? '').trim()
    if (r.code !== 0) {
      return {
        ok: false,
        result: (r.stderr || r.stdout).trim().slice(-400) || `結束代碼 ${r.code}`,
      }
    }
    return { ok: true, result: out }
  }

  /** #103：在容器裡實際查有哪些工具、什麼版本（給「這家公司的環境」用）；查不到回 null */
  async probeEnvironment(
    companyId: string,
  ): Promise<{ image: string; tools: Record<string, string> } | null> {
    if (!this.enabled) return null
    const name = this.containerName(companyId)
    const r = await this.run(this.settings.bin, ['exec', name, 'sh', '-c', ENV_PROBE_SCRIPT])
    if (r.code !== 0) return null
    const tools = parseEnvProbe(r.stdout)
    if (Object.keys(tools).length === 0) return null
    const img = await this.run(this.settings.bin, [
      'container',
      'inspect',
      '--format',
      '{{.Config.Image}}',
      name,
    ])
    return { image: img.code === 0 ? img.stdout.trim().slice(0, 300) : '', tools }
  }

  /**
   * 刪除容器。工作區資料夾一定保留；家目錄 volume 預設保留，removeVolume 才刪。
   * 容器本來就不存在不算錯。
   */
  async remove(companyId: string, options: { removeVolume?: boolean } = {}): Promise<void> {
    this.assertEnabled()
    const result = await this.run(this.settings.bin, [
      'rm',
      '--force',
      this.containerName(companyId),
    ])
    if (result.code !== 0 && !isNoSuchObject(result)) {
      throw new DockerError(explain('刪除容器', result), result)
    }
    if (options.removeVolume) {
      const vol = await this.run(this.settings.bin, [
        'volume',
        'rm',
        this.homeVolumeName(companyId),
      ])
      if (vol.code !== 0 && !isNoSuchObject(vol))
        throw new DockerError(explain('刪除 volume', vol), vol)
    }
  }

  /** 容器狀態；找不到容器回 missing，關掉 Docker 回 disabled */
  async status(companyId: string): Promise<ContainerState> {
    if (!this.enabled) return 'disabled'
    const result = await this.run(this.settings.bin, [
      'container',
      'inspect',
      '--format',
      '{{.State.Status}}',
      this.containerName(companyId),
    ])
    if (result.code !== 0) {
      if (isNoSuchObject(result)) return 'missing'
      throw new DockerError(explain('查詢容器狀態', result), result)
    }
    const state = result.stdout.trim()
    return (CONTAINER_STATES as readonly string[]).includes(state)
      ? (state as ContainerState)
      : 'error'
  }

  private assertEnabled(): void {
    if (!this.enabled) throw new DockerError('Docker 已在設定中關閉（PAO_DOCKER_ENABLED=false）')
  }
}
