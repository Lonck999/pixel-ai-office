import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentKey, FlowCase } from '@pixel-ai-office/shared'
import { AgentRunManager } from '../agents/agentRunManager.ts'
import { EventBus } from '../agents/eventBus.ts'
import { ClaudeEventsQuotaProvider } from '../agents/quota.ts'
import { RuntimeStore } from '../agents/runtimeStore.ts'
import { ConfigError, loadServerConfig } from '../config.ts'
import { escalationOptionsText } from '../flow/flowEngine.ts'
import { WorkspaceGit, commentLineFor, hostGitRunner } from '../flow/workspaceGit.ts'
import { NightModeController } from '../nightMode/controller.ts'
import {
  TEST_FAULT_MARK,
  TestFaults,
  matchesWorkItem,
  testFaultsSourceOf,
  testFaultsStateFile,
} from '../testFaults.ts'
import type { TestFaultsConfig } from '../testFaults.ts'
import { FakeDirectory, FakeLauncher, flush, waitFor } from './fakeAgents.ts'
import { TEMPLATE_DIR, createHarness, script, settle } from './flowHarness.ts'
import type { Harness, RuleInput } from './flowHarness.ts'
import { GIT_ID, createGitWorld, sh, timelineOf } from './gitWorld.ts'
import type { GitWorld } from './gitWorld.ts'

/**
 * 測試用的「故意製造狀況」（PAO_TEST_FAULTS，server/src/testFaults.ts，docs/22）：
 * 四種注入各自會做什麼、沒開的時候什麼都不做、只有環境變數能開。
 * 全部用假 agent、假時鐘，git 的部分用主機上真的 git。
 */

const inline = (c: TestFaultsConfig, stateFile: string | null = null, now?: () => Date) =>
  new TestFaults({
    source: { kind: 'inline', json: JSON.stringify(c) },
    stateFile,
    ...(now ? { now } : {}),
  })

const DB = { title: '資料表', doneWhen: 'migration 可以跑', role: 'db', priority: 'must' as const }
const API = {
  title: '清單 API',
  doneWhen: 'API 測試通過',
  role: 'backend',
  dependsOn: [1],
  priority: 'must' as const,
}

let h: Harness | null = null
let w: GitWorld | null = null
const tmps: string[] = []
afterEach(async () => {
  await h?.close()
  h = null
  await w?.close()
  w = null
  for (const t of tmps.splice(0)) await rm(t, { recursive: true, force: true })
})

async function tmpDir(): Promise<string> {
  const t = await mkdtemp(join(tmpdir(), 'pao-faults-'))
  tmps.push(t)
  return t
}

async function runCase(
  x: Harness,
  rules: RuleInput[] = [],
  items: Array<Record<string, unknown>> = [DB, API],
  timeoutMs = 30_000,
): Promise<FlowCase> {
  let c = await x.engine.createCase('acme', {
    title: '記帳網頁',
    idea: '做一個記帳網頁',
    fake: script(rules, { options: 0, workItems: items as never }),
  })
  c = await settle(x, c.id, timeoutMs)
  expect(c.status).toBe('waiting_architecture_approval')
  await x.engine.approvePlan(c.id, {})
  return settle(x, c.id, timeoutMs)
}

const faultNotes = (c: FlowCase) => c.timeline.filter((t) => t.type.startsWith('test-fault.'))

