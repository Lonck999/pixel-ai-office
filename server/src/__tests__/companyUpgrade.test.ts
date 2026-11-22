import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type {
  ApiErrorResponse,
  CompanyRecord,
  FlowCase,
  PlatformEvent,
  RunStatus,
  UpgradeBlockers,
  UpgradePreviewResponse,
  UpgradeResultResponse,
  UpgradeRollbackResponse,
  UpgradeStatusResponse,
} from '@pixel-ai-office/shared'
import { CONFIG_VERSION_FILE } from '@pixel-ai-office/shared'
import { EventBus } from '../agents/eventBus.ts'
import { buildApp } from '../app.ts'
import { CompanyService } from '../companies/companyService.ts'
import { CompanyStore } from '../companies/companyStore.ts'
import { findBlockers } from '../companies/companyUpgrade.ts'
import type { UpgradeActivity } from '../companies/companyUpgrade.ts'
import { REPO_ROOT } from '../config.ts'
import { loadCompanyConfigDir } from '../configLoader.ts'
import { DockerManager } from '../docker/dockerManager.ts'
import { FakeDocker } from './fakeDocker.ts'
import { LEGACY_TEMPLATE_DIR, TEMPLATE_DIR, createHarness, script, settle } from './flowHarness.ts'
import type { Harness } from './flowHarness.ts'

/**
 * 已開公司一鍵升級到新版部門分工（#89）：預覽差異、有工作在跑就擋、備份與還原（檔案一模一樣）、
 * 保留使用者改的地方、已經是新版就什麼都不做、停在舊關卡的案件、API 錯誤。
 */

const HISTORY_DIR = join(REPO_ROOT, 'config', 'history')
/** #92 之前的預設設定（16 個 agent，#88 版） */
const V2_TEMPLATE_DIR = join(HISTORY_DIR, 'v2-16-agents')
// 每個測試都會複製整份設定資料夾好幾次（Windows 上跟其他測試一起跑時比較慢）
vi.setConfig({ testTimeout: 60_000 })

let tmp: string
let store: CompanyStore
let service: CompanyService
let app: FastifyInstance
let events: PlatformEvent[]
let runs: ReturnType<UpgradeActivity['runs']>
let cases: ReturnType<UpgradeActivity['cases']>
let invalidated: string[]

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'pao-upgrade-'))
  store = new CompanyStore(join(tmp, 'data'))
  const docker = new DockerManager(
    {
      enabled: false,
      bin: 'docker',
      image: 'x',
      namePrefix: 'pao',
      credentialsFile: null,
      containerHome: '/home/node',
      containerWorkspace: '/workspace',
    },
    new FakeDocker().runner,
  )
  const bus = new EventBus()
  events = []
  bus.subscribe((m) => events.push(m.event))
  runs = []
  cases = []
  invalidated = []
  let t = Date.parse('2026-11-20T01:00:00.000Z')
  service = new CompanyService({
    store,
    docker,
    template: await loadCompanyConfigDir(TEMPLATE_DIR),
    templateDir: TEMPLATE_DIR,
    bus,
    // 每次呼叫往後 1 秒（備份資料夾名稱與 updatedAt 都不同）
    now: () => new Date((t += 1000)),
    upgrade: {
      historyDir: HISTORY_DIR,
      activity: { runs: () => runs, cases: () => cases },
      afterConfigChange: (id) => {
        invalidated.push(id)
      },
    },
  })
  app = buildApp({ service, version: '0.0.0-test', dockerEnabled: false })
})

afterEach(async () => {
  await app.close()
  await rm(tmp, { recursive: true, force: true })
})

/** 開一家公司，再把設定換成 #88 之前的舊版（模擬 #89 之前開的舊公司：沒有 config-version.json） */
async function legacyCompany(id = 'old', from = LEGACY_TEMPLATE_DIR): Promise<CompanyRecord> {
  const rec = await service.create({ name: `舊公司 ${id}`, id })
  await rm(store.configDir(id), { recursive: true, force: true })
  await cp(from, store.configDir(id), { recursive: true })
  return rec
}

/** #92 之前開的公司（16 個 agent）：設定換成 config/history/v2-16-agents，版本紀錄寫當時的版本 */
async function company16(id = 'c16'): Promise<CompanyRecord> {
  const rec = await legacyCompany(id, V2_TEMPLATE_DIR)
  return rec
}

/** 資料夾裡所有檔案（相對路徑 → 內容） */
async function snapshot(dir: string, rel = ''): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>()
  for (const e of await readdir(join(dir, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) for (const [k, v] of await snapshot(dir, p)) out.set(k, v)
    else out.set(p, await readFile(join(dir, p)))
  }
  return out
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T
}

function runOf(status: RunStatus) {
  return { id: 'run-1', departmentId: 'development', agentId: 'development-1', status }
}

describe('預覽差異', () => {
  it('舊公司（11 個 agent）→ 新版 17 個 agent：新增、拿掉、工具權限、關卡、座位', async () => {
    await legacyCompany()
    const p = await service.previewUpgrade('old')
    expect(p.state).toBe('available')
    expect(p.companyVersion).toBeNull()
    expect(p.baseline).toBe('v1-11-agents')
    expect(p.agentsBefore).toBe(11)
    expect(p.agentsAfter).toBe(17)
    expect(p.agents.added.map((a) => a.id).sort()).toEqual(
      [
        'optimizer',
        'architect',
        'scheduler',
        'ui-ux-designer',
        'interaction-designer',
        'db-engineer',
        'backend-engineer',
        'frontend-engineer',
        'test-engineer',
        'ui-verifier',
      ].sort(),
    )
    expect(p.agents.removed.map((a) => a.id).sort()).toEqual(
      ['design-1', 'development-1', 'planning-1', 'verification-1'].sort(),
    )
    expect(p.agents.renamed).toEqual([])
    expect(p.toolProfiles.added.sort()).toEqual([
      'architecture',
      'database',
      'optimization',
      'testing',
    ])
    expect(p.toolProfiles.changed.sort()).toEqual(['planning', 'review', 'verification'])
    expect(p.agents.added.find((a) => a.id === 'db-engineer')?.toolProfile).toBe('database')
    expect(p.deliverableFormats.added.sort()).toEqual([
      'acceptance-report',
      'architecture-doc',
      'baseline-report',
      'optimization-report',
      'schedule',
    ])
    expect(p.gates.removed).toHaveLength(1)
    expect(p.gates.before.map((g) => g.nodeId)).toEqual(['confirm-plan'])
    expect(p.gates.after.map((g) => g.nodeId)).toEqual(['confirm-architecture'])
    expect(p.flows.map((f) => f.flowId)).toContain('requirement-to-plan')
    const dev = p.seats.find((s) => s.departmentId === 'development')
    expect(dev).toMatchObject({ agentsBefore: 1, agentsAfter: 4 })
    expect(dev!.seatsAfter).toBeGreaterThanOrEqual(4)
    expect(p.prompts.added).toContain('prompts/architect.md')
    expect(p.customised).toBe(false)
    expect(p.conflicts).toEqual([])
    expect(p.blockers.ok).toBe(true)
    expect(p.rollback.available).toBe(false)
    // 預覽不改任何檔案
    expect(await snapshot(store.configDir('old'))).toEqual(await snapshot(LEGACY_TEMPLATE_DIR))
  })

  it('新開的公司已經是新版（state=current，沒有差異）', async () => {
    await service.create({ name: '新公司', id: 'fresh' })
    const v = await readJson<{ configVersion: string; source: string }>(
      join(store.configDir('fresh'), CONFIG_VERSION_FILE),
    )
    expect(v.source).toBe('created')
    const p = await service.previewUpgrade('fresh')
    expect(p.state).toBe('current')
    expect(p.companyVersion).toBe(p.templateVersion)
    expect(p.agents.added).toEqual([])
    expect(p.agents.removed).toEqual([])
  })
})

