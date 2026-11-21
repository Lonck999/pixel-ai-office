import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConfigError, REPO_ROOT, expandPath, loadServerConfig } from '../config.ts'
import { ConfigLoadError, loadCompanyConfigDir } from '../configLoader.ts'

const defaultsDir = join(REPO_ROOT, 'config', 'defaults')

describe('loadServerConfig', () => {
  it('預設值：只聽本機、資料在專案的 data/、不登入（auth=none，不掛憑證）', () => {
    const home = resolve('/home/tester')
    const c = loadServerConfig({}, home)
    expect(c.host).toBe('127.0.0.1')
    expect(c.port).toBe(3170)
    expect(c.dataDir).toBe(join(REPO_ROOT, 'data'))
    expect(c.configDir).toBe(join(REPO_ROOT, 'config'))
    expect(c.docker.credentialsFile).toBeNull()
    expect(c.docker.enabled).toBe(true)
    expect(c.agents).toMatchObject({
      auth: 'none',
      defaultMode: 'fake',
      maxConcurrent: 3,
      quotaPausePercent: 20,
      launcher: 'auto',
      quotaProvider: 'fake',
      claudeMaxTurns: 30,
      claudeModel: null,
    })
    expect(c.agents.quotaWeeklyPausePercent).toBeNull()
  })

  it('PAO_QUOTA_WEEKLY_PAUSE_PERCENT：每週額度另外的暫停線；不設 = null（跟 PAO_QUOTA_PAUSE_PERCENT 一樣）', () => {
    expect(
      loadServerConfig({ PAO_QUOTA_WEEKLY_PAUSE_PERCENT: '0' }).agents.quotaWeeklyPausePercent,
    ).toBe(0)
    expect(
      loadServerConfig({ PAO_QUOTA_WEEKLY_PAUSE_PERCENT: ' ' }).agents.quotaWeeklyPausePercent,
    ).toBeNull()
    expect(() => loadServerConfig({ PAO_QUOTA_WEEKLY_PAUSE_PERCENT: '101' })).toThrow(
      /PAO_QUOTA_WEEKLY_PAUSE_PERCENT/,
    )
  })

  it('PAO_CLAUDE_MAX_TURNS／PAO_CLAUDE_MODEL：claude 模式每件工作的輪數上限與模型', () => {
    const c = loadServerConfig({
      PAO_CLAUDE_MAX_TURNS: '8',
      PAO_CLAUDE_MODEL: ' claude-haiku-4-5 ',
    })
    expect(c.agents.claudeMaxTurns).toBe(8)
    expect(c.agents.claudeModel).toBe('claude-haiku-4-5')
    expect(() => loadServerConfig({ PAO_CLAUDE_MAX_TURNS: '0' })).toThrow(/PAO_CLAUDE_MAX_TURNS/)
    expect(() => loadServerConfig({ PAO_CLAUDE_MAX_TURNS: 'abc' })).toThrow(/PAO_CLAUDE_MAX_TURNS/)
  })

  it('auth=credentials-file-ro 才掛憑證檔（家目錄的單一檔案）；設 none 會被擋', () => {
    const home = resolve('/home/tester')
    const c = loadServerConfig({ PAO_CLAUDE_AUTH: 'credentials-file-ro' }, home)
    expect(c.docker.credentialsFile).toBe(join(home, '.claude', '.credentials.json'))
    expect(() =>
      loadServerConfig(
        { PAO_CLAUDE_AUTH: 'credentials-file-ro', PAO_CLAUDE_CREDENTIALS_FILE: 'none' },
        home,
      ),
    ).toThrow(ConfigError)
    // oauth-token-env 不掛檔案（token 由 docker exec 的環境變數傳）
    expect(
      loadServerConfig({ PAO_CLAUDE_AUTH: 'oauth-token-env' }, home).docker.credentialsFile,
    ).toBeNull()
  })

  it('agent 設定：錯的值給中文錯誤', () => {
    expect(() => loadServerConfig({ PAO_CLAUDE_AUTH: 'password' })).toThrow(
      /PAO_CLAUDE_AUTH 只能是/,
    )
    expect(() => loadServerConfig({ PAO_MAX_CONCURRENT_AGENTS: '0' })).toThrow(
      /PAO_MAX_CONCURRENT_AGENTS/,
    )
    expect(() => loadServerConfig({ PAO_AGENT_MODE: 'gpt' })).toThrow(/PAO_AGENT_MODE/)
    expect(loadServerConfig({ PAO_MAX_CONCURRENT_AGENTS: '5' }).agents.maxConcurrent).toBe(5)
  })

  it('環境變數覆寫', () => {
    const home = resolve('/home/tester')
    const c = loadServerConfig(
      {
        PAO_PORT: '4000',
        PAO_DATA_DIR: '~/pao-data',
        PAO_DOCKER_ENABLED: 'false',
        PAO_CLAUDE_CREDENTIALS_FILE: 'none',
        PAO_DOCKER_IMAGE: 'my/image:1',
      },
      home,
    )
    expect(c.port).toBe(4000)
    expect(c.dataDir).toBe(join(home, 'pao-data'))
    expect(c.docker.enabled).toBe(false)
    expect(c.docker.credentialsFile).toBeNull()
    expect(c.docker.image).toBe('my/image:1')
  })

  it('第一版拒絕聽非本機位址', () => {
    expect(() => loadServerConfig({ PAO_HOST: '0.0.0.0' })).toThrow(ConfigError)
    expect(() => loadServerConfig({ PAO_HOST: '0.0.0.0' })).toThrow(/只能聽本機/)
  })

  it('錯的值給中文錯誤', () => {
    expect(() => loadServerConfig({ PAO_PORT: 'abc' })).toThrow(/PAO_PORT/)
    expect(() => loadServerConfig({ PAO_DOCKER_ENABLED: 'maybe' })).toThrow(/true 或 false/)
  })

  it('expandPath', () => {
    const home = resolve('/h')
    expect(expandPath('~', home)).toBe(home)
    expect(expandPath('~/x/y', home)).toBe(join(home, 'x', 'y'))
    expect(expandPath('rel', home)).toBe(join(REPO_ROOT, 'rel'))
  })
})

