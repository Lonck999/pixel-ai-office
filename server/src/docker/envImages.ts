import {
  COMPANY_ENV_IDS,
  ENV_IMAGE_LABEL_BASE_ID,
  envImageBuildArgs,
  envImageTag,
  envSetName,
  normalizeEnvs,
} from '@pixel-ai-office/shared'
import type { CompanyEnvId, EnvImageInfo } from '@pixel-ai-office/shared'
import type { CommandResult, CommandRunner } from './commandRunner.ts'

/**
 * 公司容器的映像檔變體（看板 #103，docs/20_容器環境說明.md）：一組選用環境一個映像檔，
 * 以基礎映像檔為底（docker/company-env/Dockerfile），**第一次有公司用到時才建**。
 * 變體的標籤記著它是從哪一個基礎映像檔建的；基礎映像檔重建之後（agent-runner 換了），下次用到會重建變體。
 */

/** 建映像檔失敗（訊息是給使用者看的中文說明） */
export class EnvImageError extends Error {
  override name = 'EnvImageError'
  readonly result: CommandResult | undefined
  constructor(message: string, result?: CommandResult) {
    super(message)
    this.result = result
  }
}

export interface EnvImagesOptions {
  bin: string
  /** 基礎映像檔（PAO_DOCKER_IMAGE） */
  baseImage: string
  /** docker/company-env 資料夾 */
  contextDir: string
  run: CommandRunner
  /** 建一個變體最多等多久（預設 30 分鐘） */
  buildTimeoutMs?: number
  log?: (level: 'info' | 'warn' | 'error', message: string, data?: object) => void
  now?: () => number
}

export interface EnsureResult {
  image: string
  /** true = 這次真的建了（第一次用到、或基礎映像檔換了） */
  built: boolean
  seconds: number
  /** true = 之前建過，這次是因為基礎映像檔重建過才重建 */
  rebuilt?: boolean
}

/** 所有非空的環境組合（照固定順序） */
export function allEnvSets(): CompanyEnvId[][] {
  const out: CompanyEnvId[][] = []
  const n = COMPANY_ENV_IDS.length
  for (let mask = 1; mask < 1 << n; mask++) {
    out.push(COMPANY_ENV_IDS.filter((_, i) => (mask & (1 << i)) !== 0))
  }
  return out.sort((a, b) => a.length - b.length)
}

function lastLines(r: CommandResult, max = 12): string {
  const text = `${r.stdout}\n${r.stderr}`
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== '')
  return text.slice(-max).join('\n').slice(-1500)
}

export class EnvImages {
  private readonly o: EnvImagesOptions
  private readonly building = new Map<string, Promise<EnsureResult>>()

  constructor(options: EnvImagesOptions) {
    this.o = options
  }

  get baseImage(): string {
    return this.o.baseImage
  }

  tagFor(envs: readonly CompanyEnvId[]): string {
    return envImageTag(this.o.baseImage, envs)
  }

  /** 映像檔的 id 與「從哪個基礎映像檔建的」標籤；不存在回 null；連不到 Docker 丟錯 */
  private async inspect(image: string): Promise<{ id: string; baseId: string } | null> {
    const r = await this.o.run(this.o.bin, [
      'image',
      'inspect',
      '--format',
      `{{.Id}}|{{index .Config.Labels "${ENV_IMAGE_LABEL_BASE_ID}"}}`,
      image,
    ])
    if (r.code !== 0) {
      if (/no such image|not found|no such object/i.test(r.stderr + r.stdout)) return null
      throw new EnvImageError(
        `查不到映像檔「${image}」（Docker Desktop 有開嗎？docker 訊息：${(r.stderr || r.stdout).trim().slice(-300)}）`,
        r,
      )
    }
    const [id = '', baseId = ''] = r.stdout.trim().split('|')
    return { id, baseId: baseId === '<no value>' ? '' : baseId }
  }

  private async requireBase(): Promise<string> {
    const base = await this.inspect(this.o.baseImage)
    if (!base) {
      throw new EnvImageError(
        `找不到基礎映像檔「${this.o.baseImage}」，請先在專案資料夾執行 npm run docker:build-image（選用環境的映像檔是以它為底建的）`,
      )
    }
    return base.id
  }