describe('升級與還原', () => {
  it('有 agent 工作在跑或排隊就擋下（409），不備份也不改檔案', async () => {
    await legacyCompany()
    const before = await snapshot(store.companyDir('old'))
    for (const status of ['running', 'queued', 'paused'] as const) {
      runs = [runOf(status)]
      const p = await service.previewUpgrade('old')
      expect(p.blockers.ok).toBe(false)
      expect(p.blockers.runs).toEqual([
        { runId: 'run-1', departmentId: 'development', agentId: 'development-1', status },
      ])
      await expect(service.upgrade('old')).rejects.toMatchObject({
        statusCode: 409,
        code: 'UPGRADE_BLOCKED',
      })
    }
    expect(await snapshot(store.companyDir('old'))).toEqual(before)
    // 做完的工作不擋
    runs = [runOf('succeeded'), { ...runOf('failed'), id: 'run-2' }]
    expect((await service.previewUpgrade('old')).blockers.ok).toBe(true)
  })

  it('升級前備份；還原後設定資料夾跟升級前一模一樣（逐位元組）；可以再升級', async () => {
    await legacyCompany()
    const configDir = store.configDir('old')
    const before = await snapshot(configDir)

    const r = await service.upgrade('old')
    expect(r.changed).toBe(true)
    expect(r.agentsAfter).toBe(17)
    expect(r.backupId).toBeTruthy()
    expect(invalidated).toEqual(['old'])
    const office = await service.office('old')
    expect(office.departments.flatMap((d) => d.agents)).toHaveLength(17)
    const v = await readJson<{ configVersion: string; source: string; upgradedFrom: null }>(
      join(configDir, CONFIG_VERSION_FILE),
    )
    expect(v).toMatchObject({
      configVersion: r.configVersion,
      source: 'upgraded',
      upgradedFrom: null,
    })
    // 備份就是升級前的檔案
    const backupDir = join(store.companyDir('old'), 'config-backups', r.backupId!)
    expect(await snapshot(join(backupDir, 'config'))).toEqual(before)
    expect((await service.previewUpgrade('old')).state).toBe('current')
    expect((await service.previewUpgrade('old')).rollback).toMatchObject({
      available: true,
      backupId: r.backupId,
      toVersion: null,
    })
    expect(
      events.some(
        (e) =>
          e.type === 'company.updated' && e.change === 'config-upgraded' && e.company.id === 'old',
      ),
    ).toBe(true)

    const back = await service.rollbackUpgrade('old')
    expect(back).toMatchObject({ backupId: r.backupId, configVersion: null, agentsAfter: 11 })
    const after = await snapshot(configDir)
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort())
    for (const [k, buf] of before) expect(after.get(k)!.equals(buf), k).toBe(true)
    expect((await service.office('old')).departments.flatMap((d) => d.agents)).toHaveLength(11)
    expect(
      events.some((e) => e.type === 'company.updated' && e.change === 'config-rolled-back'),
    ).toBe(true)
    expect((await service.previewUpgrade('old')).state).toBe('available')
    // 同一份備份不能還原兩次
    await expect(service.rollbackUpgrade('old')).rejects.toMatchObject({
      statusCode: 409,
      code: 'ALREADY_ROLLED_BACK',
    })

    // 再升級：新的備份
    const again = await service.upgrade('old')
    expect(again.changed).toBe(true)
    expect(again.backupId).not.toBe(r.backupId)
    expect((await service.office('old')).departments.flatMap((d) => d.agents)).toHaveLength(17)
  })

  it('還原時如果有工作在跑也擋下', async () => {
    await legacyCompany()
    await service.upgrade('old')
    runs = [runOf('running')]
    await expect(service.rollbackUpgrade('old')).rejects.toMatchObject({
      statusCode: 409,
      code: 'ROLLBACK_BLOCKED',
    })
  })

  it('已經是新版：升級什麼都不做（不備份、不發事件）；升級過的再按一次也一樣', async () => {
    await service.create({ name: '新公司', id: 'fresh' })
    const before = await snapshot(store.companyDir('fresh'))
    const n = events.length
    const r = await service.upgrade('fresh')
    expect(r).toMatchObject({ changed: false, backupId: null })
    expect(await snapshot(store.companyDir('fresh'))).toEqual(before)
    expect(events.length).toBe(n)

    await legacyCompany()
    await service.upgrade('old')
    const upgraded = await snapshot(store.companyDir('old'))
    expect((await service.upgrade('old')).changed).toBe(false)
    expect(await snapshot(store.companyDir('old'))).toEqual(upgraded)
  })

  it('沒有版本紀錄、但設定跟新版一樣的公司（#89 之前用新版開的）算是新版', async () => {
    await service.create({ name: '新公司', id: 'fresh' })
    await rm(join(store.configDir('fresh'), CONFIG_VERSION_FILE))
    expect((await service.previewUpgrade('fresh')).state).toBe('current')
    expect((await service.upgrade('fresh')).changed).toBe(false)
  })
})

