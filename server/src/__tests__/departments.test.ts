import { cp, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeJobOptionsSchema } from '@pixel-ai-office/shared'
import { StoreCompanyDirectory } from '../agents/companyDirectory.ts'
import { CompanyStore } from '../companies/companyStore.ts'
import { REPO_ROOT } from '../config.ts'
import { ConfigLoadError, loadCompanyConfigDir } from '../configLoader.ts'
import { checkPromptFiles, claudeJobOptionsFor, promptRefs } from '../departments/instructions.ts'

const templateDir = join(REPO_ROOT, 'config', 'defaults')
let tmp: string

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'pao-dept-'))
  await cp(templateDir, tmp, { recursive: true })
})
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

// 測試裡直接改 JSON 物件，用寬鬆型別比較好寫
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

async function editDepartments(fn: (d: Loose) => void): Promise<void> {
  const p = join(tmp, 'departments.json')
  const data = JSON.parse(await readFile(p, 'utf8')) as Loose
  fn(data)
  await writeFile(p, JSON.stringify(data))
}

async function loadErrors(): Promise<string[]> {
  try {
    await loadCompanyConfigDir(tmp)
    return []
  } catch (err) {
    if (!(err instanceof ConfigLoadError)) throw err
    return err.errors.map((e) => `${e.path} ${e.message}`)
  }
}

describe('部門工作說明檔（#65）', () => {
  it('預設設定：10 個部門都有工作說明檔與工具權限設定，檔案都在', async () => {
    const cfg = await loadCompanyConfigDir(templateDir)
    expect(cfg.departments.departments).toHaveLength(10)
    expect(await checkPromptFiles(templateDir, cfg.departments)).toEqual([])
    const paths = promptRefs(cfg.departments).map((r) => r.path)
    expect(paths).toEqual(
      expect.arrayContaining([
        'prompts/_preamble.md',
        'prompts/pm.md',
        'prompts/research.md',
        'prompts/requirement-research.md',
        'prompts/tech-research.md',
      ]),
    )
  })

  it('找不到工作說明檔 → 中文錯誤指出部門與檔案', async () => {
    await unlink(join(tmp, 'prompts', 'review.md'))
    const errors = await loadErrors()
    expect(errors).toEqual([
      expect.stringMatching(/departments\[8\]\.prompt 找不到工作說明檔「prompts\/review\.md」/),
    ])
  })

  it('agent 自己的工作說明檔也要存在；空檔案也算錯', async () => {
    await unlink(join(tmp, 'prompts', 'tech-research.md'))
    await writeFile(join(tmp, 'prompts', 'pm.md'), '')
    const errors = await loadErrors()
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('agents[1].prompt 找不到工作說明檔「prompts/tech-research.md」'),
        expect.stringContaining('工作說明檔「prompts/pm.md」是空的'),
      ]),
    )
  })

  it('工具權限設定不存在 → 中文錯誤列出可用的', async () => {
    await editDepartments((d) => {
      d.departments[0].toolProfile = 'nope'
    })
    const errors = await loadErrors()
    expect(errors).toEqual([
      expect.stringContaining('工具權限設定「nope」不存在於 toolProfiles（可用：pm、'),
    ])
  })

  it('工作說明路徑不能跳出 prompts/', async () => {
    await editDepartments((d) => {
      d.departments[0].prompt = 'prompts/../company.json'
    })
    expect((await loadErrors()).join('\n')).toContain('工作說明檔要寫成 prompts/<檔名>.md')
  })

  it('新增部門只要設定＋工作說明檔，不用改程式', async () => {
    await writeFile(join(tmp, 'prompts', 'security.md'), '# 資安部門\n\n檢查個資與對外服務。')
    await editDepartments((d) => {
      d.departments.push({
        id: 'security',
        name: '資安',
        agents: [{ id: 'security-1', name: '資安員', role: '檢查資安' }],
        toolProfile: 'review',
        prompt: 'prompts/security.md',
        deliverableFormat: 'review-notes',
      })
    })
    const layoutPath = join(tmp, 'layout.json')
    const layout = JSON.parse(await readFile(layoutPath, 'utf8')) as {
      grid: { width: number; height: number }
      zones: Array<Record<string, unknown>>
    }
    layout.grid.height += 4
    layout.zones.push({
      id: 'zone-security',
      name: '資安',
      kind: 'department',
      department: 'security',
      x: 0,
      y: layout.grid.height - 4,
      w: 4,
      h: 4,
      seats: [{ x: 1, y: layout.grid.height - 3 }],
    })
    await writeFile(layoutPath, JSON.stringify(layout))
    const errors = await loadErrors()
    expect(errors).toEqual([])
    const cfg = await loadCompanyConfigDir(tmp)
    const o = await claudeJobOptionsFor(tmp, cfg.departments, 'security', 'security-1')
    expect(o?.appendSystemPrompt).toContain('檢查個資與對外服務')
    expect(o?.toolProfile?.id).toBe('review')
  })
})

