import { join } from 'node:path'
import {
  formatPath,
  platformSettingsSchema,
  platformSettingsUpdateSchema,
} from '@pixel-ai-office/shared'
import type { PlatformSettings } from '@pixel-ai-office/shared'
import { z } from 'zod'
import { ServiceError } from '../companies/companyService.ts'
import { WriteQueue, readJsonFile, writeAtomic } from './fsUtil.ts'

/**
 * 平台設定（#69）：工作紀錄保留天數、計費方式（訂閱只看用量／API 看估算金額）、價格表。
 * 存檔：<資料目錄>/platform-settings.json；沒有檔案就用預設值（也可以用環境變數給初始值）。
 */

/**
 * 預設價格表（每百萬 token、美元）。來源：https://docs.anthropic.com/en/docs/about-claude/pricing
 * （2026-11-19 查）。cacheWrite 用「5 分鐘快取寫入」的價格。**只用來估算**，價格改了請在 /usage 頁或 API 更新。
 */
export const DEFAULT_PRICING: PlatformSettings['pricing'] = {
  currency: 'USD',
  defaultModel: 'claude-sonnet-5-5',
  models: {
    'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
    'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
  note: '價格來源：https://docs.anthropic.com/en/docs/about-claude/pricing（2026-11-19 查）；每百萬 token、美元；快取寫入用 5 分鐘的價格。只是估算，實際以帳單為準',
}

export function defaultPlatformSettings(
  init: { logRetentionDays?: number | null; billingMode?: PlatformSettings['billingMode'] } = {},
): PlatformSettings {
  return {
    schemaVersion: 1,
    logRetentionDays: init.logRetentionDays ?? null,
    billingMode: init.billingMode ?? 'subscription',
    pricing: structuredClone(DEFAULT_PRICING),
  }
}

const zhTW = z.locales.zhTW()

export class PlatformSettingsStore {
  readonly file: string
  private settings: PlatformSettings
  private readonly onWarn: (message: string) => void
  private readonly writes: WriteQueue
  private readonly listeners: Array<(s: PlatformSettings) => void> = []

  constructor(o: {
    dataDir: string
    initial?: Parameters<typeof defaultPlatformSettings>[0]
    onWarn?: (message: string) => void
  }) {
    this.file = join(o.dataDir, 'platform-settings.json')
    this.settings = defaultPlatformSettings(o.initial)
    this.onWarn = o.onWarn ?? (() => {})
    this.writes = new WriteQueue((err) => this.onWarn(`寫入平台設定失敗：${String(err)}`))
  }

  async init(): Promise<void> {
    const raw = await readJsonFile(this.file, this.onWarn)
    if (raw === null) return
    const parsed = platformSettingsSchema.safeParse(raw)
    if (!parsed.success) {
      this.onWarn('platform-settings.json 格式不對，用預設值')
      return
    }
    this.settings = parsed.data
  }

  get(): PlatformSettings {
    return structuredClone(this.settings)
  }

  onChange(fn: (s: PlatformSettings) => void): void {
    this.listeners.push(fn)
  }

  async update(body: unknown): Promise<PlatformSettings> {
    const parsed = platformSettingsUpdateSchema.safeParse(body ?? {}, { error: zhTW.localeError })
    if (!parsed.success) {
      throw new ServiceError(
        400,
        'INVALID_REQUEST',
        '平台設定的資料不對',
        parsed.error.issues.map((i) => ({ path: formatPath(i.path), message: i.message })),
      )
    }
    const u = parsed.data
    if (u.logRetentionDays !== undefined) this.settings.logRetentionDays = u.logRetentionDays
    if (u.billingMode) this.settings.billingMode = u.billingMode
    if (u.pricing) {
      if (!Object.hasOwn(u.pricing.models, u.pricing.defaultModel)) {
        throw new ServiceError(
          400,
          'INVALID_REQUEST',
          `價格表的 defaultModel「${u.pricing.defaultModel}」不在 models 裡`,
        )
      }
      this.settings.pricing = u.pricing
    }
    const snapshot = structuredClone(this.settings)
    await this.writes.push(() => writeAtomic(this.file, `${JSON.stringify(snapshot, null, 2)}\n`))
    for (const fn of this.listeners) fn(this.get())
    return this.get()
  }

  async flush(): Promise<void> {
    await this.writes.flush()
  }
}