describe('保留使用者改的地方', () => {
  it('名稱、說明、新版沒改過的工具權限、用的人沒換工作的說明檔保留；保留不了的列出來', async () => {
    await legacyCompany()
    const dir = store.configDir('old')
    const deps = await readJson<{
      toolProfiles: Array<{ id: string; allowedTools?: string[] }>
      departments: Array<{
        id: string
        name: string
        agents: Array<{ id: string; name: string; role: string }>
      }>
    }>(join(dir, 'departments.json'))
    const agent = (id: string) =>
      deps.departments.flatMap((d) => d.agents).find((a) => a.id === id)!
    agent('pm-1').name = '阿明經理'
    agent('requirements-1').role = '只做記帳類需求'
    agent('planning-1').name = '老規劃'
    deps.departments.find((d) => d.id === 'review')!.name = '品質審查'
    const devProfile = deps.toolProfiles.find((p) => p.id === 'development')!
    devProfile.allowedTools = [...(devProfile.allowedTools ?? []), 'Bash(npm run lint)']
    const verProfile = deps.toolProfiles.find((p) => p.id === 'verification')! as {
      description?: string
    }
    verProfile.description = '我改過的驗證權限'
    await writeFile(join(dir, 'departments.json'), JSON.stringify(deps, null, 2))
    await writeFile(join(dir, 'prompts', 'pm.md'), '# 我自己的專案經理說明\n')
    await writeFile(join(dir, 'prompts', 'planning.md'), '# 我自己的規劃說明\n')
    await writeFile(join(dir, 'prompts', 'my-notes.md'), '# 我的筆記\n')
    const layout = await readJson<{ grid: object; zones: unknown[] }>(join(dir, 'layout.json'))
    await writeFile(join(dir, 'layout.json'), JSON.stringify({ ...layout }, null, 4) + '\n// x')
    // ↑ 不是合法 JSON：先確認會被擋下，再換成合法但改過的格局
    await expect(service.previewUpgrade('old')).rejects.toMatchObject({ code: 'CONFIG_INVALID' })
    const zones = layout.zones as Array<{ id: string; name: string }>
    zones[0]!.name = '我改的區域名稱'
    await writeFile(join(dir, 'layout.json'), JSON.stringify(layout, null, 2))

    const p = await service.previewUpgrade('old')
    expect(p.customised).toBe(true)
    const kept = p.customisations.filter((c) => c.preserved).map((c) => `${c.kind}:${c.target}`)
    const lost = p.conflicts.map((c) => `${c.kind}:${c.target}`)
    expect(kept).toEqual(
      expect.arrayContaining([
        'agent-name:pm-1',
        'agent-role:requirements-1',
        'department-field:review',
        'tool-profile:development',
        'prompt:prompts/pm.md',
        'prompt:prompts/my-notes.md',
      ]),
    )
    expect(lost).toEqual(
      expect.arrayContaining([
        'agent-name:planning-1',
        'tool-profile:verification',
        'prompt:prompts/planning.md',
        'file:layout.json',
      ]),
    )
    expect(p.conflicts.every((c) => c.reason)).toBe(true)
    // 名稱保留 → 不算改名
    expect(p.agents.renamed).toEqual([])

    const r = await service.upgrade('old')
    expect(r.changed).toBe(true)
    expect(r.notPreserved.map((c) => c.target)).toContain('planning-1')
    const cfg = await loadCompanyConfigDir(dir)
    const agents = cfg.departments.departments.flatMap((d) => d.agents)
    expect(agents).toHaveLength(17)
    expect(agents.find((a) => a.id === 'pm-1')?.name).toBe('阿明經理')
    expect(agents.find((a) => a.id === 'requirements-1')?.role).toBe('只做記帳類需求')
    expect(cfg.departments.departments.find((d) => d.id === 'review')?.name).toBe('品質審查')
    expect(
      cfg.departments.toolProfiles.find((t) => t.id === 'development')?.allowedTools,
    ).toContain('Bash(npm run lint)')
    const tplCfg = await loadCompanyConfigDir(TEMPLATE_DIR)
    expect(cfg.departments.toolProfiles.find((t) => t.id === 'verification')).toEqual(
      tplCfg.departments.toolProfiles.find((t) => t.id === 'verification'),
    )
    expect(await readFile(join(dir, 'prompts', 'pm.md'), 'utf8')).toBe('# 我自己的專案經理說明\n')
    expect(await readFile(join(dir, 'prompts', 'planning.md'))).toEqual(
      await readFile(join(TEMPLATE_DIR, 'prompts', 'planning.md')),
    )
    expect(await readFile(join(dir, 'prompts', 'my-notes.md'), 'utf8')).toBe('# 我的筆記\n')
    expect(await readFile(join(dir, 'layout.json'))).toEqual(
      await readFile(join(TEMPLATE_DIR, 'layout.json')),
    )
    // 升級後是新版（自己改的名稱不會讓它一直顯示「可升級」）
    expect((await service.previewUpgrade('old')).state).toBe('current')
  })
})

describe('案件停在關卡時（每個案件不記自己的流程版本，停在新版沒有的關卡就擋下）', () => {
  let h: Harness
  afterEach(async () => {
    await h?.close()
  })

  it('舊流程：停在規劃書確認 → 擋；確認後停在結案確認 → 可以；進行中 → 擋；結案 → 可以', async () => {
    h = await createHarness()
    await h.companies.add('acme', {
      fakeScenario: script([], { steps: 1 }),
    })
    const legacy = await loadCompanyConfigDir(LEGACY_TEMPLATE_DIR)
    const next = await loadCompanyConfigDir(TEMPLATE_DIR)
    const check = (): UpgradeBlockers =>
      findBlockers({
        runs: [],
        cases: h.engine.allCases(),
        currentFlows: legacy.flows,
        targetFlows: next.flows,
        action: 'upgrade',
      })
    let c = await h.engine.createCase('acme', {
      title: '記帳小工具',
      idea: '做一個記帳的小工具',
      fake: script([]),
    })
    // 剛開案：專案經理、需求還在做 → 進行中
    expect(check().cases[0]?.reason).toContain('案件進行中')
    c = await settle(h, c.id)
    expect(c.status).toBe('waiting_plan_approval')
    const atPlan = check()
    expect(atPlan.ok).toBe(false)
    expect(atPlan.cases).toEqual([
      expect.objectContaining({ caseId: c.id, status: 'waiting_plan_approval' }),
    ])
    expect(atPlan.cases[0]!.reason).toContain('規劃書確認')
    expect(atPlan.reasons[0]).toContain('記帳小工具')

    await h.engine.approvePlan(c.id, {})
    c = await settle(h, c.id)
    expect(c.status).toBe('waiting_close_approval')
    // 結案確認在新舊流程都有（dispatch-to-done 的終點），沒有還沒做完的工作 → 可以升級
    expect(check()).toEqual({ ok: true, reasons: [], runs: [], cases: [] })

    await h.engine.approveClose(c.id)
    c = await settle(h, c.id)
    expect(c.status).toBe('closed')
    expect(check().ok).toBe(true)
  })

  it('新流程：停在架構文件核准 → 升級（同版）可以，還原成舊流程會擋', async () => {
    h = await createHarness()
    await h.companies.add('acme', { template: TEMPLATE_DIR })
    const legacy = await loadCompanyConfigDir(LEGACY_TEMPLATE_DIR)
    const next = await loadCompanyConfigDir(TEMPLATE_DIR)
    let c = await h.engine.createCase('acme', {
      title: '新流程案件',
      idea: '做一個記帳的小工具',
      fake: script([]),
    })
    c = await settle(h, c.id)
    expect(c.status).toBe('waiting_architecture_approval')
    const same = findBlockers({
      runs: [],
      cases: [c],
      currentFlows: next.flows,
      targetFlows: next.flows,
      action: 'upgrade',
    })
    expect(same.ok).toBe(true)
    const back = findBlockers({
      runs: [],
      cases: [c],
      currentFlows: next.flows,
      targetFlows: legacy.flows,
      action: 'rollback',
    })
    expect(back.ok).toBe(false)
    expect(back.cases[0]!.reason).toContain('架構文件核准')
    expect(back.cases[0]!.reason).toContain('還原')
  })
})