describe('測試注入：只有環境變數能開', () => {
  it('沒設 PAO_TEST_FAULTS = 關閉（null）；設了才有；NODE_ENV=production 時設了直接啟動失敗', () => {
    expect(loadServerConfig({}).testFaults).toBeNull()
    expect(loadServerConfig({ PAO_TEST_FAULTS: '  ' }).testFaults).toBeNull()
    expect(loadServerConfig({ PAO_TEST_FAULTS: '{"quota":{}}' }).testFaults).toBe('{"quota":{}}')
    expect(() => loadServerConfig({ PAO_TEST_FAULTS: '{}', NODE_ENV: 'production' })).toThrow(
      ConfigError,
    )
    expect(TestFaults.fromEnvValue(null, {})).toBeNull()
    expect(TestFaults.fromEnvValue('', {})).toBeNull()
    expect(TestFaults.fromEnvValue('{}', {})).toBeInstanceOf(TestFaults)
  })

  it('值是 { 開頭當 JSON，其他當檔案路徑；檔案每次重讀；格式不對就不注入（只警告一次）', async () => {
    expect(testFaultsSourceOf(' {"a":1} ')).toEqual({ kind: 'inline', json: '{"a":1}' })
    expect(testFaultsSourceOf('C:/x/faults.json')).toEqual({
      kind: 'file',
      path: 'C:/x/faults.json',
    })
    const dir = await tmpDir()
    const file = join(dir, 'faults.json')
    const logs: string[] = []
    const f = new TestFaults({
      source: { kind: 'file', path: file },
      log: (_l, m) => logs.push(m),
    })
    // 檔案還不存在
    expect(f.config()).toEqual({})
    expect(f.config()).toEqual({})
    expect(logs).toHaveLength(1)
    await writeFile(file, '{"rejects":{"workItem":"wi-1","count":2,"reason":"少了測試"}}')
    expect(f.config().rejects?.count).toBe(2)
    // 多了不認得的欄位：整份不算
    await writeFile(file, '{"rejects":{"workItem":"wi-1","count":2,"reason":"x"},"oops":1}')
    expect(f.config()).toEqual({})
    expect(f.takeReject({ id: 'wi-1', title: 't' }, 'verification')).toBeNull()
    expect(logs.at(-1)).toContain('格式不對')
  })

  it('工作項目用 id 或標題裡的文字對；已經注入過的記在狀態檔，重新啟動不會再來一次', async () => {
    expect(matchesWorkItem('wi-2', { id: 'wi-2', title: '清單 API' })).toBe(true)
    expect(matchesWorkItem('清單', { id: 'wi-2', title: '清單 API' })).toBe(true)
    expect(matchesWorkItem('wi-2', { id: 'wi-20', title: '別的' })).toBe(false)
    const dir = await tmpDir()
    const state = testFaultsStateFile(dir)
    const cfg: TestFaultsConfig = {
      rejects: { workItem: 'wi-1', count: 2, reason: '少了測試' },
      acceptance: { reason: '排序相反' },
      conflict: { workItem: 'wi-1' },
    }
    const a = inline(cfg, state)
    const item = { id: 'wi-1', title: '資料表' }
    expect(a.takeReject(item, 'review')).toBeNull()
    expect(a.takeReject(item, 'verification')).toMatchObject({ n: 1, of: 2, reason: '少了測試' })
    expect(a.takeAcceptance(2, ['ac-1'])).toBeNull()
    expect(a.takeAcceptance(1, ['ac-1', 'ac-2'])).toMatchObject({ criterionId: 'ac-1' })
    expect(a.conflictFor(item)?.line).toContain(TEST_FAULT_MARK)
    a.markConflict(item, 'abcdef1234', 'src/a.js')
    // 重新啟動（同一個狀態檔）
    const b = inline(cfg, state)
    expect(b.takeReject(item, 'verification')).toMatchObject({ n: 2, of: 2 })
    expect(b.takeReject(item, 'verification')).toBeNull()
    expect(b.takeAcceptance(1, ['ac-1'])).toBeNull()
    expect(b.conflictFor(item)).toBeNull()
    expect(b.history().map((x) => x.kind)).toEqual(['reject', 'acceptance', 'conflict', 'reject'])
  })
})

describe('測試注入關閉或沒有設定任何項目：流程跟原本一樣', { timeout: 60_000 }, () => {
  it('沒給 faults、或設定是空的：案件照常走完，沒有任何 test-fault 紀錄、沒有退件', async () => {
    for (const faults of [undefined, inline({})]) {
      h = await createHarness({}, undefined, faults ? { faults } : {})
      await h.companies.add('acme', { template: TEMPLATE_DIR })
      const c = await runCase(h)
      expect(c.status).toBe('waiting_close_approval')
      expect(faultNotes(c)).toHaveLength(0)
      expect(c.workItems.map((x) => `${x.status}:${x.rejects}`)).toEqual(['done:0', 'done:0'])
      expect(c.acceptanceRounds.map((r) => r.status)).toEqual(['passed'])
      expect(JSON.stringify(c)).not.toContain(TEST_FAULT_MARK)
      expect(faults?.history() ?? []).toEqual([])
      await h.close()
      h = null
    }
  })
})

