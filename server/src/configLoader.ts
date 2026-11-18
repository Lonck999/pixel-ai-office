import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CONFIG_FILES, formatConfigErrors, validateCompanyConfig } from '@pixel-ai-office/shared'
import type { CompanyConfig, ConfigError, ConfigFileKey } from '@pixel-ai-office/shared'
import { checkPromptFiles } from './departments/instructions.ts'

/** 設定檔讀不到、不是 JSON 或驗證沒過 */
export class ConfigLoadError extends Error {
  override name = 'ConfigLoadError'
  readonly dir: string
  readonly errors: ConfigError[]
  constructor(dir: string, errors: ConfigError[]) {
    super(`公司設定「${dir}」有 ${errors.length} 個問題：\n${formatConfigErrors(errors)}`)
    this.dir = dir
    this.errors = errors
  }
}

/**
 * 讀一個公司設定資料夾（company.json、departments.json、flows.json、layout.json，以及 prompts/ 下的工作說明），
 * 驗證格式與彼此的引用；有錯就丟 ConfigLoadError，訊息是中文、指出檔案與位置。
 */
export async function loadCompanyConfigDir(dir: string): Promise<CompanyConfig> {
  const errors: ConfigError[] = []
  const raw: Partial<Record<ConfigFileKey, unknown>> = {}
  for (const [key, file] of Object.entries(CONFIG_FILES) as Array<[ConfigFileKey, string]>) {
    let text: string
    try {
      text = await readFile(join(dir, file), 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      errors.push({
        file,
        path: '（檔案）',
        message: code === 'ENOENT' ? '找不到這個檔案' : `讀不到檔案（${code ?? String(err)}）`,
      })
      continue
    }
    try {
      // 去掉 UTF-8 BOM（Windows 記事本存檔常會加）
      raw[key] = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown
    } catch (err) {
      errors.push({ file, path: '（檔案）', message: `不是正確的 JSON：${(err as Error).message}` })
    }
  }
  if (errors.length > 0) throw new ConfigLoadError(dir, errors)
  const result = validateCompanyConfig(raw as Record<ConfigFileKey, unknown>)
  if (!result.ok) throw new ConfigLoadError(dir, result.errors)
  // 每個部門（與有自己工作說明的 agent）引用的工作說明檔都要存在（#65）
  const promptErrors = await checkPromptFiles(dir, result.config.departments)
  if (promptErrors.length > 0) throw new ConfigLoadError(dir, promptErrors)
  return result.config
}