describe('#92 16 個 agent 的公司 → 17 個（加優化工程師）', () => {
  it('預覽：基準是 v2-16-agents，只新增優化工程師、工具權限 optimization、交付格式 optimization-report，關卡不變', async () => {
    await company16()
    const p = await service.previewUpgrade('c16')
    expect(p.state).toBe('available')
    expect(p.baseline).toBe('v2-16-agents')
    expect(p.agentsBefore).toBe(16)
    expect(p.agentsAfter).toBe(17)
    expect(p.agents.added.map((a) => a.id)).toEqual(['optimizer'])
    expect(p.agents.added[0]).toMatchObject({
      departmentId: 'development',
      toolProfile: 'optimization',
    })
    expect(p.agents.removed).toEqual([])
    expect(p.agents.renamed).toEqual([])
    expect(p.toolProfiles.added).toEqual(['optimization'])
    expect(p.toolProfiles.changed).toEqual(['testing', 'review'])
    // #94 之後範本還多了整體驗收報告
    expect(p.deliverableFormats.added).toEqual([
      'optimization-report',
      'acceptance-report',
      'baseline-report',
    ])
    // 關卡一樣（架構核准、結案），進行到一半的流程節點也一樣
    expect(p.gates.removed).toEqual([])
    expect(p.gates.added).toEqual([])
    expect(p.seats.find((s) => s.departmentId === 'development')).toMatchObject({
      agentsBefore: 3,
      agentsAfter: 4,
      seatsAfter: 4,
    })
    expect(p.prompts.added).toEqual(['prompts/optimizer.md'])
    expect(p.prompts.updated).toEqual(
      expect.arrayContaining([
        'prompts/development.md',
        'prompts/scheduler.md',
        'prompts/verification.md',
        'prompts/review.md',
      ]),
    )
    expect(p.customised).toBe(false)
    expect(p.blockers.ok).toBe(true)
    // 預覽不改任何檔案
    expect(await snapshot(store.configDir('c16'))).toEqual(await snapshot(V2_TEMPLATE_DIR))
  })

  it('升級 → 17 個 agent（優化工程師有座位）；還原逐位元組一樣、16 個；再升級又是 17 個', async () => {
    await company16()
    const dir = store.configDir('c16')
    const before = await snapshot(dir)
    const r = await service.upgrade('c16')
    expect(r).toMatchObject({ changed: true, agentsAfter: 17 })
    const office = await service.office('c16')
    expect(office.departments.flatMap((d) => d.agents).map((a) => a.id)).toContain('optimizer')
    const layout = await readJson<{ zones: Array<{ seats: Array<{ agent?: string }> }> }>(
      join(dir, 'layout.json'),
    )
    expect(layout.zones.flatMap((z) => z.seats).some((s) => s.agent === 'optimizer')).toBe(true)
    expect(await readFile(join(dir, 'prompts', 'optimizer.md'))).toEqual(
      await readFile(join(TEMPLATE_DIR, 'prompts', 'optimizer.md')),
    )
    expect((await service.previewUpgrade('c16')).state).toBe('current')

    const back = await service.rollbackUpgrade('c16')
    expect(back.agentsAfter).toBe(16)
    const after = await snapshot(dir)
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort())
    for (const [k, buf] of before) expect(after.get(k)!.equals(buf), k).toBe(true)
    expect((await service.office('c16')).departments.flatMap((d) => d.agents)).toHaveLength(16)

    const again = await service.upgrade('c16')
    expect(again).toMatchObject({ changed: true, agentsAfter: 17 })
    expect(again.backupId).not.toBe(r.backupId)
  })

  it('16 個 agent 時改過的：名稱與沒換人用的說明檔保留；開發部門共同說明（多了優化工程師）用新版', async () => {
    await company16()
    const dir = store.configDir('c16')
    const deps = await readJson<{
      departments: Array<{ id: string; agents: Array<{ id: string; name: string }> }>
    }>(join(dir, 'departments.json'))
    deps.departments.flatMap((d) => d.agents).find((a) => a.id === 'backend-engineer')!.name =
      '後端阿華'
    await writeFile(join(dir, 'departments.json'), JSON.stringify(deps, null, 2))
    await writeFile(join(dir, 'prompts', 'backend-engineer.md'), '# 我自己的後端說明\n')
    await writeFile(join(dir, 'prompts', 'development.md'), '# 我自己的開發說明\n')
    const p = await service.previewUpgrade('c16')
    expect(p.customised).toBe(true)
    const kept = p.customisations.filter((c) => c.preserved).map((c) => `${c.kind}:${c.target}`)
    expect(kept).toEqual(
      expect.arrayContaining(['agent-name:backend-engineer', 'prompt:prompts/backend-engineer.md']),
    )
    expect(p.conflicts.map((c) => `${c.kind}:${c.target}`)).toContain(
      'prompt:prompts/development.md',
    )
    await service.upgrade('c16')
    const cfg = await loadCompanyConfigDir(dir)
    const agents = cfg.departments.departments.flatMap((d) => d.agents)
    expect(agents).toHaveLength(17)
    expect(agents.find((a) => a.id === 'backend-engineer')?.name).toBe('後端阿華')
    expect(await readFile(join(dir, 'prompts', 'backend-engineer.md'), 'utf8')).toBe(
      '# 我自己的後端說明\n',
    )
    expect(await readFile(join(dir, 'prompts', 'development.md'))).toEqual(
      await readFile(join(TEMPLATE_DIR, 'prompts', 'development.md')),
    )
  })

  it('16 個 agent 的公司有案件停在架構核准：升級不擋（新舊流程都有這一關）', async () => {
    const legacy = await loadCompanyConfigDir(V2_TEMPLATE_DIR)
    const next = await loadCompanyConfigDir(TEMPLATE_DIR)
    const h = await createHarness()
    try {
      await h.companies.add('acme', { template: V2_TEMPLATE_DIR })
      let c = await h.engine.createCase('acme', { idea: '做一個記帳的小工具', fake: script([]) })
      c = await settle(h, c.id)
      expect(c.status).toBe('waiting_architecture_approval')
      expect(
        findBlockers({
          runs: [],
          cases: [c],
          currentFlows: legacy.flows,
          targetFlows: next.flows,
          action: 'upgrade',
        }).ok,
      ).toBe(true)
    } finally {
      await h.close()
    }
  })
})