describe('(B) 強制退件', { timeout: 60_000 }, () => {
  it('指定的工作項目：驗證交通過 3 次都被改成退件 → 第 3 次問使用者；回答後真的結果照常通過', async () => {
    const faults = inline({ rejects: { workItem: '資料表', count: 3, reason: '邊界情況沒測到' } })
    h = await createHarness({}, undefined, { faults })
    await h.companies.add('acme', { template: TEMPLATE_DIR })
    // 兩個互不依賴的工作項目（依賴的話另一個會一直等，案件不會安定下來）
    let c = await runCase(h, [], [DB, { ...API, dependsOn: [] }])
    expect(c.status).toBe('active')
    const notes = timelineOf(c, 'test-fault.reject')
    expect(notes).toHaveLength(3)
    expect(notes.every((n) => n.message.startsWith(TEST_FAULT_MARK))).toBe(true)
    const q = c.questions.find((x) => x.status === 'open')!
    expect(q.kind).toBe('escalation-reject')
    expect(q.workItemId).toBe('wi-1')
    expect(q.text).toContain('退件 3 次')
    expect(q.text).toContain(TEST_FAULT_MARK)
    // 問題裡寫的選項要跟真的給的一樣：開發部門沒有同職能的人可以改派，就不能寫「可以選改派」
    expect(q.choices.map((x) => x.id)).toEqual(['restart', 'cancel-item', 'instruct'])
    expect(q.text).toContain('可以選用新對話重做、取消這個工作項目，或寫文字指示交給「開發」繼續')
    expect(q.text).not.toContain('改派')
    expect(q.text).toContain('邊界情況沒測到')
    // 退件單看得出是注入的；驗證的人是真的跑完了（3 次都有工作）
    const rejects = c.handoffs.filter((x) => x.kind === 'reject' && x.workItemId === 'wi-1')
    expect(rejects).toHaveLength(3)
    expect(rejects.every((r) => (r.rejectReason ?? '').startsWith(TEST_FAULT_MARK))).toBe(true)
    expect(
      c.steps.filter(
        (s) => s.workItemId === 'wi-1' && s.nodeId === 'verify' && s.runIds.length > 0,
      ),
    ).toHaveLength(3)
    // 沒被指定的工作項目照常做完，沒有被退件
    expect(c.workItems.find((x) => x.id === 'wi-2')).toMatchObject({ status: 'done', rejects: 0 })
    c = await h.engine.answerQuestion(q.id, { choice: 'restart' })
    c = await settle(h, c.id, 30_000)
    expect(c.status).toBe('waiting_close_approval')
    expect(timelineOf(c, 'test-fault.reject')).toHaveLength(3)
    expect(c.workItems.map((x) => `${x.id}:${x.status}:${x.rejects}`)).toEqual([
      'wi-1:done:3',
      'wi-2:done:0',
    ])
  })

  it('審查（負責合併的部門）交的通過不會被改：它交通過時已經合併了', async () => {
    const faults = inline({
      rejects: { workItem: 'wi-1', count: 2, reason: 'x', departmentId: 'review' },
    })
    h = await createHarness({}, undefined, { faults })
    await h.companies.add('acme', { template: TEMPLATE_DIR })
    const c = await runCase(h)
    expect(c.status).toBe('waiting_close_approval')
    expect(faultNotes(c)).toHaveLength(0)
    expect(faults.history()).toEqual([])
  })
})

