import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FlowCase } from '@pixel-ai-office/shared'
import {
  DockerManager,
  MountSecurityError,
  assertSafeSkillsMounts,
} from '../docker/dockerManager.ts'
import type { DockerSettings } from '../config.ts'
import { DocumentStore } from '../library/documentStore.ts'
import { renderMarkdownSafe } from '../library/markdown.ts'
import { estimateCostUsd, priceFor } from '../library/usageLedger.ts'
import { DEFAULT_PRICING } from '../library/platformSettings.ts'
import { buildApp } from '../app.ts'
import { createHarness, script, settle } from './flowHarness.ts'
import type { Harness, RuleInput } from './flowHarness.ts'

/**
 * #69：技能庫唯讀掛載檢查、共用研究報告（引用與 30／90 天）、文件（存檔、寫進工作區、HTML 安全）、
 * 工作紀錄查詢與保留天數、用量加總與估算費用、API。
 */

let h: Harness | undefined
const tmps: string[] = []

afterEach(async () => {
  await h?.close()
  h = undefined
  for (const t of tmps.splice(0)) await rm(t, { recursive: true, force: true })
})

async function setup(): Promise<Harness> {
  h = await createHarness({}, undefined, { library: true })
  await h.companies.add('alpha')
  await h.companies.add('beta')
  return h
}

async function open(company: string, rules: RuleInput[], title = '報表工具'): Promise<FlowCase> {
  const c = await h!.engine.createCase(company, {
    title,
    idea: '做一個報表工具',
    fake: script(rules),
  })
  return settle(h!, c.id)
}

/* ───────── 技能庫唯讀掛載 ───────── */

describe('技能庫掛進容器：只能唯讀掛 skills/published 到 /opt/skills', () => {
  const root = resolve(tmpdir(), 'pao-data', 'skills')
  const skills = { root, dir: join(root, 'published'), target: '/opt/skills' }
  const base: DockerSettings = {
    enabled: true,
    bin: 'docker',
    image: 'img',
    namePrefix: 'pao',
    credentialsFile: null,
    containerHome: '/home/node',
    containerWorkspace: '/workspace',
    skills,
  }
  const mount = (s: string) => ['--mount', s]

  it('建立容器的參數有唯讀的技能庫掛載', () => {
    const dm = new DockerManager(base, async () => ({ code: 0, stdout: '', stderr: '' }))
    const args = dm.buildCreateArgs({
      companyId: 'alpha',
      workspaceDir: resolve(tmpdir(), 'pao-data', 'ws'),
    })
    const m = args[args.indexOf(`type=bind,source=${skills.dir},target=/opt/skills,readonly`)]
    expect(m).toBeDefined()
    // 關掉時沒有掛
    const off = new DockerManager({ ...base, skills: null }, async () => ({
      code: 0,
      stdout: '',
      stderr: '',
    }))
    expect(
      off.buildCreateArgs({ companyId: 'a', workspaceDir: resolve(tmpdir(), 'w') }).join(' '),
    ).not.toContain('/opt/skills')
  })

  it('擋下：可寫、掛整個技能庫、掛上層資料夾、掛到 /opt/skills 底下、掛兩次、沒開技能庫卻掛', () => {
    const ok = `type=bind,source=${skills.dir},target=/opt/skills,readonly`
    expect(() => assertSafeSkillsMounts(mount(ok), skills)).not.toThrow()
    const bad = [
      `type=bind,source=${skills.dir},target=/opt/skills`,
      `type=bind,source=${skills.dir},target=/opt/skills,readonly=false`,
      `type=bind,source=${root},target=/opt/skills,readonly`,
      `type=bind,source=${join(root, 'library')},target=/opt/skills,readonly`,
      `type=bind,source=${join(root, 'library')},target=/workspace/lib,readonly`,
      `type=bind,source=${resolve(root, '..')},target=/data`,
      `type=bind,source=${skills.dir},target=/opt/skills/sub,readonly`,
      `type=bind,source=${skills.dir},target=/workspace/skills,readonly`,
      `type=volume,source=skills,target=/opt/skills`,
    ]
    for (const b of bad)
      expect(() => assertSafeSkillsMounts(mount(b), skills), b).toThrow(MountSecurityError)
    expect(() => assertSafeSkillsMounts([...mount(ok), ...mount(ok)], skills)).toThrow('只能掛一次')
    expect(() => assertSafeSkillsMounts(mount(ok), null)).toThrow(MountSecurityError)
    // 其他不相干的掛載照常
    expect(() =>
      assertSafeSkillsMounts(
        mount(`type=bind,source=${resolve(tmpdir(), 'ws')},target=/workspace`),
        skills,
      ),
    ).not.toThrow()
  })
})