describe('#94 17 個 agent（沒有整體驗收）的公司 → 加整體驗收', () => {
  const V3_TEMPLATE_DIR = join(HISTORY_DIR, 'v3-17-agents')

  it('預覽：基準是 v3-17-agents，agent 一樣 17 個，多了整體驗收報告格式、圖 2 流程改了，關卡不變', async () => {
    await legacyCompany('c17', V3_TEMPLATE_DIR)
    const p = await service.previewUpgrade('c17')
    expect(p.state).toBe('available')
    expect(p.baseline).toBe('v3-17-agents')
    expect(p.agentsBefore).toBe(17)
    expect(p.agentsAfter).toBe(17)
    expect(p.agents.added).toEqual([])
    expect(p.agents.removed).toEqual([])
    expect(p.toolProfiles.added).toEqual([])
    expect(p.deliverableFormats.added).toEqual(['acceptance-report', 'baseline-report'])
    expect(p.gates.removed).toEqual([])
    expect(p.gates.added).toEqual([])
    expect(p.flows.map((f) => f.flowId)).toContain('dispatch-to-done')
    expect(p.prompts.updated).toEqual(
      expect.arrayContaining(['prompts/verification.md', 'prompts/test-engineer.md']),
    )
    expect(p.blockers.ok).toBe(true)
    expect(await snapshot(store.configDir('c17'))).toEqual(await snapshot(V3_TEMPLATE_DIR))
  })

  it('升級 → 圖 2 有整體驗收節點；還原逐位元組一樣；再升級', async () => {
    await legacyCompany('c17', V3_TEMPLATE_DIR)
    const dir = store.configDir('c17')
    const before = await snapshot(dir)
    const r = await service.upgrade('c17')
    expect(r).toMatchObject({ changed: true, agentsAfter: 17 })
    const cfg = await loadCompanyConfigDir(dir)
    const f2 = cfg.flows.flows.find((f) => f.id === 'dispatch-to-done')!
    expect(f2.nodes.find((n) => n.id === 'acceptance')).toMatchObject({
      workItems: 'join',
      acceptance: true,
    })
    expect(cfg.departments.deliverableFormats.some((f) => f.id === 'acceptance-report')).toBe(true)
    expect((await service.previewUpgrade('c17')).state).toBe('current')

    await service.rollbackUpgrade('c17')
    const after = await snapshot(dir)
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort())
    for (const [k, buf] of before) expect(after.get(k)!.equals(buf), k).toBe(true)
    expect((await service.upgrade('c17')).changed).toBe(true)
  })

  it('舊流程的案件：停在架構核准或結案確認可以升級；派工中的擋下。升級後停在結案確認的照常結案', async () => {
    const legacy = await loadCompanyConfigDir(V3_TEMPLATE_DIR)
    const next = await loadCompanyConfigDir(TEMPLATE_DIR)
    const h = await createHarness()
    try {
      await h.companies.add('acme', { template: V3_TEMPLATE_DIR })
      const blockers = (c: FlowCase) =>
        findBlockers({
          runs: [],
          cases: [c],
          currentFlows: legacy.flows,
          targetFlows: next.flows,
          action: 'upgrade',
        })
      let c = await h.engine.createCase('acme', { idea: '做一個記帳的小工具', fake: script([]) })
      c = await settle(h, c.id)
      expect(c.status).toBe('waiting_architecture_approval')
      expect(blockers(c).ok).toBe(true)
      await h.engine.approvePlan(c.id, {})
      c = await settle(h, c.id, 30_000)
      expect(c.status).toBe('waiting_close_approval')
      expect(c.acceptanceRounds).toEqual([])
      expect(blockers(c).ok).toBe(true)
      // 換成新流程（有整體驗收）之後，停在結案確認的舊案件照常結案
      await h.companies.add('acme', { template: TEMPLATE_DIR })
      expect((await h.engine.approveClose(c.id)).status).toBe('closed')
      // 新案件走新流程
      let n = await h.engine.createCase('acme', { idea: '第二個', fake: script([]) })
      n = await settle(h, n.id)
      await h.engine.approvePlan(n.id, {})
      n = await settle(h, n.id, 30_000)
      expect(n.acceptanceRounds.map((r) => r.status)).toEqual(['passed'])
    } finally {
      await h.close()
    }
  })
})

describe('API', () => {
  it('upgrade-status、preview、upgrade、rollback 走 HTTP', async () => {
    await legacyCompany('old')
    await service.create({ name: '新公司', id: 'fresh' })
    let res = await app.inject({ method: 'GET', url: '/api/companies/upgrade-status' })
    expect(res.statusCode).toBe(200)
    const status = res.json<UpgradeStatusResponse>()
    expect(status.companies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ companyId: 'old', state: 'available', rollbackAvailable: false }),
        expect.objectContaining({ companyId: 'fresh', state: 'current' }),
      ]),
    )
    res = await app.inject({ method: 'GET', url: '/api/companies/old/upgrade/preview' })
    expect(res.statusCode).toBe(200)
    expect(res.json<UpgradePreviewResponse>().agentsAfter).toBe(17)

    runs = [runOf('running')]
    res = await app.inject({ method: 'POST', url: '/api/companies/old/upgrade' })
    expect(res.statusCode).toBe(409)
    const err = res.json<ApiErrorResponse>().error
    expect(err.code).toBe('UPGRADE_BLOCKED')
    expect(err.message).toContain('agent 工作在跑或排隊')
    expect((err.details as UpgradeBlockers).runs).toHaveLength(1)

    runs = []
    res = await app.inject({ method: 'POST', url: '/api/companies/old/upgrade' })
    expect(res.statusCode).toBe(200)
    expect(res.json<UpgradeResultResponse>()).toMatchObject({ changed: true, agentsAfter: 17 })
    res = await app.inject({ method: 'GET', url: '/api/companies/old/office' })
    expect(
      res
        .json<{ departments: Array<{ agents: unknown[] }> }>()
        .departments.flatMap((d) => d.agents),
    ).toHaveLength(17)
    res = await app.inject({ method: 'POST', url: '/api/companies/old/upgrade/rollback' })
    expect(res.statusCode).toBe(200)
    expect(res.json<UpgradeRollbackResponse>().agentsAfter).toBe(11)
  })

  it('錯誤：找不到公司 404、沒有備份 404、已封存 409、設定壞掉 409', async () => {
    let res = await app.inject({ method: 'GET', url: '/api/companies/nope/upgrade/preview' })
    expect(res.statusCode).toBe(404)
    expect(res.json<ApiErrorResponse>().error.code).toBe('COMPANY_NOT_FOUND')
    res = await app.inject({ method: 'POST', url: '/api/companies/nope/upgrade' })
    expect(res.statusCode).toBe(404)

    await legacyCompany('old')
    res = await app.inject({ method: 'POST', url: '/api/companies/old/upgrade/rollback' })
    expect(res.statusCode).toBe(404)
    expect(res.json<ApiErrorResponse>().error.code).toBe('NO_BACKUP')

    await writeFile(join(store.configDir('old'), 'flows.json'), '{ 壞掉')
    res = await app.inject({ method: 'GET', url: '/api/companies/old/upgrade/preview' })
    expect(res.statusCode).toBe(409)
    expect(res.json<ApiErrorResponse>().error.code).toBe('CONFIG_INVALID')
    res = await app.inject({ method: 'GET', url: '/api/companies/upgrade-status' })
    expect(
      res.json<UpgradeStatusResponse>().companies.find((c) => c.companyId === 'old')?.state,
    ).toBe('error')

    await service.act('old', 'archive')
    res = await app.inject({ method: 'POST', url: '/api/companies/old/upgrade' })
    expect(res.statusCode).toBe(409)
    expect(res.json<ApiErrorResponse>().error.code).toBe('COMPANY_ARCHIVED')
  })
})