describe('找使用者的問題只列真的有的選項', () => {
  const ch = (id: 'reassign' | 'restart' | 'cancel-item' | 'instruct') => ({
    id,
    label: id,
    agentId: null,
  })
  it('有改派的人才寫改派；不是工作項目就沒有取消；什麼選項都沒有就請寫文字指示', () => {
    expect(
      escalationOptionsText([ch('reassign'), ch('restart'), ch('cancel-item'), ch('instruct')]),
    ).toBe('可以選改派、用新對話重做、取消這個工作項目，或寫文字指示')
    expect(escalationOptionsText([ch('restart'), ch('instruct')])).toBe(
      '可以選用新對話重做，或寫文字指示',
    )
    expect(escalationOptionsText([])).toBe('請寫文字指示')
  })
})

describe('(C) 整體驗收不過', { timeout: 60_000 }, () => {
  it('第 1 輪第一份報告的指定項目改成不過 → 平台開修正工作項目 → 照常開發、驗證、審查 → 第 2 輪通過', async () => {
    const faults = inline({
      acceptance: { criterionId: 'ac-2', reason: '清單是舊的在上面', fixRole: 'backend' },
    })
    h = await createHarness({}, undefined, { faults })
    await h.companies.add('acme', { template: TEMPLATE_DIR })
    const c = await runCase(h)
    expect(c.status).toBe('waiting_close_approval')
    expect(c.acceptanceRounds.map((r) => `${r.round}:${r.status}`)).toEqual([
      '1:failed',
      '2:passed',
    ])
    const r1 = c.acceptanceRounds[0]!
    const bad = r1.results.find((x) => x.id === 'ac-2')!
    expect(bad.result).toBe('fail')
    expect(bad.evidence.startsWith(TEST_FAULT_MARK)).toBe(true)
    expect(bad.evidence).toContain('清單是舊的在上面')
    expect(bad.fixRole).toBe('backend')
    expect(r1.results.filter((x) => x.result === 'fail')).toHaveLength(1)
    const note = timelineOf(c, 'test-fault.acceptance')
    expect(note).toHaveLength(1)
    expect(note[0]!.message).toContain('ac-2')
    // 修正工作項目：平台開的、交給 backend、做完了
    expect(r1.fixWorkItemIds).toHaveLength(1)
    const fix = c.workItems.find((x) => x.id === r1.fixWorkItemIds[0])!
    expect(fix).toMatchObject({ status: 'done', role: 'backend', covers: ['ac-2'] })
    expect(timelineOf(c, 'acceptance.fix-created')).toHaveLength(1)
    // 那一份報告的交接單也標了
    const report = c.handoffs.find(
      (x) => x.kind === 'acceptance' && x.from.kind !== 'platform' && x.decision === 'reject',
    )!
    expect(report.rejectReason).toContain(TEST_FAULT_MARK)
  })

  it('指定的項目不在報告裡：改第一項；只做一次', async () => {
    const faults = inline({ acceptance: { criterionId: 'ac-99', reason: '少一個欄位' } })
    h = await createHarness({}, undefined, { faults })
    await h.companies.add('acme', { template: TEMPLATE_DIR })
    const c = await runCase(h)
    expect(c.status).toBe('waiting_close_approval')
    expect(c.acceptanceRounds.map((r) => r.status)).toEqual(['failed', 'passed'])
    expect(c.acceptanceRounds[0]!.results.find((x) => x.result === 'fail')?.id).toBe('ac-1')
    expect(faults.history().filter((x) => x.kind === 'acceptance')).toHaveLength(1)
  })
})