describe('loadCompanyConfigDir', () => {
  let tmp: string
  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'pao-config-test-'))
    await cp(defaultsDir, tmp, { recursive: true })
  })
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it('載入專案附的預設設定', async () => {
    const config = await loadCompanyConfigDir(defaultsDir)
    expect(config.departments.departments).toHaveLength(10)
    expect(config.flows.entryFlow).toBe('requirement-to-plan')
  })

  it('少檔案', async () => {
    await rm(join(tmp, 'layout.json'))
    await expect(loadCompanyConfigDir(tmp)).rejects.toThrow(
      /layout\.json 的 （檔案）：找不到這個檔案/,
    )
  })

  it('不是 JSON', async () => {
    await writeFile(join(tmp, 'flows.json'), '{ 這不是 JSON')
    await expect(loadCompanyConfigDir(tmp)).rejects.toThrow(
      /flows\.json 的 （檔案）：不是正確的 JSON/,
    )
  })

  it('有 BOM 也讀得到', async () => {
    const text = await readFile(join(tmp, 'company.json'), 'utf8')
    await writeFile(join(tmp, 'company.json'), `\uFEFF${text}`)
    await expect(loadCompanyConfigDir(tmp)).resolves.toBeDefined()
  })

  it('引用錯誤：列出所有問題', async () => {
    const flows = JSON.parse(await readFile(join(tmp, 'flows.json'), 'utf8'))
    flows.flows[1].nodes[2].department = 'marketing'
    await writeFile(join(tmp, 'flows.json'), JSON.stringify(flows))
    const err = await loadCompanyConfigDir(tmp).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ConfigLoadError)
    const e = err as ConfigLoadError
    expect(e.errors[0]).toEqual({
      file: 'flows.json',
      path: 'flows[1].nodes[2].department',
      message: '流程「dispatch-to-done」的節點「dev」引用了不存在的部門「marketing」',
    })
    expect(e.message).toContain('有 1 個問題')
  })
})