describe('#98／#99 流程收斂後的 17 個 agent 公司 → 流程缺口的欄位與重寫的工作說明', () => {
  const V4_TEMPLATE_DIR = join(HISTORY_DIR, 'v4-17-agents-converged')

  it('預覽：基準是 v4-17-agents-converged，agent、工具權限、交付格式、關卡都一樣，工作說明全部更新', async () => {
    await legacyCompany('c17b', V4_TEMPLATE_DIR)
    const p = await service.previewUpgrade('c17b')
    expect(p.state).toBe('available')
    expect(p.baseline).toBe('v4-17-agents-converged')
    expect(p.customised).toBe(false)
    expect(p.agentsBefore).toBe(17)
    expect(p.agentsAfter).toBe(17)
    expect(p.agents.added).toEqual([])
    expect(p.agents.removed).toEqual([])
    expect(p.toolProfiles.added).toEqual([])
    expect(p.toolProfiles.removed).toEqual([])
    // #101 之後範本多了基準報告
    expect(p.deliverableFormats.added).toEqual(['baseline-report'])
    expect(p.gates.added).toEqual([])
    expect(p.gates.removed).toEqual([])
    // 23 個工作說明檔全部重寫了
    expect(p.prompts.updated).toHaveLength(23)
    expect(p.prompts.updated).toEqual(
      expect.arrayContaining([
        'prompts/_preamble.md',
        'prompts/review.md',
        'prompts/backend-engineer.md',
        'prompts/scheduler.md',
      ]),
    )
    expect(p.prompts.added).toEqual([])
    expect(p.blockers.ok).toBe(true)
    // 預覽不會動到公司的設定
    expect(await snapshot(store.configDir('c17b'))).toEqual(await snapshot(V4_TEMPLATE_DIR))
  })

  it('升級 → 設定跟新範本一樣（工作說明、交付格式段落、假劇本用分鐘）；還原逐位元組一樣；再升級', async () => {
    await legacyCompany('c17b', V4_TEMPLATE_DIR)
    const dir = store.configDir('c17b')
    const before = await snapshot(dir)
    const r = await service.upgrade('c17b')
    expect(r).toMatchObject({ changed: true, agentsAfter: 17 })
    const template = await snapshot(TEMPLATE_DIR)
    const after = await snapshot(dir)
    for (const [k, buf] of template) {
      if (k === 'company.json') continue
      expect(after.get(k)?.equals(buf), k).toBe(true)
    }
    const review = (await readFile(join(dir, 'prompts', 'review.md'), 'utf8')).toString()
    expect(review).toContain('不處理合併衝突')
    expect(review).not.toContain('資安')
    const fake = await readJson<{ workItems: Array<Record<string, unknown>> }>(
      join(dir, 'fake-scenario.json'),
    )
    expect(fake.workItems[0]).toMatchObject({ estimateMinutes: 10, dueAfterMinutes: 10 })
    expect(fake.workItems[0]).not.toHaveProperty('estimateHours')
    expect((await service.previewUpgrade('c17b')).state).toBe('current')

    await service.rollbackUpgrade('c17b')
    const back = await snapshot(dir)
    expect([...back.keys()].sort()).toEqual([...before.keys()].sort())
    for (const [k, buf] of before) expect(back.get(k)!.equals(buf), k).toBe(true)
    expect((await service.previewUpgrade('c17b')).state).toBe('available')
    expect((await service.upgrade('c17b')).changed).toBe(true)
  })

  it('使用者改過 agent 的名稱與自己的工作說明：兩個都保留（用到那份說明的 agent 沒換工作），其他工作說明換成新版；還原回到升級前', async () => {
    await legacyCompany('c17b', V4_TEMPLATE_DIR)
    const dir = store.configDir('c17b')
    const deps = await readJson<{
      departments: Array<{ id: string; agents: Array<{ id: string; name: string }> }>
    }>(join(dir, 'departments.json'))
    deps.departments.find((d) => d.id === 'review')!.agents[0]!.name = '把關的人'
    await writeFile(join(dir, 'departments.json'), JSON.stringify(deps, null, 2))
    const mine = '# 審查部門\n\n我自己寫的審查規則\n'
    await writeFile(join(dir, 'prompts', 'review.md'), mine)
    const p = await service.previewUpgrade('c17b')
    expect(p.customised).toBe(true)
    const kept = p.customisations.filter((c) => c.preserved).map((c) => `${c.kind}:${c.target}`)
    expect(kept).toEqual(
      expect.arrayContaining(['agent-name:review-1', 'prompt:prompts/review.md']),
    )
    expect(p.conflicts).toEqual([])
    expect(p.prompts.updated).toHaveLength(22)
    expect(p.prompts.updated).not.toContain('prompts/review.md')
    await service.upgrade('c17b')
    const cfg = await loadCompanyConfigDir(dir)
    expect(cfg.departments.departments.find((d) => d.id === 'review')!.agents[0]!.name).toBe(
      '把關的人',
    )
    expect(await readFile(join(dir, 'prompts', 'review.md'), 'utf8')).toBe(mine)
    expect(await readFile(join(dir, 'prompts', 'development.md'))).toEqual(
      await readFile(join(TEMPLATE_DIR, 'prompts', 'development.md')),
    )
    await service.rollbackUpgrade('c17b')
    expect(await readFile(join(dir, 'prompts', 'review.md'), 'utf8')).toBe(mine)
    expect(await readFile(join(dir, 'prompts', 'development.md'))).toEqual(
      await readFile(join(V4_TEMPLATE_DIR, 'prompts', 'development.md')),
    )
  })
})