describe('(A) 合併衝突（真的 git）', { timeout: 180_000 }, () => {
  it('平台在 main 上加一個標明是注入的 commit → 併 main 真的衝突 → 解衝突的工作單交給做這一項的工程師 → 解完照常合併', async () => {
    const faults = inline({ conflict: { workItem: '功能甲' } })
    w = await createGitWorld({ faults })
    let c = await w.h.engine.createCase('acme', {
      title: '記帳工具',
      idea: '做一個記帳工具',
      fake: script([], {
        options: 0,
        workItems: [
          { title: '功能甲', doneWhen: '甲可以用', role: 'backend', priority: 'must' },
          { title: '功能乙', doneWhen: '乙可以用', role: 'db', priority: 'must' },
        ] as never,
      }),
    })
    c = await settle(w.h, c.id, 30_000)
    await w.h.engine.approvePlan(c.id, {})
    c = await settle(w.h, c.id, 90_000)
    expect(c.status).toBe('waiting_close_approval')
    const inj = timelineOf(c, 'test-fault.conflict')
    expect(inj).toHaveLength(1)
    expect(inj[0]!.message.startsWith(TEST_FAULT_MARK)).toBe(true)
    const conflicts = timelineOf(c, 'merge.conflict')
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]!.message).toContain('功能甲')
    expect(timelineOf(c, 'merge.conflict-resolved')).toHaveLength(1)
    // 注入的 commit 是平台自己的：不會被主線檢查算在別的工作頭上
    expect(timelineOf(c, 'guard.violation')).toHaveLength(0)
    expect(c.workItems.map((x) => `${x.status}:${x.rejects}`)).toEqual(['done:0', 'done:0'])
    // main 的歷史上有那個標明是注入的 commit（平台的身分）
    const log = sh(w.ws, 'log', '--format=%an|%s', 'main')
    const injected = log.split('\n').filter((l) => l.includes('測試注入'))
    expect(injected).toHaveLength(1)
    expect(injected[0]).toMatch(/^Pixel AI Office\|測試注入：故意在 main 改 /)
    expect(sh(w.ws, 'status', '--porcelain')).toBe('')
    expect(existsSync(join(w.ws, '.git', 'MERGE_HEAD'))).toBe(false)
    // 只注入一次
    expect(faults.history().filter((x) => x.kind === 'conflict')).toHaveLength(1)
  })

  async function repo(): Promise<{ ws: string; git: WorkspaceGit }> {
    const root = await tmpDir()
    const ws = join(root, 'acme')
    await mkdir(join(ws, 'src'), { recursive: true })
    sh(ws, 'init', '-q', '-b', 'main')
    sh(ws, 'config', 'core.autocrlf', 'false')
    await writeFile(join(ws, 'src', 'calc.js'), 'line1\nline2\nline3\nline4\nline5\n')
    await writeFile(join(ws, 'README.md'), '# 產品\n')
    sh(ws, 'add', '-A')
    sh(ws, ...GIT_ID, 'commit', '-q', '-m', '初始化')
    const git = new WorkspaceGit({
      run: hostGitRunner(() => ws),
      hostWorkspaceDir: () => ws,
      workspacePath: '/workspace',
      posixPaths: true,
      registerSafeDirectory: false,
    })
    return { ws, git }
  }
  const commit = (dir: string, msg: string) => {
    execFileSync('git', ['add', '-A'], { cwd: dir })
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', msg], { cwd: dir })
  }

  it.each([
    ['改了中間一行', 'line1\nline2\n改過的第三行\nline4\nline5\n'],
    ['在最後加了幾行', 'line1\nline2\nline3\nline4\nline5\n新的一行\n再一行\n'],
    ['在中間插了一行', 'line1\nline2\n插進來的\nline3\nline4\nline5\n'],
    ['刪了一行', 'line1\nline2\nline4\nline5\n'],
  ])('工作分支%s：注入後把 main 併進來一定衝突，衝突的就是那個檔案', async (_name, body) => {
    const { ws, git } = await repo()
    const made = await git.ensureWorktree('acme', 'wi-1')
    if (!made.ok) throw new Error(made.error)
    const wt = made.worktree
    await writeFile(join(ws, wt.path, 'src', 'calc.js'), body)
    await writeFile(join(ws, wt.path, 'README.md'), '# 產品\n\n說明\n')
    commit(join(ws, wt.path), '功能')
    const before = sh(ws, 'rev-parse', 'main')
    const r = await git.injectMainConflict('acme', wt, { line: '注入的一行' })
    expect(r).toMatchObject({ ok: true, file: 'src/calc.js', mode: 'same-lines' })
    // main 只多一個 commit、只多一行；主線工作樹是乾淨的
    expect(sh(ws, 'rev-list', '--count', `${before}..main`)).toBe('1')
    expect(sh(ws, 'diff', '--numstat', before, 'main')).toMatch(/^1\t0\tsrc\/calc\.js$/)
    expect(await readFile(join(ws, 'src', 'calc.js'), 'utf8')).toContain('// 注入的一行\n')
    expect(sh(ws, 'status', '--porcelain')).toBe('')
    // 注入的 commit 不能改到檔案權限（實跑時從主機寫檔，commit 多了 100644 → 100755）
    expect(sh(ws, 'show', '--format=', '--summary', 'main')).not.toContain('mode change')
    expect(sh(ws, 'ls-tree', 'main', '--', 'src/calc.js')).toMatch(/^100644 /)
    const sync = await git.updateFromMain('acme', wt)
    expect(sync).toMatchObject({ kind: 'conflict', files: ['src/calc.js'] })
  })

  it('工作分支新加的檔案：main 也加同名的檔案（兩邊都新增）→ 衝突；指定的檔案沒被改過、或只改文件 → 不注入、main 不動', async () => {
    const { ws, git } = await repo()
    const made = await git.ensureWorktree('acme', 'wi-1')
    if (!made.ok) throw new Error(made.error)
    const wt = made.worktree
    await mkdir(join(ws, wt.path, 'docs'), { recursive: true })
    await writeFile(join(ws, wt.path, 'docs', 'a.md'), '文件\n')
    commit(join(ws, wt.path), '文件')
    const before = sh(ws, 'rev-parse', 'main')
    expect(await git.injectMainConflict('acme', wt, { line: 'x' })).toMatchObject({ ok: false })
    expect(
      await git.injectMainConflict('acme', wt, { file: 'src/calc.js', line: 'x' }),
    ).toMatchObject({ ok: false })
    expect(sh(ws, 'rev-parse', 'main')).toBe(before)
    expect(sh(ws, 'status', '--porcelain')).toBe('')
    await writeFile(join(ws, wt.path, 'src', 'new.py'), 'print(1)\n')
    commit(join(ws, wt.path), '新檔案')
    const r = await git.injectMainConflict('acme', wt, { line: '注入的一行' })
    expect(r).toMatchObject({ ok: true, file: 'src/new.py', mode: 'add-add' })
    expect(await readFile(join(ws, 'src', 'new.py'), 'utf8')).toBe('# 注入的一行\n')
    expect(sh(ws, 'ls-tree', 'main', '--', 'src/new.py')).toMatch(/^100644 /)
    expect(sh(ws, 'status', '--porcelain')).toBe('')
    expect(await git.updateFromMain('acme', wt)).toMatchObject({
      kind: 'conflict',
      files: ['src/new.py'],
    })
  })

  it('注入的那一行照副檔名用對的註解寫法', () => {
    expect(commentLineFor('a/b.mjs', 'x')).toBe('// x')
    expect(commentLineFor('a.py', 'x')).toBe('# x')
    expect(commentLineFor('a.sql', 'x')).toBe('-- x')
    expect(commentLineFor('a.vue', 'x')).toBe('<!-- x -->')
    expect(commentLineFor('a.css', 'x')).toBe('/* x */')
  })
})