/* ───────── 共用研究報告 ───────── */

const RESEARCH_QUERY: RuleInput = {
  department: 'requirements',
  nth: 1,
  requests: [
    { kind: 'query', to: 'research', agent: 'requirement-research', ask: '找類似產品比較' },
  ],
}
const TECH_QUERY: RuleInput = {
  department: 'planning',
  nth: 1,
  requests: [{ kind: 'query', to: 'research', agent: 'tech-research', ask: '查套件與費用' }],
}

describe('共用研究報告索引', () => {
  it('A 公司的報告收進索引；B 公司的資料蒐集看得到（唯讀清單）並引用，引用紀錄寫回索引', async () => {
    await setup()
    await open('alpha', [RESEARCH_QUERY, TECH_QUERY])
    const idx = h!.library.research
    const a = idx.list({ companyId: 'alpha' })
    expect(a.map((r) => r.kind).sort()).toEqual(['product', 'tech'])
    expect(a.every((r) => !r.expired && r.ref.startsWith('research:'))).toBe(true)
    expect(a.find((r) => r.kind === 'tech')!.maxAgeDays).toBe(30)
    expect(a.find((r) => r.kind === 'product')!.maxAgeDays).toBe(90)

    const c = await open('beta', [
      { ...TECH_QUERY },
      { department: 'research', agent: 'tech-research', stepKind: 'request', reuseReports: true },
    ])
    // 派給 B 的資料蒐集的提示裡有 A 的報告（唯讀）
    const prompt = h!.launcher.launched.find(
      (l) => l.companyId === 'beta' && h!.manager.peekRun(l.job.runId)?.departmentId === 'research',
    )!.job.prompt
    expect(prompt).toContain('其他公司的研究報告')
    expect(prompt).toContain(a[0]!.ref)
    const reply = c.handoffs.find((x) => x.kind === 'reply' && x.from.departmentId === 'research')!
    const reused = (reply.details as { reusedReports: Array<{ companyId: string }> }).reusedReports
    expect(reused.length).toBeGreaterThan(0)
    expect(reused.every((r) => r.companyId === 'alpha')).toBe(true)
    expect(idx.get(a[0]!.id)!.reusedBy.map((r) => r.companyId)).toContain('beta')
    expect(c.timeline.some((t) => t.type === 'research.reused')).toBe(true)
    expect(c.status).toBe('waiting_plan_approval')
  })

  it('過期：技術報告 31 天後標成過期；沒重新查證就引用 → 平台擋下（當成沒交出合格的交付）', async () => {
    await setup()
    await open('alpha', [TECH_QUERY])
    const idx = h!.library.research
    const rep = idx.list({ companyId: 'alpha', kind: 'tech' })[0]!
    // 報告日期 + 30 天還沒過期，+31 天過期
    h!.clock.t = Date.parse(`${rep.reportDate}T12:00:00Z`) + 30 * 86_400_000
    expect(idx.view(idx.get(rep.id)!).expired).toBe(false)
    h!.clock.advance(86_400_000)
    expect(idx.view(idx.get(rep.id)!).expired).toBe(true)
    const today = h!.clock.now().toISOString().slice(0, 10)
    const base = {
      companyId: 'alpha',
      ref: rep.ref,
      kind: 'tech' as const,
      reportDate: rep.reportDate,
      usedAt: today,
    }
    expect(idx.validateReuse([{ ...base, rechecked: false }]).join()).toContain('超過 30 天')
    expect(idx.validateReuse([{ ...base, rechecked: true }])).toEqual([])
    expect(
      idx.validateReuse([{ ...base, rechecked: true, reportDate: '2020-01-01' }]).join(),
    ).toContain('報告日期')
    expect(idx.validateReuse([{ ...base, rechecked: true, companyId: 'beta' }]).join()).toContain(
      '不是「beta」',
    )

    // 走流程：B 的技術資料蒐集引用過期報告、把 usedAt 寫成報告當天（交付格式本身檢查不出來）、沒重新查證
    // → 平台用今天的日期照索引檢查，擋下：工作沒完成、專案經理找使用者
    const c = await open('beta', [
      TECH_QUERY,
      {
        department: 'research',
        agent: 'tech-research',
        stepKind: 'request',
        reusedReports: [{ ...base, usedAt: rep.reportDate, rechecked: false }],
      },
    ])
    const q = c.questions.find((x) => x.status === 'open')!
    expect(q.kind).toBe('failure')
    expect(q.text).toContain('超過 30 天')
    // 不存在的報告也擋
    expect(
      idx.validateReuse([{ ...base, ref: 'research:nope', rechecked: true }]).join(),
    ).toContain('沒有這份報告')
  })

  it('索引重新啟動後還在（含引用紀錄）', async () => {
    await setup()
    await open('alpha', [TECH_QUERY])
    await h!.restart()
    expect(h!.library.research.list({ companyId: 'alpha' })).toHaveLength(1)
  })
})