describe('#100／#101 角色實跑後的 17 個 agent 公司 → 接手現有專案（基準報告、現有專案與優化案件的工作說明）', () => {
  const V5_TEMPLATE_DIR = join(HISTORY_DIR, 'v5-17-agents-real-run')
  // #103 之後又多了 5 份（共同規則等不再寫死「沒有 Python」，改成看平台寫的「這家公司的環境」）
  const CHANGED = [
    'prompts/_preamble.md',
    'prompts/architect.md',
    'prompts/db-engineer.md',
    'prompts/development.md',
    'prompts/documentation.md',
    'prompts/optimizer.md',
    'prompts/planning.md',
    'prompts/pm.md',
    'prompts/requirements.md',
    'prompts/review.md',
    'prompts/scheduler.md',
    'prompts/skills.md',
    'prompts/tech-research.md',
    'prompts/test-engineer.md',
    'prompts/ui-verifier.md',
    'prompts/verification.md',
  ]

  it('預覽：基準是 v5-17-agents-real-run，agent、工具權限、關卡、流程都一樣，多了基準報告格式、16 份工作說明更新', async () => {
    await legacyCompany('c17c', V5_TEMPLATE_DIR)
    const p = await service.previewUpgrade('c17c')
    expect(p.state).toBe('available')
    expect(p.baseline).toBe('v5-17-agents-real-run')
    expect(p.customised).toBe(false)
    expect(p.agentsBefore).toBe(17)
    expect(p.agentsAfter).toBe(17)
    expect(p.agents.added).toEqual([])
    expect(p.agents.removed).toEqual([])
    expect(p.toolProfiles.added).toEqual([])
    expect(p.toolProfiles.removed).toEqual([])
    expect(p.deliverableFormats.added).toEqual(['baseline-report'])
    expect(p.gates.added).toEqual([])
    expect(p.gates.removed).toEqual([])
    expect([...p.prompts.updated].sort()).toEqual(CHANGED)
    expect(p.prompts.added).toEqual([])
    expect(p.blockers.ok).toBe(true)
    // 預覽不會動到公司的設定
    expect(await snapshot(store.configDir('c17c'))).toEqual(await snapshot(V5_TEMPLATE_DIR))
  })

  it('升級 → 設定跟新範本一樣（有基準報告格式、工作說明有「接手現有專案」）；還原逐位元組一樣；再升級', async () => {
    await legacyCompany('c17c', V5_TEMPLATE_DIR)
    const dir = store.configDir('c17c')
    const before = await snapshot(dir)
    const r = await service.upgrade('c17c')
    expect(r).toMatchObject({ changed: true, agentsAfter: 17 })
    const template = await snapshot(TEMPLATE_DIR)
    const after = await snapshot(dir)
    for (const [k, buf] of template) {
      if (k === 'company.json') continue
      expect(after.get(k)?.equals(buf), k).toBe(true)
    }
    const cfg = await loadCompanyConfigDir(dir)
    expect(cfg.departments.deliverableFormats.map((f) => f.id)).toContain('baseline-report')
    expect(await readFile(join(dir, 'prompts', 'architect.md'), 'utf8')).toContain('接手現有專案')
    expect(await readFile(join(dir, 'prompts', 'test-engineer.md'), 'utf8')).toContain(
      'baseline-report',
    )
    expect((await service.previewUpgrade('c17c')).state).toBe('current')

    await service.rollbackUpgrade('c17c')
    const back = await snapshot(dir)
    expect([...back.keys()].sort()).toEqual([...before.keys()].sort())
    for (const [k, buf] of before) expect(back.get(k)!.equals(buf), k).toBe(true)
    expect(await readFile(join(dir, 'prompts', 'architect.md'), 'utf8')).not.toContain(
      '接手現有專案',
    )
    expect((await service.previewUpgrade('c17c')).state).toBe('available')
    expect((await service.upgrade('c17c')).changed).toBe(true)
  })

  it('使用者改過審查的工作說明：保留他的那一份，其他 15 份換成新版', async () => {
    await legacyCompany('c17c', V5_TEMPLATE_DIR)
    const dir = store.configDir('c17c')
    const mine = '# 審查部門\n\n我自己寫的審查規則\n'
    await writeFile(join(dir, 'prompts', 'review.md'), mine)
    const p = await service.previewUpgrade('c17c')
    expect(p.customised).toBe(true)
    expect(p.prompts.updated).toHaveLength(15)
    expect(p.prompts.updated).not.toContain('prompts/review.md')
    await service.upgrade('c17c')
    expect(await readFile(join(dir, 'prompts', 'review.md'), 'utf8')).toBe(mine)
    expect(await readFile(join(dir, 'prompts', 'scheduler.md'))).toEqual(
      await readFile(join(TEMPLATE_DIR, 'prompts', 'scheduler.md')),
    )
  })
})

describe('接手現有專案（v6）的公司 → 實跑後的修正（測試工程師寫得了測試工具的設定、3 份工作說明）', () => {
  const V6_TEMPLATE_DIR = join(HISTORY_DIR, 'v6-17-agents-existing-projects')

  it('預覽：基準是 v6-17-agents-existing-projects，testing 工具權限變了、12 份工作說明變了（3 份實跑後的修正＋#103 的環境說明＋#102 實跑後的整體驗收說明）', async () => {
    await legacyCompany('c17d', V6_TEMPLATE_DIR)
    const p = await service.previewUpgrade('c17d')
    expect(p.state).toBe('available')
    expect(p.baseline).toBe('v6-17-agents-existing-projects')
    expect(p.customised).toBe(false)
    expect(p.agentsBefore).toBe(17)
    expect(p.agentsAfter).toBe(17)
    expect(p.toolProfiles.added).toEqual([])
    expect(p.toolProfiles.removed).toEqual([])
    expect(p.toolProfiles.changed).toEqual(['testing'])
    expect(p.deliverableFormats.added).toEqual([])
    expect(p.gates.added).toEqual([])
    expect([...p.prompts.updated].sort()).toEqual([
      'prompts/_preamble.md',
      'prompts/architect.md',
      'prompts/db-engineer.md',
      'prompts/development.md',
      'prompts/planning.md',
      'prompts/requirements.md',
      'prompts/scheduler.md',
      'prompts/skills.md',
      'prompts/tech-research.md',
      'prompts/test-engineer.md',
      'prompts/ui-verifier.md',
      'prompts/verification.md',
    ])
    expect(p.blockers.ok).toBe(true)
  })

  it('升級 → 測試工程師的工具權限寫得了 vitest.config.*、package.json；還原回到升級前', async () => {
    await legacyCompany('c17d', V6_TEMPLATE_DIR)
    const dir = store.configDir('c17d')
    const before = await snapshot(dir)
    const paths = async () =>
      (await loadCompanyConfigDir(dir)).departments.toolProfiles.find((t) => t.id === 'testing')!
        .writePaths
    expect(await paths()).not.toContain('vitest.config.*')
    expect((await service.upgrade('c17d')).changed).toBe(true)
    expect(await paths()).toEqual(
      expect.arrayContaining(['tests/**', 'vitest.config.*', 'package.json', 'package-lock.json']),
    )
    expect(await readFile(join(dir, 'prompts', 'test-engineer.md'), 'utf8')).toContain(
      '你是做的人，不能退件',
    )
    expect((await service.previewUpgrade('c17d')).state).toBe('current')
    await service.rollbackUpgrade('c17d')
    const back = await snapshot(dir)
    for (const [k, buf] of before) expect(back.get(k)!.equals(buf), k).toBe(true)
  })
})