describe('(D) 5 小時額度用完（注入 rejected）', { timeout: 30_000 }, () => {
  const KEYS: AgentKey[] = [
    { companyId: 'alpha', departmentId: 'development', agentId: 'developer' },
    { companyId: 'alpha', departmentId: 'verification', agentId: 'verifier' },
    { companyId: 'alpha', departmentId: 'research', agentId: 'tech-research' },
  ]
  let t = 0
  const clock = (): Date => new Date(t)
  let manager: AgentRunManager
  let night: NightModeController
  let quota: ClaudeEventsQuotaProvider
  let n = 0

  async function make(faults: TestFaults | null, nightEnabled = true): Promise<void> {
    const tmp = await tmpDir()
    // 台灣時間 11/20 23:30（夜間）
    t = Date.parse('2026-11-20T15:30:00.000Z')
    n = 0
    const dir = new FakeDirectory()
    dir.add('alpha')
    const bus = new EventBus()
    quota = new ClaudeEventsQuotaProvider({ file: join(tmp, 'quota.json'), now: clock })
    let ctl: NightModeController | null = null
    manager = new AgentRunManager({
      directory: dir,
      launcher: new FakeLauncher(),
      quota,
      store: new RuntimeStore(join(tmp, 'data')),
      bus,
      settings: {
        maxConcurrent: 3,
        quotaPausePercent: 20,
        quotaPollMs: 60_000,
        cancelGraceMs: 200,
        defaultMode: 'fake',
        auth: 'none',
        containerWorkspace: '/workspace',
      },
      now: clock,
      newRunId: () => `r-${++n}`,
      nightRules: () => ctl?.nightRulesActive() ?? false,
      faults,
    })
    ctl = new NightModeController({
      settings: {
        enabled: nightEnabled,
        start: '23:00',
        end: '09:00',
        timeZone: 'Asia/Taipei',
        tickMs: 60_000,
        devClock: false,
      },
      pauseAtPercent: 20,
      manager,
      bus,
      dataDir: join(tmp, 'data'),
      flow: { allCases: () => [], inbox: async () => ({ questions: [], gates: [] }) },
      sender: () => null,
      companyName: (id) => id,
      webBaseUrl: 'http://127.0.0.1:5999',
      now: clock,
    })
    night = ctl
    await manager.init({ startPolling: false })
    await night.init({ startTimer: false })
    await night.tick()
  }
  const start = async (i: number) => {
    await manager.startRun(KEYS[i]!, { prompt: `工作 ${i}` })
    await flush()
  }
  const tickAt = async (ms: number) => {
    t = ms
    await night.tick()
    await flush()
  }
  afterEach(async () => {
    await night.close()
    await manager.close()
  })

  it('第 N 件工作跑到一半注入 → 暫停（原因標明是注入）、記下重置時間 → 夜間排在重置＋60 秒 → 自動恢復、被中斷的工作重新排隊；只注入一次', async () => {
    const faults = inline({ quota: { afterRuns: 2, resetInMinutes: 5, delaySec: 0 } }, null, clock)
    await make(faults)
    expect(night.status().mode).toBe('night')
    await start(0)
    await new Promise((r) => setTimeout(r, 40))
    expect(manager.quotaStatus().paused).toBeNull()
    const injectedAt = t
    await start(1)
    await waitFor(() => expect(manager.quotaStatus().paused).not.toBeNull())
    await flush()
    const pause = manager.quotaStatus().paused!
    const resetsAt = injectedAt + 5 * 60_000
    expect(pause.reason.startsWith(TEST_FAULT_MARK)).toBe(true)
    expect(pause.reason).toContain('額度已達上限')
    // 夜間、只有 5 小時額度已達上限：原因要寫會自動恢復（實跑時發現寫的是「等使用者恢復」）
    expect(pause.reason).toContain('夜間會在重置後自動恢復')
    expect(pause.reason).not.toContain('等使用者恢復')
    expect(pause.hardLimit).toEqual(['fiveHour'])
    expect(pause.snapshot.fiveHour).toMatchObject({
      status: 'rejected',
      remainingPercent: 0,
      resetsAt: new Date(resetsAt).toISOString(),
    })
    expect([...pause.interruptedRunIds].sort()).toEqual(['r-1', 'r-2'])
    await waitFor(() => {
      expect(manager.getRun('r-1')).toMatchObject({ status: 'paused', pausedReason: 'quota' })
      expect(manager.getRun('r-2')).toMatchObject({ status: 'paused', pausedReason: 'quota' })
    })
    expect(faults.quotaHoldUntil()).toBe(resetsAt / 1000)
    // 被中斷的工作收尾時送來的「還可以用」不會把注入的蓋掉；真的 rejected 照樣收
    await manager.observeRateLimit({
      status: 'allowed',
      window: 'five_hour',
      utilization: null,
      resetsAt: resetsAt / 1000 + 9000,
    })
    expect((await quota.get()).fiveHour?.status).toBe('rejected')
    expect((await quota.get()).fiveHour?.resetsAt).toBe(new Date(resetsAt).toISOString())
    // 夜間：排在重置時間＋60 秒
    await tickAt(injectedAt + 15_000)
    expect(night.status().scheduledResume).toMatchObject({
      basis: 'resetsAt',
      resetsAt: new Date(resetsAt).toISOString(),
      at: new Date(resetsAt + 60_000).toISOString(),
    })
    await expect(manager.resumeAfterQuota('user')).rejects.toMatchObject({
      code: 'QUOTA_STILL_LOW',
    })
    await tickAt(resetsAt + 30_000)
    expect(manager.quotaStatus().paused).not.toBeNull()
    await tickAt(resetsAt + 61_000)
    expect(manager.quotaStatus().paused).toBeNull()
    expect(night.status().scheduledResume).toBeNull()
    expect(manager.getRun('r-1')).toMatchObject({ status: 'running', attempt: 2 })
    expect(manager.getRun('r-2')).toMatchObject({ status: 'running', attempt: 2 })
    // 過了重置時間：不再擋真的事件、也不會再注入一次
    expect(faults.quotaHoldUntil()).toBeNull()
    await start(2)
    await new Promise((r) => setTimeout(r, 40))
    expect(manager.quotaStatus().paused).toBeNull()
    expect(faults.history().filter((x) => x.kind === 'quota')).toHaveLength(1)
    await manager.observeRateLimit({
      status: 'allowed',
      window: 'five_hour',
      utilization: 0.3,
      resetsAt: resetsAt / 1000 + 9000,
    })
    expect((await quota.get()).fiveHour).toMatchObject({ status: 'allowed', remainingPercent: 70 })
  })

  it('白天（夜間模式關閉）：一樣暫停，但原因寫「等使用者恢復」、不會排自動恢復', async () => {
    const faults = inline({ quota: { afterRuns: 1, resetInMinutes: 5, delaySec: 0 } }, null, clock)
    await make(faults, false)
    expect(night.status().mode).toBe('day')
    await start(0)
    await waitFor(() => expect(manager.quotaStatus().paused).not.toBeNull())
    const pause = manager.quotaStatus().paused!
    expect(pause.reason.startsWith(TEST_FAULT_MARK)).toBe(true)
    expect(pause.reason).toContain('等使用者恢復')
    expect(pause.reason).not.toContain('自動恢復')
    await tickAt(t + 10 * 60_000)
    expect(night.status().scheduledResume).toBeNull()
    expect(manager.quotaStatus().paused).not.toBeNull()
  })

  it('只在指定部門的工作上觸發；那件工作在注入前就結束了 → 不注入，留給下一件', async () => {
    const faults = inline(
      { quota: { afterRuns: 1, resetInMinutes: 5, delaySec: 0.05, departmentId: 'verification' } },
      null,
      clock,
    )
    await make(faults)
    await start(0)
    await new Promise((r) => setTimeout(r, 120))
    expect(manager.quotaStatus().paused).toBeNull()
    // 驗證的工作：開始後馬上取消（注入的時間到時已經不在跑）
    await start(1)
    await manager.cancelRun('r-2')
    await new Promise((r) => setTimeout(r, 300))
    expect(manager.quotaStatus().paused).toBeNull()
    expect(faults.history()).toEqual([])
    expect(manager.getRun('r-1').status).toBe('running')
  })

  it('沒開測試注入：同樣的工作不會暫停，真的 allowed 事件照常收', async () => {
    await make(null)
    await start(0)
    await start(1)
    await new Promise((r) => setTimeout(r, 60))
    expect(manager.quotaStatus().paused).toBeNull()
    await manager.observeRateLimit({
      status: 'allowed',
      window: 'five_hour',
      utilization: 0.5,
      resetsAt: t / 1000 + 3600,
    })
    expect((await quota.get()).fiveHour).toMatchObject({ status: 'allowed', remainingPercent: 50 })
    expect(manager.quotaStatus().paused).toBeNull()
  })
})