/* ───────── 文件 ───────── */

describe('文件部門的文件', () => {
  it('每次文件部門交出就存一版（交接文件＋白話摘要），寫進公司工作區 docs/cases/<案件>/', async () => {
    await setup()
    const c = await open('alpha', [])
    const docs = h!.library.documents
    const list = docs.listCases('alpha')
    expect(list).toHaveLength(1)
    expect(list[0]!.caseId).toBe(c.id)
    const versions = docs.forCase('alpha', c.id)
    expect(versions.length).toBeGreaterThan(0)
    const latest = versions[0]!
    expect(latest.handoverMd).toContain('## 現在做到哪')
    expect(latest.handoverMd).toContain('## 下一步')
    expect(latest.summaryMd).toContain('白話摘要')
    expect(latest.handoverHtml).toContain('<h2>現在做到哪</h2>')
    await docs.flush()
    const ws = join(h!.tmp, 'companies', 'alpha', 'workspace', 'docs', 'cases', c.id)
    expect(await readFile(join(ws, '交接文件.md'), 'utf8')).toBe(latest.handoverMd)
    expect(await readFile(join(ws, '白話摘要.md'), 'utf8')).toBe(latest.summaryMd)
    expect(h!.events.some((e) => e.type === 'documents.updated' && e.caseId === c.id)).toBe(true)
    // 重新啟動後還在
    const n = versions.length
    await h!.restart()
    expect(h!.library.documents.forCase('alpha', c.id)).toHaveLength(n)
  })

  it('HTML 安全：原始 HTML 跳脫、javascript:／data: 連結不能點、圖片不載入', async () => {
    const html = renderMarkdownSafe(
      [
        '<script>alert(1)</script>',
        '<img src=x onerror=alert(1)>',
        '[點我](javascript:alert(1)) [資料](data:text/html,<b>x</b>) [好連結](https://example.com) [相對](docs/a.md)',
        '![追蹤](https://evil.example/pixel.png)',
        '**粗體**',
      ].join('\n\n'),
    )
    expect(html).not.toMatch(/<script/i)
    expect(html).not.toMatch(/<img/i)
    expect(html).not.toMatch(/href="javascript:/i)
    expect(html).not.toMatch(/href="data:/i)
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain(
      'href="https://example.com" rel="noopener noreferrer nofollow" target="_blank"',
    )
    expect(html).toContain('href="docs/a.md"')
    expect(html).toContain('<strong>粗體</strong>')
    // SKILL.md 開頭的 front matter 顯示成程式碼區塊，不是標題
    const fm = renderMarkdownSafe('---\nname: x\ntitle: "<b>t</b>"\n---\n\n# 技能')
    expect(fm).toContain('<pre><code class="language-yaml">name: x')
    expect(fm).not.toContain('<hr>')
    expect(fm).not.toContain('<b>')
    expect(fm).toContain('<h1>技能</h1>')

    const tmp = await mkdtemp(join(tmpdir(), 'pao-docs-'))
    tmps.push(tmp)
    const store = new DocumentStore({ dataDir: tmp, workspaceDirOf: (id) => join(tmp, id, 'ws') })
    store.record({
      companyId: 'alpha',
      caseId: 'case-x',
      caseTitle: '<b>標題</b>',
      handoffId: 'h1',
      runId: null,
      departmentId: 'documentation',
      departmentName: '文件',
      agentId: null,
      details: {
        agentDoc: {
          path: 'docs/交接.md',
          status: '<script>alert("x")</script>做到一半',
          next: ['[下一步](javascript:void 0)'],
          cautions: [],
          decisions: [{ date: '2026-11-19', who: '使用者|管理員', what: 'A', why: 'B' }],
        },
        userSummary: '<iframe src="https://evil"></iframe>白話',
        updatedFiles: [],
      },
      sourceHandoffIds: ['h0'],
    })
    const v = store.forCase('alpha', 'case-x')[0]!
    for (const out of [v.handoverHtml, v.summaryHtml]) {
      expect(out).not.toMatch(/<(script|iframe|b)>/i)
      expect(out).not.toMatch(/href="javascript:/i)
    }
    expect(v.summaryHtml).toContain('&lt;iframe')
    await store.flush()
  })
})

/* ───────── 工作紀錄 ───────── */

describe('工作紀錄查詢與保留天數', () => {
  it('依公司／案件／部門／agent／種類／文字篩選，分頁', async () => {
    await setup()
    const c1 = await open('alpha', [TECH_QUERY])
    await open('beta', [])
    const rec = h!.attached.records
    const all = rec.query({ limit: 500 })
    expect(all.total).toBeGreaterThan(20)
    expect(new Set(all.records.map((r) => r.type))).toEqual(new Set(['run', 'timeline', 'handoff']))
    const alpha = rec.query({ companyId: 'alpha', limit: 500 })
    expect(alpha.records.every((r) => r.companyId === 'alpha')).toBe(true)
    const runs = rec.query({ companyId: 'alpha', caseId: c1.id, type: 'run', limit: 500 })
    expect(runs.records.length).toBeGreaterThan(0)
    expect(runs.records.every((r) => r.type === 'run' && r.caseId === c1.id && r.runId)).toBe(true)
    const research = rec.query({ departmentId: 'research', type: 'run,handoff', limit: 500 })
    expect(research.records.length).toBeGreaterThan(0)
    expect(
      research.records.every(
        (r) => r.departmentId === 'research' || r.toDepartmentId === 'research',
      ),
    ).toBe(true)
    const agent = rec.query({ agentId: 'tech-research', type: 'run' })
    expect(agent.records.every((r) => r.agentId === 'tech-research')).toBe(true)
    const text = rec.query({ q: '規劃書', limit: 500 })
    expect(text.records.every((r) => `${r.title}${r.detail}`.includes('規劃書'))).toBe(true)
    const page = rec.query({ limit: 5, offset: 5 })
    expect(page.records).toHaveLength(5)
    expect(page.records[0]).toEqual(all.records[5])
    expect(() => rec.query({ type: 'bogus' })).toThrow(/type/)
    expect(() => rec.query({ limit: 9999 })).toThrow()
    // 一件工作的完整事件
    const detail = await rec.runDetail(runs.records[0]!.runId!)
    expect(detail.events.some((e) => e.type === 'session.finished')).toBe(true)
  })

  it('保留天數：預設全部保留；設 7 天後只刪超過 7 天、已經結束的工作紀錄檔', async () => {
    await setup()
    await open('alpha', [])
    await h!.manager.flushWrites()
    const rec = h!.attached.records
    expect((await rec.applyRetention()).deleted).toBe(0)
    const dir = join(h!.tmp, 'companies', 'alpha', 'runs')
    await mkdir(dir, { recursive: true })
    const old = join(dir, 'old-run.ndjson')
    const fresh = join(dir, 'fresh-run.ndjson')
    await writeFile(old, '{}\n')
    await writeFile(fresh, '{}\n')
    const clockNow = h!.clock.now().getTime()
    await utimes(old, new Date(clockNow - 10 * 86_400_000), new Date(clockNow - 10 * 86_400_000))
    await utimes(fresh, new Date(clockNow - 86_400_000), new Date(clockNow - 86_400_000))
    expect((await rec.applyRetention()).deleted).toBe(0)
    await h!.library.settings.update({ logRetentionDays: 7 })
    const r = await rec.applyRetention()
    expect(r).toMatchObject({ days: 7 })
    expect(r.deleted).toBeGreaterThanOrEqual(1)
    await expect(readFile(old)).rejects.toThrow()
    expect(await readFile(fresh, 'utf8')).toBe('{}\n')
    await expect(h!.library.settings.update({ logRetentionDays: 0 })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    })
    await h!.library.settings.update({ logRetentionDays: null })
    expect(h!.library.settings.get().logRetentionDays).toBeNull()
  })
})

/* ───────── 用量與費用 ───────── */

describe('用量與估算費用', () => {
  it('依公司／部門／agent／案件／工作／日期加總；訂閱模式不顯示金額，API 模式顯示估算', async () => {
    await setup()
    const c = await open('alpha', [])
    await open('beta', [])
    const u = h!.attached.usage
    const byCompany = u.query({ groupBy: 'company' })
    expect(byCompany.billingMode).toBe('subscription')
    expect(byCompany.estimated).toBe(true)
    expect(byCompany.rows.map((r) => r.key).sort()).toEqual(['alpha', 'beta'])
    const alpha = byCompany.rows.find((r) => r.key === 'alpha')!
    // 假的 play() 每件工作 1000／200／5000／100
    expect(alpha.inputTokens).toBe(alpha.runs * 1000)
    expect(alpha.outputTokens).toBe(alpha.runs * 200)
    expect(alpha.cacheReadTokens).toBe(alpha.runs * 5000)
    expect(alpha.cacheCreationTokens).toBe(alpha.runs * 100)
    expect(alpha.durationMs).toBe(alpha.runs * 5)
    expect(alpha.estimatedCostUsd).toBeNull()
    expect(byCompany.totals.runs).toBe(byCompany.rows.reduce((n, r) => n + r.runs, 0))

    const dept = u.query({ groupBy: 'department', companyId: 'alpha' })
    expect(dept.rows.every((r) => r.key.startsWith('alpha/'))).toBe(true)
    expect(dept.rows.reduce((n, r) => n + r.inputTokens, 0)).toBe(alpha.inputTokens)
    const byCase = u.query({ groupBy: 'case', caseId: c.id })
    expect(byCase.rows).toHaveLength(1)
    expect(byCase.rows[0]!).toMatchObject({
      key: c.id,
      label: '報表工具',
      inputTokens: alpha.inputTokens,
    })
    expect(u.query({ groupBy: 'run', companyId: 'alpha' }).rows).toHaveLength(alpha.runs)
    expect(u.query({ groupBy: 'agent', companyId: 'alpha' }).rows.length).toBeGreaterThan(3)
    const day = u.query({ groupBy: 'day' })
    expect(day.rows).toHaveLength(1)
    expect(u.query({ groupBy: 'day', from: '2099-01-01' }).rows).toHaveLength(0)
    expect(() => u.query({ groupBy: 'bogus' })).toThrow(/groupBy/)

    await h!.library.settings.update({ billingMode: 'api' })
    const money = u.query({ groupBy: 'company' })
    const a2 = money.rows.find((r) => r.key === 'alpha')!
    // 沒回報模型 → 預設模型（claude-sonnet-5-5：2／10／0.1／2.5 美元每百萬）
    const per = (1000 * 2 + 200 * 10 + 5000 * 0.1 + 100 * 2.5) / 1_000_000
    expect(a2.estimatedCostUsd).toBeCloseTo(per * a2.runs, 6)

    // 重新啟動：用量紀錄還在，不會重複算
    const before = u.query({ groupBy: 'company' }).totals
    await h!.restart()
    expect(h!.attached.usage.query({ groupBy: 'company' }).totals).toEqual(before)
  })

  it('價格表：模型名稱前綴對應、找不到用預設模型', () => {
    expect(priceFor(DEFAULT_PRICING, 'claude-opus-5-5-20261101').model).toBe('claude-opus-5-5')
    expect(priceFor(DEFAULT_PRICING, null).model).toBe('claude-sonnet-5-5')
    expect(priceFor(DEFAULT_PRICING, 'unknown').model).toBe('claude-sonnet-5-5')
    expect(
      estimateCostUsd(DEFAULT_PRICING, {
        model: 'claude-opus-5-5',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      }),
    ).toBe(24)
  })
})

/* ───────── API ───────── */

describe('API', () => {
  it('技能庫、研究報告、文件、紀錄、用量、平台設定', async () => {
    await setup()
    const c = await open('alpha', [
      TECH_QUERY,
      {
        department: 'planning',
        nth: 2,
        requests: [{ kind: 'skill', to: 'skills', ask: '需要匯出技能' }],
      },
      {
        department: 'skills',
        stepKind: 'request',
        skill: {
          id: 'xlsx',
          origin: 'external',
          sourceUrl: 'https://example.com/x',
          license: 'MIT',
        },
      },
    ])
    const hh = h!
    const app = buildApp({
      service: {} as never,
      version: 'test',
      dockerEnabled: false,
      library: {
        engine: hh.engine,
        skills: hh.library.skills,
        skillsMounted: true,
        research: hh.library.research,
        documents: hh.library.documents,
        records: hh.attached.records,
        usage: hh.attached.usage,
        settings: hh.library.settings,
      },
    })
    const get = async (url: string) => {
      const r = await app.inject({ method: 'GET', url })
      return { status: r.statusCode, body: r.json() as Record<string, unknown> }
    }
    const list = await get('/api/skills')
    expect(list.status).toBe(200)
    expect(list.body).toMatchObject({
      mount: { target: '/opt/skills', readonly: true, enabled: true },
    })
    expect((await get('/api/skills/xlsx')).body).toMatchObject({
      summary: { status: 'awaiting_approval' },
    })
    expect((await get('/api/skills/xlsx/versions/1.0.0')).body.html).toContain('<h1>')
    expect((await get('/api/skills/none')).status).toBe(404)
    const bad = await app.inject({
      method: 'POST',
      url: '/api/skills/xlsx/approve',
      payload: { bogus: 1 },
    })
    expect(bad.statusCode).toBe(400)
    const ok = await app.inject({ method: 'POST', url: '/api/skills/xlsx/approve', payload: {} })
    expect(ok.statusCode).toBe(200)
    const again = await app.inject({ method: 'POST', url: '/api/skills/xlsx/reject', payload: {} })
    expect(again.statusCode).toBe(409)
    await settle(hh, c.id)
    expect((await get('/api/skills/xlsx')).body).toMatchObject({
      summary: { status: 'published', containerPath: '/opt/skills/xlsx/SKILL.md' },
    })

    const reports = await get('/api/research/reports?excludeCompanyId=beta')
    const rs = reports.body.reports as Array<{ id: string }>
    expect(rs.length).toBe(1)
    expect((await get(`/api/research/reports/${rs[0]!.id}`)).body).toMatchObject({
      report: { details: { queryKind: 'tech' } },
    })
    expect((await get('/api/research/reports?kind=bogus')).status).toBe(400)
    // 研究報告只能讀：沒有修改的 API
    expect(
      (await app.inject({ method: 'PUT', url: `/api/research/reports/${rs[0]!.id}`, payload: {} }))
        .statusCode,
    ).toBe(404)
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/research/reports/${rs[0]!.id}` }))
        .statusCode,
    ).toBe(404)

    const docs = await get('/api/companies/alpha/docs')
    expect((docs.body.cases as unknown[]).length).toBe(1)
    const cd = await get(`/api/companies/alpha/docs/${c.id}`)
    expect((cd.body.documents as Array<{ handoverHtml: string }>)[0]!.handoverHtml).toContain(
      '<h2>',
    )
    expect((await get('/api/companies/alpha/docs/..%2Fx')).status).toBe(400)

    const recs = await get(`/api/records?companyId=alpha&type=run&limit=3`)
    expect(recs.body).toMatchObject({ limit: 3, retention: { days: null } })
    const runId = (recs.body.records as Array<{ runId: string }>)[0]!.runId
    expect(
      ((await get(`/api/records/runs/${runId}`)).body.events as unknown[]).length,
    ).toBeGreaterThan(0)
    expect((await get('/api/records?type=nope')).status).toBe(400)

    const usage = await get('/api/usage?groupBy=department&companyId=alpha')
    expect(usage.body).toMatchObject({
      groupBy: 'department',
      estimated: true,
      billingMode: 'subscription',
    })
    expect((await get('/api/usage?groupBy=x')).status).toBe(400)

    const put = await app.inject({
      method: 'PUT',
      url: '/api/settings/platform',
      payload: { billingMode: 'api', logRetentionDays: 30 },
    })
    expect(put.statusCode).toBe(200)
    expect((await get('/api/settings/platform')).body).toMatchObject({
      settings: { billingMode: 'api', logRetentionDays: 30 },
    })
    const badPut = await app.inject({
      method: 'PUT',
      url: '/api/settings/platform',
      payload: { pricing: { currency: 'USD', defaultModel: 'x', models: {}, note: '' } },
    })
    expect(badPut.statusCode).toBe(400)
    await app.close()
  })
})