describe('claude 模式的部門設定（工作說明＋工具權限＋交付格式）', () => {
  it('每個部門、每個 agent 都組得出來，且通過 runner 的格式檢查', async () => {
    const cfg = await loadCompanyConfigDir(templateDir)
    for (const d of cfg.departments.departments) {
      for (const a of d.agents) {
        const o = await claudeJobOptionsFor(templateDir, cfg.departments, d.id, a.id)
        expect(o, `${d.id}/${a.id}`).not.toBeNull()
        expect(claudeJobOptionsSchema.safeParse(o).success).toBe(true)
        expect(o!.appendSystemPrompt).toContain('# 共同規則')
        // #88：agent 自己的交付格式優先（架構師 architecture-doc、排程規劃師 schedule）
        const formatId = a.deliverableFormat ?? d.deliverableFormat
        expect(o!.appendSystemPrompt).toContain(`formatId = "${formatId}"`)
        expect(o!.appendSystemPrompt).toContain('剛好一個 ```json 區塊')
        expect(o!.expectedFormatId).toBe(formatId)
        expect(o!.toolProfile?.id).toBe(a.toolProfile ?? d.toolProfile)
        expect(o!.canContactUser).toBe(d.permissions.canContactUser)
        expect(o!.appendSystemPrompt.length).toBeLessThan(80_000)
      }
    }
  })

  it('資料蒐集部：兩個 agent 各帶自己的工作說明', async () => {
    const cfg = await loadCompanyConfigDir(templateDir)
    const req = await claudeJobOptionsFor(
      templateDir,
      cfg.departments,
      'research',
      'requirement-research',
    )
    const tech = await claudeJobOptionsFor(
      templateDir,
      cfg.departments,
      'research',
      'tech-research',
    )
    expect(req!.appendSystemPrompt).toContain('需求資料蒐集 agent')
    expect(req!.appendSystemPrompt).not.toContain('你的工作：技術資料蒐集')
    expect(tech!.appendSystemPrompt).toContain('costAndLicense')
    expect(tech!.promptFile).toBe('prompts/research.md + prompts/tech-research.md')
    // 六條新鮮度規則都在
    for (const s of ['兩個日期', '官方來源', '兩個來源', '新鮮度', '30 天', '90 天', '查不到']) {
      expect(req!.appendSystemPrompt).toContain(s)
    }
  })

  it('StoreCompanyDirectory 從公司自己的設定讀（除錯頁也拿得到工具與檔名）', async () => {
    const data = await mkdtemp(join(tmpdir(), 'pao-dept-store-'))
    try {
      const store = new CompanyStore(join(data, 'companies'))
      await cp(templateDir, store.configDir('acme'), { recursive: true })
      const dir = new StoreCompanyDirectory(store, (id) => `pao-company-${id}`)
      const depts = await dir.departments('acme')
      expect(depts.find((d) => d.id === 'research')).toMatchObject({
        toolProfile: 'research',
        sdkTools: ['WebSearch', 'WebFetch', 'Read'],
      })
      const o = await dir.claudeOptions({
        companyId: 'acme',
        departmentId: 'review',
        agentId: 'review-1',
      })
      expect(o?.toolProfile?.bash.policy).toBe('allowlist')
      // 沒給平台設定：沿用 claudeJobOptionsFor 的預設
      expect(o?.model).toBeNull()
      // 平台設定（PAO_CLAUDE_MAX_TURNS、PAO_CLAUDE_MODEL）會帶進每個部門的 SDK options
      const limited = new StoreCompanyDirectory(store, (id) => `pao-company-${id}`, {
        maxTurns: 8,
        model: 'claude-haiku-4-5',
      })
      expect(
        await limited.claudeOptions({
          companyId: 'acme',
          departmentId: 'review',
          agentId: 'review-1',
        }),
      ).toMatchObject({ maxTurns: 8, model: 'claude-haiku-4-5' })
      expect(
        await dir.claudeOptions({ companyId: 'acme', departmentId: 'review', agentId: 'x' }),
      ).toBeNull()
    } finally {
      await rm(data, { recursive: true, force: true })
    }
  })
})