describe('#103 之前的公司（v7：工作說明寫死「沒有 Python」）→ 改成看平台寫的「這家公司的環境」', () => {
  const V7_TEMPLATE_DIR = join(HISTORY_DIR, 'v7-17-agents-fixed-env')
  const ENV_PROMPTS = [
    'prompts/_preamble.md',
    'prompts/architect.md',
    'prompts/db-engineer.md',
    'prompts/development.md',
    'prompts/planning.md',
    'prompts/requirements.md',
    'prompts/scheduler.md',
    'prompts/skills.md',
    'prompts/tech-research.md',
    'prompts/test-engineer.md',
    'prompts/ui-verifier.md',
    'prompts/verification.md',
  ]

  it('預覽：基準是 v7-17-agents-fixed-env，agent、工具權限、流程都沒變，只有 12 份工作說明更新', async () => {
    await legacyCompany('c17e', V7_TEMPLATE_DIR)
    const p = await service.previewUpgrade('c17e')
    expect(p.state).toBe('available')
    expect(p.baseline).toBe('v7-17-agents-fixed-env')
    expect(p.customised).toBe(false)
    expect(p.agentsBefore).toBe(17)
    expect(p.agentsAfter).toBe(17)
    expect(p.agents.added).toEqual([])
    expect(p.agents.removed).toEqual([])
    expect(p.toolProfiles.changed).toEqual([])
    expect(p.deliverableFormats.added).toEqual([])
    expect(p.gates.added).toEqual([])
    expect(p.gates.removed).toEqual([])
    expect([...p.prompts.updated].sort()).toEqual(ENV_PROMPTS)
    expect(p.blockers.ok).toBe(true)
  })

  it('升級 → 共同規則不再寫「沒有 Python」、改成看「這家公司的環境」；還原回到升級前', async () => {
    await legacyCompany('c17e', V7_TEMPLATE_DIR)
    const dir = store.configDir('c17e')
    const before = await snapshot(dir)
    const preamble = () => readFile(join(dir, 'prompts', '_preamble.md'), 'utf8')
    expect(await preamble()).toContain('**沒有 Python**')
    expect((await service.upgrade('c17e')).changed).toBe(true)
    expect(await preamble()).not.toContain('沒有 Python')
    expect(await preamble()).toContain('「這家公司的環境」')
    expect(await snapshot(dir).then((m) => m.get('departments.json'))).toEqual(
      await readFile(join(TEMPLATE_DIR, 'departments.json')),
    )
    expect((await service.previewUpgrade('c17e')).state).toBe('current')
    await service.rollbackUpgrade('c17e')
    const back = await snapshot(dir)
    for (const [k, buf] of before) expect(back.get(k)!.equals(buf), k).toBe(true)
    expect(await preamble()).toContain('**沒有 Python**')
  })

  it('使用者改過共同規則：保留他的那一份（列為自己改的），其他 11 份換成新版', async () => {
    await legacyCompany('c17e', V7_TEMPLATE_DIR)
    const dir = store.configDir('c17e')
    const mine = '# 共同規則\n\n我自己寫的共同規則\n'
    await writeFile(join(dir, 'prompts', '_preamble.md'), mine)
    const p = await service.previewUpgrade('c17e')
    expect(p.customised).toBe(true)
    expect(p.prompts.updated).toHaveLength(11)
    expect(p.prompts.updated).not.toContain('prompts/_preamble.md')
    await service.upgrade('c17e')
    expect(await readFile(join(dir, 'prompts', '_preamble.md'), 'utf8')).toBe(mine)
    expect(await readFile(join(dir, 'prompts', 'planning.md'))).toEqual(
      await readFile(join(TEMPLATE_DIR, 'prompts', 'planning.md')),
    )
  })

  it('有工作在跑：不能升級（409）', async () => {
    await legacyCompany('c17e', V7_TEMPLATE_DIR)
    runs = [runOf('running')]
    const res = await app.inject({ method: 'POST', url: '/api/companies/c17e/upgrade' })
    expect(res.statusCode).toBe(409)
  })
})

describe('容器環境之後的公司（v8）→ #102 實跑後的整體驗收說明', () => {
  const V8_TEMPLATE_DIR = join(HISTORY_DIR, 'v8-17-agents-container-envs')

  it('預覽：基準是 v8-17-agents-container-envs，只有 4 份工作說明更新（驗證部門共同規則、畫面驗證員＋#105 的架構師、開發部門共同規則）', async () => {
    await legacyCompany('c17f', V8_TEMPLATE_DIR)
    const p = await service.previewUpgrade('c17f')
    expect(p.state).toBe('available')
    expect(p.baseline).toBe('v8-17-agents-container-envs')
    expect(p.customised).toBe(false)
    expect(p.agentsBefore).toBe(17)
    expect(p.agentsAfter).toBe(17)
    expect(p.toolProfiles.changed).toEqual([])
    expect(p.deliverableFormats.added).toEqual([])
    expect(p.gates.added).toEqual([])
    expect([...p.prompts.updated].sort()).toEqual([
      'prompts/architect.md',
      'prompts/development.md',
      'prompts/ui-verifier.md',
      'prompts/verification.md',
    ])
    expect(p.blockers.ok).toBe(true)
  })

  it('升級 → 畫面驗證員知道整體驗收報告沒有 uiChecks；還原回到升級前', async () => {
    await legacyCompany('c17f', V8_TEMPLATE_DIR)
    const dir = store.configDir('c17f')
    const before = await snapshot(dir)
    const uiVerifier = () => readFile(join(dir, 'prompts', 'ui-verifier.md'), 'utf8')
    expect(await uiVerifier()).not.toContain('沒有 `uiChecks`')
    expect((await service.upgrade('c17f')).changed).toBe(true)
    expect(await uiVerifier()).toContain('沒有 `uiChecks`')
    expect((await service.previewUpgrade('c17f')).state).toBe('current')
    await service.rollbackUpgrade('c17f')
    const back = await snapshot(dir)
    for (const [k, buf] of before) expect(back.get(k)!.equals(buf), k).toBe(true)
  })
})

describe('#102 實跑後的公司（v9）→ #105 專案的指令哪幾欄可以是 null', () => {
  const V9_TEMPLATE_DIR = join(HISTORY_DIR, 'v9-17-agents-acceptance-fields')

  it('預覽：基準是 v9-17-agents-acceptance-fields，只有架構師與開發部門共同規則 2 份工作說明更新', async () => {
    await legacyCompany('c17g', V9_TEMPLATE_DIR)
    const p = await service.previewUpgrade('c17g')
    expect(p.state).toBe('available')
    expect(p.baseline).toBe('v9-17-agents-acceptance-fields')
    expect(p.customised).toBe(false)
    expect(p.agentsBefore).toBe(17)
    expect(p.agentsAfter).toBe(17)
    expect(p.toolProfiles.changed).toEqual([])
    expect(p.deliverableFormats.added).toEqual([])
    expect(p.gates.added).toEqual([])
    expect([...p.prompts.updated].sort()).toEqual([
      'prompts/architect.md',
      'prompts/development.md',
    ])
    expect(p.blockers.ok).toBe(true)
  })

  it('升級 → 架構師知道 install 沒有這一步可以寫 null、test 不行；還原回到升級前', async () => {
    await legacyCompany('c17g', V9_TEMPLATE_DIR)
    const dir = store.configDir('c17g')
    const before = await snapshot(dir)
    const architect = () => readFile(join(dir, 'prompts', 'architect.md'), 'utf8')
    expect(await architect()).toContain('（沒有就 null）')
    expect((await service.upgrade('c17g')).changed).toBe(true)
    expect(await architect()).not.toContain('（沒有就 null）')
    expect(await architect()).toContain('`test` 一定要是指令')
    expect((await service.previewUpgrade('c17g')).state).toBe('current')
    await service.rollbackUpgrade('c17g')
    const back = await snapshot(dir)
    for (const [k, buf] of before) expect(back.get(k)!.equals(buf), k).toBe(true)
  })

  it('使用者改過架構師的工作說明：保留他的那一份，只換開發部門共同規則', async () => {
    await legacyCompany('c17g', V9_TEMPLATE_DIR)
    const dir = store.configDir('c17g')
    const mine = '# 架構師\n\n我自己寫的架構師規則\n'
    await writeFile(join(dir, 'prompts', 'architect.md'), mine)
    const p = await service.previewUpgrade('c17g')
    expect(p.customised).toBe(true)
    expect(p.prompts.updated).toEqual(['prompts/development.md'])
    await service.upgrade('c17g')
    expect(await readFile(join(dir, 'prompts', 'architect.md'), 'utf8')).toBe(mine)
  })
})