  /** 這一組環境的映像檔現在的狀態（不會建） */
  async state(envs: readonly CompanyEnvId[]): Promise<EnvImageInfo['state']> {
    const list = normalizeEnvs(envs)
    const base = await this.inspect(this.o.baseImage)
    if (list.length === 0) return base ? 'built' : 'missing'
    const variant = await this.inspect(this.tagFor(list))
    if (!variant) return 'missing'
    return base && variant.baseId === base.id ? 'built' : 'stale'
  }

  /** 每一組環境的映像檔狀態（畫面上提示「第一次用到要等幾分鐘」用） */
  async list(): Promise<{ baseBuilt: boolean; images: EnvImageInfo[] }> {
    const base = await this.inspect(this.o.baseImage)
    const images = await Promise.all(
      allEnvSets().map(async (envs): Promise<EnvImageInfo> => {
        const variant = await this.inspect(this.tagFor(envs))
        return {
          envs,
          image: this.tagFor(envs),
          state: !variant ? 'missing' : base && variant.baseId === base.id ? 'built' : 'stale',
        }
      }),
    )
    return { baseBuilt: base !== null, images }
  }

  /**
   * 要用這一組環境：映像檔在而且是從現在的基礎映像檔建的就直接用，不然現在建（同一個標籤同時只建一次）。
   * 建不起來丟 EnvImageError（中文說明＋docker 最後幾行訊息＋怎麼看完整訊息）。
   */
  ensure(
    envs: readonly CompanyEnvId[],
    onProgress: (message: string) => void = () => {},
  ): Promise<EnsureResult> {
    const list = normalizeEnvs(envs)
    const tag = this.tagFor(list)
    const running = this.building.get(tag)
    if (running) {
      onProgress(`「${envSetName(list)}」的映像檔正在建，等它建完`)
      return running
    }
    const p = this.ensureNow(list, tag, onProgress).finally(() => this.building.delete(tag))
    this.building.set(tag, p)
    return p
  }

  private async ensureNow(
    list: CompanyEnvId[],
    tag: string,
    onProgress: (message: string) => void,
  ): Promise<EnsureResult> {
    const now = this.o.now ?? (() => Date.now())
    const log = this.o.log ?? (() => {})
    const baseId = await this.requireBase()
    if (list.length === 0) return { image: tag, built: false, seconds: 0 }
    const variant = await this.inspect(tag)
    if (variant && variant.baseId === baseId) return { image: tag, built: false, seconds: 0 }
    const why = variant ? '基礎映像檔重建過，這一組要跟著重建' : '第一次用到這一組環境'
    const start = now()
    const msg = `開始建「${envSetName(list)}」的映像檔 ${tag}（${why}；通常 1～5 分鐘，要下載套件）`
    onProgress(msg)
    log('info', msg)
    const r = await this.o.run(
      this.o.bin,
      envImageBuildArgs({
        baseImage: this.o.baseImage,
        baseImageId: baseId,
        envs: list,
        contextDir: this.o.contextDir,
      }),
      { timeoutMs: this.o.buildTimeoutMs ?? 30 * 60_000 },
    )
    const seconds = Math.round((now() - start) / 1000)
    if (r.code !== 0) {
      const how = `npm run docker:build-envs -- ${list.join('+')}`
      const message = `「${envSetName(list)}」的映像檔（${tag}）建不起來（花了 ${seconds} 秒）。要連得到網路下載套件、Docker Desktop 要開著。完整訊息可以在專案資料夾執行「${how}」看。docker 最後的訊息：\n${lastLines(r) || `結束代碼 ${r.code}`}`
      log('error', message)
      throw new EnvImageError(message, r)
    }
    const done = `「${envSetName(list)}」的映像檔 ${tag} 建好了（${seconds} 秒）`
    onProgress(done)
    log('info', done)
    return { image: tag, built: true, seconds, rebuilt: variant !== null }
  }
}
