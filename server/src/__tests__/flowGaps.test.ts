import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FlowCase } from '@pixel-ai-office/shared'
import { script, settle } from './flowHarness.ts'
import type { RuleInput } from './flowHarness.ts'
import { GIT_ID, createGitWorld, gitAsync, ranPath, sh, timelineOf } from './gitWorld.ts'
import type { GitWorld } from './gitWorld.ts'

/**
 * 看板 #98 流程缺口（A1 合併衝突、A2 專案骨架、A3 專案的指令、A5 驗收條件、A6 分鐘）：
 * 用主機上真的 git 跑流程引擎，假 agent 照劇本真的寫檔、commit、合併。
 */

let w: GitWorld | null = null
afterEach(async () => {
  await w?.close()
  w = null
})

type Items = Array<Record<string, unknown>>

async function run(x: GitWorld, rules: RuleInput[], items: Items): Promise<FlowCase> {
  let c = await x.h.engine.createCase('acme', {
    title: '記帳工具',
    idea: '做一個記帳工具',
    fake: script(rules, { options: 0, workItems: items as never }),
  })
  c = await settle(x.h, c.id, 30_000)
  expect(c.status).toBe('waiting_architecture_approval')
  await x.h.engine.approvePlan(c.id, {})
  return await settle(x.h, c.id, 90_000)
}

const prompts = (x: GitWorld, pred: (p: string) => boolean): string[] =>
  x.launcher.launched.map((s) => s.job.prompt).filter(pred)

describe('A1 合併衝突：平台把 main 併進工作分支（真的 git）', { timeout: 180_000 }, () => {
  it('兩個平行的工作項目改同一個檔案 → 後合併的那個收到「解決合併衝突」工作單 → 解完照常驗證、審查、合併；不算退件、不觸發主線檢查', async () => {
    w = await createGitWorld()
    const c = await run(
      w,
      [
        {
          department: 'development',
          workItem: 1,
          fakeWrites: [{ path: 'src/shared.txt', content: '甲的版本\n' }],
        },
        {
          department: 'development',
          workItem: 2,
          fakeWrites: [{ path: 'src/shared.txt', content: '乙的版本\n' }],
        },
      ],
      [
        { title: '功能甲', doneWhen: '甲可以用', role: 'backend', priority: 'must' },
        { title: '功能乙', doneWhen: '乙可以用', role: 'db', priority: 'must' },
      ],
    )
    expect(c.status).toBe('waiting_close_approval')
    const conflicts = timelineOf(c, 'merge.conflict')
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]!.message).toContain('src/shared.txt')
    expect(timelineOf(c, 'merge.conflict-resolved')).toHaveLength(1)
    expect(timelineOf(c, 'guard.violation')).toHaveLength(0)
    expect(timelineOf(c, 'merge.missing')).toHaveLength(0)
    // 兩個都合併了、都沒有退件
    expect(c.workItems.map((x) => `${x.status}:${x.rejects}`)).toEqual(['done:0', 'done:0'])
    expect(c.workItems.every((x) => x.mergeConflict === null)).toBe(true)
    // 工作單：平台開的，列出衝突的檔案與兩邊的工作項目
    const wo = c.handoffs.find(
      (h) => h.kind === 'work-order' && h.done.startsWith('工作單：解決合併衝突'),
    )!
    expect(wo.from.kind).toBe('platform')
    const loser = c.workItems.find((x) => x.id === wo.workItemId)!
    const winner = c.workItems.find((x) => x.id !== wo.workItemId)!
    const sec = (t: string) => wo.sections.find((s) => s.title === t)?.body ?? ''
    expect(sec('衝突的檔案')).toContain('src/shared.txt')
    expect(sec('兩邊的工作項目')).toContain(`${loser.id}「${loser.title}」`)
    expect(sec('兩邊的工作項目')).toContain(`${winner.id}「${winner.title}」`)
    expect(sec('怎麼解')).toContain('git commit')
    // 有衝突的那一項：開發 → 驗證 →（審查前平台併 main，有衝突）→ 開發解衝突 → 驗證 → 審查
    expect(ranPath(c, loser.id)).toEqual(['dev', 'verify', 'dev', 'verify', 'review'])
    expect(ranPath(c, winner.id)).toEqual(['dev', 'verify', 'review'])
    // 解衝突的工作交給原本做這一項的工程師
    const devs = c.steps.filter((s) => s.workItemId === loser.id && s.nodeId === 'dev')
    expect(new Set(devs.map((s) => s.agentId)).size).toBe(1)
    // main：兩邊都進來了、衝突的檔案是解好的內容、沒有衝突標記、沒有進行中的合併
    const shared = await readFile(join(w.ws, 'src', 'shared.txt'), 'utf8')
    expect(shared).toContain('兩邊的內容都保留')
    expect(shared).not.toMatch(/^(<<<<<<<|>>>>>>>)/m)
    expect(existsSync(join(w.ws, 'src', 'wi-1.txt'))).toBe(true)
    expect(existsSync(join(w.ws, 'src', 'wi-2.txt'))).toBe(true)
    expect(sh(w.ws, 'status', '--porcelain')).toBe('')
    expect(sh(w.ws, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
    expect(existsSync(join(w.ws, '.git', 'MERGE_HEAD'))).toBe(false)
    // 審查只合併了兩次（每個工作項目一次），沒有失敗的合併
    const merges = w.launcher.performed.filter((p) => p.action.kind === 'merge')
    expect(merges).toHaveLength(2)
    expect(merges.every((m) => m.error === null)).toBe(true)
  })

  it('工程師說解完了、其實合併還沒結束 → 平台退回同一個人（算一次退件），真的解完才往下走', async () => {
    w = await createGitWorld()
    const world = w
    let skipped = 0
    world.launcher.before = async (spec) => {
      // 第一次解衝突的工作：什麼都不做就交出「通過」
      const resolving = (spec.job.fake?.actions ?? []).some(
        (a) => a.kind === 'commit' && a.message.startsWith('合併：解決'),
      )
      if (!resolving || skipped > 0 || !spec.job.fake) return
      skipped += 1
      spec.job.fake.actions = []
    }
    const c = await run(
      world,
      [
        {
          department: 'development',
          workItem: 1,
          fakeWrites: [{ path: 'src/shared.txt', content: '甲的版本\n' }],
        },
        {
          department: 'development',
          workItem: 2,
          fakeWrites: [{ path: 'src/shared.txt', content: '乙的版本\n' }],
        },
      ],
      [
        { title: '功能甲', doneWhen: '甲可以用', role: 'backend', priority: 'must' },
        { title: '功能乙', doneWhen: '乙可以用', role: 'db', priority: 'must' },
      ],
    )
    expect(skipped).toBe(1)
    expect(c.status).toBe('waiting_close_approval')
    expect(timelineOf(c, 'merge.conflict')).toHaveLength(1)
    const rejected = timelineOf(c, 'step.rejected')
    expect(rejected).toHaveLength(1)
    expect(rejected[0]!.message).toMatch(/合併還沒結束，這些檔案的衝突還沒解.*src\/shared\.txt/)
    const loser = c.workItems.find((x) => x.rejects === 1)!
    expect(loser.status).toBe('done')
    expect(ranPath(c, loser.id)).toEqual(['dev', 'verify', 'dev', 'dev', 'verify', 'review'])
    expect(timelineOf(c, 'merge.conflict-resolved')).toHaveLength(1)
    expect(sh(world.ws, 'status', '--porcelain')).toBe('')
  })

  it('main 有新的程式、沒有衝突 → 併進工作分支後回到驗證再驗一次，過了才審查；沒有變的那一項不重驗', async () => {
    w = await createGitWorld()
    const c = await run(
      w,
      [],
      [
        { title: '功能甲', doneWhen: '甲可以用', role: 'backend', priority: 'must' },
        { title: '功能乙', doneWhen: '乙可以用', role: 'db', priority: 'must' },
      ],
    )
    expect(c.status).toBe('waiting_close_approval')
    expect(timelineOf(c, 'merge.conflict')).toHaveLength(0)
    const synced = timelineOf(c, 'merge.synced')
    expect(synced).toHaveLength(1)
    expect(timelineOf(c, 'merge.reverify')).toHaveLength(1)
    expect(timelineOf(c, 'guard.violation')).toHaveLength(0)
    const paths = c.workItems.map((x) => ranPath(c, x.id).join('>'))
    expect(paths.sort()).toEqual(['dev>verify>review', 'dev>verify>verify>review'])
    expect(c.workItems.map((x) => `${x.status}:${x.rejects}`)).toEqual(['done:0', 'done:0'])
    // 重驗的那次：平台的交接單說明為什麼要再驗
    const again = c.handoffs.find((h) => h.from.kind === 'platform' && h.done.includes('重新驗證'))!
    expect(again.to.departmentId).toBe('verification')
    expect(sh(w.ws, 'status', '--porcelain')).toBe('')
  })

  it('審查自己合併時才撞到衝突（main 在平台檢查之後又往前）→ 平台放棄審查的合併、main 還原，交給工程師解', async () => {
    w = await createGitWorld()
    const world = w
    let moved = false
    world.launcher.before = async (spec) => {
      const isReview = spec.job.fake?.result?.formatId === 'review-notes'
      if (moved || !isReview) return
      moved = true
      // 審查開始合併前，main 上多了一個跟工作分支改同一個檔案的 commit
      await mkdir(join(world.ws, 'src'), { recursive: true })
      await writeFile(join(world.ws, 'src', 'wi-1.txt'), 'main 上別人先放的內容\n')
      await gitAsync(world.ws, ['add', '-A'])
      await gitAsync(world.ws, ['commit', '-q', '-m', '別的改動先進 main'])
    }
    const c = await run(
      world,
      [],
      [{ title: '功能甲', doneWhen: '甲可以用', role: 'backend', priority: 'must' }],
    )
    expect(moved).toBe(true)
    expect(c.status).toBe('waiting_close_approval')
    // 審查第一次合併失敗（有衝突），平台放棄那次合併
    const merges = world.launcher.performed.filter((p) => p.action.kind === 'merge')
    expect(merges.map((m) => m.error === null)).toEqual([false, true])
    expect(timelineOf(c, 'merge.aborted')).toHaveLength(1)
    expect(timelineOf(c, 'merge.conflict')).toHaveLength(1)
    expect(timelineOf(c, 'merge.missing')).toHaveLength(0)
    expect(ranPath(c, 'wi-1')).toEqual(['dev', 'verify', 'review', 'dev', 'verify', 'review'])
    expect(c.workItems[0]).toMatchObject({ status: 'done', rejects: 0, mergeConflict: null })
    expect(sh(world.ws, 'status', '--porcelain')).toBe('')
    expect(existsSync(join(world.ws, '.git', 'MERGE_HEAD'))).toBe(false)
    expect(await readFile(join(world.ws, 'src', 'wi-1.txt'), 'utf8')).toContain('功能甲')
  })
})

describe('平台的 git：併 main、有沒有專案（真的 git）', { timeout: 60_000 }, () => {
  it('updateFromMain：最新的不動；只動文件不算程式變了；有衝突留在 worktree；沒解完再叫一次是 pending', async () => {
    w = await createGitWorld()
    const { ws, git } = w
    const a = await git.ensureWorktree('acme', 'wi-a')
    if (!a.ok) throw new Error(a.error)
    const wt = a.worktree
    const dir = join(ws, '.worktrees', 'wi-a')
    expect(await git.updateFromMain('acme', wt)).toEqual({ kind: 'up-to-date' })
    await writeFile(join(dir, 'src', 'app.txt'), '工作分支改的\n')
    await gitAsync(dir, ['commit', '-q', '-am', '功能：改 app'])
    // main 只多了文件
    await mkdir(join(ws, 'docs'), { recursive: true })
    await writeFile(join(ws, 'docs', 'note.md'), '文件\n')
    await gitAsync(ws, ['add', '-A'])
    await gitAsync(ws, ['commit', '-q', '-m', '文件'])
    const docsOnly = await git.updateFromMain('acme', wt)
    expect(docsOnly).toMatchObject({ kind: 'merged', codeChanged: false, files: ['docs/note.md'] })
    // 平台的合併 commit 在工作分支上、main 沒有動
    expect(sh(dir, 'log', '-1', '--format=%an|%s')).toMatch(/^Pixel AI Office\|合併：把 main/)
    expect(await git.updateFromMain('acme', wt)).toEqual({ kind: 'up-to-date' })
    // main 改了程式（別的檔案）
    await writeFile(join(ws, 'src', 'other.txt'), '別的功能\n')
    await gitAsync(ws, ['add', '-A'])
    await gitAsync(ws, ['commit', '-q', '-m', '別的功能'])
    expect(await git.updateFromMain('acme', wt)).toMatchObject({
      kind: 'merged',
      codeChanged: true,
    })
    // main 改了同一個檔案 → 衝突，合併留在 worktree 裡
    await writeFile(join(ws, 'src', 'app.txt'), 'main 改的\n')
    await gitAsync(ws, ['commit', '-q', '-am', 'main 也改 app'])
    const conflict = await git.updateFromMain('acme', wt)
    expect(conflict).toEqual({ kind: 'conflict', files: ['src/app.txt'], pending: false })
    expect(await git.mergeInProgress('acme', wt.path)).toEqual(['src/app.txt'])
    expect(await readFile(join(dir, 'src', 'app.txt'), 'utf8')).toMatch(/^<<<<<<< /m)
    expect(await git.updateFromMain('acme', wt)).toEqual({
      kind: 'conflict',
      files: ['src/app.txt'],
      pending: true,
    })
    // git add 了但還沒 commit：合併還沒結束；commit 了但留著標記：抓得到
    await gitAsync(dir, ['add', '-A'])
    expect(await git.mergeInProgress('acme', wt.path)).toEqual([])
    await gitAsync(dir, ['commit', '-q', '-m', '合併（沒真的解）'])
    expect(await git.mergeInProgress('acme', wt.path)).toBeNull()
    expect(await git.conflictMarkers('acme', wt.path, ['src/app.txt'])).toEqual(['src/app.txt'])
    await writeFile(join(dir, 'src', 'app.txt'), '解好的\n')
    await gitAsync(dir, ['commit', '-q', '-am', '解好'])
    expect(await git.conflictMarkers('acme', wt.path, ['src/app.txt'])).toEqual([])
    // 主線工作樹沒有被動到
    expect(sh(ws, 'status', '--porcelain')).toBe('')
    expect(await git.mergeInProgress('acme', null)).toBeNull()
  })

  it('updateFromMain：工作分支已經合併進 main（審查合併後格式不對重做）→ 不再併、不用重新驗證', async () => {
    w = await createGitWorld()
    const { ws, git } = w
    const a = await git.ensureWorktree('acme', 'wi-a')
    if (!a.ok) throw new Error(a.error)
    const wt = a.worktree
    const dir = join(ws, '.worktrees', 'wi-a')
    await writeFile(join(dir, 'src', 'app.txt'), '工作分支改的\n')
    await gitAsync(dir, ['commit', '-q', '-am', '功能：改 app'])
    // 審查已經用 --no-ff 合併了（main 多一個合併 commit，內容跟工作分支一樣）
    await gitAsync(ws, [...GIT_ID, 'merge', '--no-ff', '-q', '-m', '合併：功能', 'work/wi-a'])
    const head = sh(dir, 'rev-parse', 'HEAD')
    expect(await git.updateFromMain('acme', wt)).toEqual({ kind: 'up-to-date' })
    // 工作分支沒有多出平台的合併 commit
    expect(sh(dir, 'rev-parse', 'HEAD')).toBe(head)
  })

  it('updateFromMain：main 多的 commit 沒有改到任何檔案 → 不算程式變了；只改文件與原型的工作分支 → main 的程式變了也不用重新驗證', async () => {
    w = await createGitWorld()
    const { ws, git } = w
    // 兩個工作項目：wi-a 寫程式、wi-d 只寫設計（docs/、prototype/）
    const a = await git.ensureWorktree('acme', 'wi-a')
    const d = await git.ensureWorktree('acme', 'wi-d')
    if (!a.ok || !d.ok) throw new Error('建 worktree 失敗')
    const dirA = join(ws, '.worktrees', 'wi-a')
    const dirD = join(ws, '.worktrees', 'wi-d')
    await writeFile(join(dirA, 'src', 'app.txt'), '工作分支改的\n')
    await gitAsync(dirA, ['commit', '-q', '-am', '功能：改 app'])
    // main 多一個沒有內容的 commit（例如同一個分支被合併兩次留下的合併 commit）
    await gitAsync(ws, [...GIT_ID, 'commit', '-q', '--allow-empty', '-m', '沒有改任何檔案'])
    expect(await git.updateFromMain('acme', a.worktree)).toMatchObject({
      kind: 'merged',
      codeChanged: false,
      files: [],
    })
    // main 只多了原型：對寫程式的工作項目不算程式變了
    await mkdir(join(ws, 'prototype'), { recursive: true })
    await writeFile(join(ws, 'prototype', 'index.html'), '<!doctype html>\n')
    await gitAsync(ws, ['add', '-A'])
    await gitAsync(ws, [...GIT_ID, 'commit', '-q', '-m', '原型'])
    expect(await git.updateFromMain('acme', a.worktree)).toMatchObject({
      kind: 'merged',
      codeChanged: false,
      files: ['prototype/index.html'],
    })
    // 設計的工作項目只改了 docs/ 與 prototype/
    await mkdir(join(dirD, 'docs', 'design'), { recursive: true })
    await writeFile(join(dirD, 'docs', 'design', 'spec.md'), '設計說明\n')
    await gitAsync(dirD, ['add', '-A'])
    await gitAsync(dirD, [...GIT_ID, 'commit', '-q', '-m', '設計說明'])
    // main 的程式變了
    await writeFile(join(ws, 'src', 'other.txt'), '別的功能\n')
    await gitAsync(ws, ['add', '-A'])
    await gitAsync(ws, [...GIT_ID, 'commit', '-q', '-m', '別的功能'])
    expect(await git.updateFromMain('acme', d.worktree)).toMatchObject({
      kind: 'merged',
      codeChanged: false,
    })
    // 寫程式的工作項目照舊要重新驗證
    expect(await git.updateFromMain('acme', a.worktree)).toMatchObject({
      kind: 'merged',
      codeChanged: true,
      files: ['src/other.txt'],
    })
  })

  it('updateFromMain：兩邊都只加測試檔、沒有改到同一個檔案 → 不用重新驗證；main 改了程式、或改到同一個測試檔 → 照舊重驗', async () => {
    // 接手現有專案實跑：4 個平行的「補測試」工作項目，每合併一個，其他的就全部重新驗證一次
    w = await createGitWorld()
    const { ws, git } = w
    // main 上原本就有一個測試檔（等一下兩邊各改一頭）
    await mkdir(join(ws, 'tests', 'unit'), { recursive: true })
    await writeFile(join(ws, 'tests', 'unit', 'shared.test.js'), 'a\nb\nc\nd\ne\nf\ng\n')
    await gitAsync(ws, ['add', '-A'])
    await gitAsync(ws, [...GIT_ID, 'commit', '-q', '-m', '測試：共用'])
    const t = await git.ensureWorktree('acme', 'wi-t')
    if (!t.ok) throw new Error('建 worktree 失敗')
    const dirT = join(ws, '.worktrees', 'wi-t')
    await writeFile(join(dirT, 'tests', 'unit', 'csv.test.js'), '// csv 的測試\n')
    await gitAsync(dirT, ['add', '-A'])
    await gitAsync(dirT, [...GIT_ID, 'commit', '-q', '-m', '測試：csv'])
    // main 多了別的工作項目的測試檔（還有平台 commit 的驗證報告）
    await mkdir(join(ws, 'verification'), { recursive: true })
    await writeFile(join(ws, 'tests', 'unit', 'format.test.js'), '// format 的測試\n')
    await writeFile(join(ws, 'src', 'menus.spec.js'), '// menus 的測試\n')
    await writeFile(join(ws, 'verification', 'wi-2.md'), '報告\n')
    await gitAsync(ws, ['add', '-A'])
    await gitAsync(ws, [...GIT_ID, 'commit', '-q', '-m', '測試：format、menus'])
    const r1 = await git.updateFromMain('acme', t.worktree)
    expect(r1).toMatchObject({ kind: 'merged', codeChanged: false, testsOnly: true })
    expect(r1.kind === 'merged' && [...r1.files].sort()).toEqual([
      'src/menus.spec.js',
      'tests/unit/format.test.js',
      'verification/wi-2.md',
    ])
    // 兩邊改到同一個測試檔（改不同的地方，合併沒有衝突）→ 要重驗
    await writeFile(join(dirT, 'tests', 'unit', 'shared.test.js'), 'A\nb\nc\nd\ne\nf\ng\n')
    await gitAsync(dirT, ['add', '-A'])
    await gitAsync(dirT, [...GIT_ID, 'commit', '-q', '-m', '測試：共用（開頭）'])
    await writeFile(join(ws, 'tests', 'unit', 'shared.test.js'), 'a\nb\nc\nd\ne\nf\nG\n')
    await gitAsync(ws, ['add', '-A'])
    await gitAsync(ws, [...GIT_ID, 'commit', '-q', '-m', '測試：共用（結尾）'])
    const same = await git.updateFromMain('acme', t.worktree)
    expect(same).toMatchObject({ kind: 'merged', codeChanged: true })
    expect(same.kind === 'merged' && same.testsOnly).toBeFalsy()
    await writeFile(join(ws, 'src', 'app.txt'), 'main 改了正式程式\n')
    await writeFile(join(ws, 'tests', 'unit', 'app.test.js'), '// app 的測試\n')
    await gitAsync(ws, ['add', '-A'])
    await gitAsync(ws, [...GIT_ID, 'commit', '-q', '-m', '功能：改 app，順便補測試'])
    // main 那邊有正式程式 → 照舊重驗
    expect(await git.updateFromMain('acme', t.worktree)).toMatchObject({
      kind: 'merged',
      codeChanged: true,
    })
    // 寫程式的工作分支：main 只多測試檔也照舊重驗（測試可能就是在測它改的程式）
    const a = await git.ensureWorktree('acme', 'wi-a')
    if (!a.ok) throw new Error('建 worktree 失敗')
    const dirA = join(ws, '.worktrees', 'wi-a')
    await writeFile(join(dirA, 'src', 'other.txt'), '工作分支改的程式\n')
    await gitAsync(dirA, ['add', '-A'])
    await gitAsync(dirA, [...GIT_ID, 'commit', '-q', '-m', '功能：other'])
    await writeFile(join(ws, 'tests', 'unit', 'more.test.js'), '// 又一個測試\n')
    await gitAsync(ws, ['add', '-A'])
    await gitAsync(ws, [...GIT_ID, 'commit', '-q', '-m', '測試：more'])
    const r2 = await git.updateFromMain('acme', a.worktree)
    expect(r2).toMatchObject({ kind: 'merged', codeChanged: true })
    expect(r2.kind === 'merged' && r2.testsOnly).toBeFalsy()
  })

  it('abortMerge：主線工作樹卡在衝突的合併可以放棄，回到合併前', async () => {
    w = await createGitWorld()
    const { ws, git } = w
    const a = await git.ensureWorktree('acme', 'wi-a')
    if (!a.ok) throw new Error(a.error)
    const dir = join(ws, '.worktrees', 'wi-a')
    await writeFile(join(dir, 'src', 'app.txt'), '工作分支改的\n')
    await gitAsync(dir, ['commit', '-q', '-am', '功能'])
    await writeFile(join(ws, 'src', 'app.txt'), 'main 改的\n')
    await gitAsync(ws, ['commit', '-q', '-am', 'main 也改'])
    const head = sh(ws, 'rev-parse', 'HEAD')
    await gitAsync(ws, ['merge', '--no-ff', '-q', 'work/wi-a']).catch(() => undefined)
    expect(await git.mergeInProgress('acme', null)).toEqual(['src/app.txt'])
    expect(await git.abortMerge('acme', null)).toBeNull()
    expect(await git.mergeInProgress('acme', null)).toBeNull()
    expect(sh(ws, 'rev-parse', 'HEAD')).toBe(head)
    expect(await readFile(join(ws, 'src', 'app.txt'), 'utf8')).toBe('main 改的\n')
    expect(sh(ws, 'status', '--porcelain')).toBe('')
  })

  it('hasProject：只有 docs/、verification/、prototype/、skills/ 與點開頭的檔案 = 還沒有專案', async () => {
    w = await createGitWorld({ seed: false })
    const { ws, git } = w
    expect(await git.hasProject('acme')).toBe(false)
    for (const p of ['docs/a.md', 'verification/r.md', 'prototype/index.html', 'skills/s.md']) {
      await mkdir(join(ws, p, '..'), { recursive: true })
      await writeFile(join(ws, p), 'x\n')
    }
    await writeFile(join(ws, '.gitignore'), 'node_modules\n')
    sh(ws, 'add', '-A')
    sh(ws, ...GIT_ID, 'commit', '-q', '-m', '文件')
    expect(await git.hasProject('acme')).toBe(false)
    await writeFile(join(ws, 'package.json'), '{}\n')
    sh(ws, 'add', '-A')
    sh(ws, ...GIT_ID, 'commit', '-q', '-m', '專案')
    expect(await git.hasProject('acme')).toBe(true)
  })
})

const THREE: Items = [
  { title: '資料表', doneWhen: 'migration 可以跑', role: 'db', priority: 'must' },
  { title: 'API', doneWhen: 'API 測試通過', role: 'backend', dependsOn: [1], priority: 'must' },
  { title: '匯出', doneWhen: '可以匯出', role: 'backend', priority: 'nice' },
]

describe(
  'A2 專案骨架、A3 專案的指令、A5 驗收條件、A6 分鐘（真的 git）',
  { timeout: 180_000 },
  () => {
    it('公司工作區還沒有專案：排程一定要有專案骨架，其他工作項目等它合併；骨架交出指令，後面的人的工作內容看得到', async () => {
      w = await createGitWorld({ seed: false })
      const c = await run(w, [], THREE)
      expect(c.status).toBe('waiting_close_approval')
      // 假排程規劃師把第一個寫程式的工作項目當骨架，沒依賴它的補上依賴
      expect(
        c.workItems
          .filter((x) => x.source === 'plan')
          .map((x) => `${x.id}:${x.scaffold}:${x.dependsOn.join(',')}`),
      ).toEqual(['wi-1:true:', 'wi-2:false:wi-1', 'wi-3:false:wi-1'])
      expect(timelineOf(c, 'step.rejected')).toHaveLength(0)
      // 排程規劃師的工作內容：說明要骨架、列出驗收條件編號、用分鐘
      const sched = prompts(w, (p) => p.includes('## 專案骨架與估計時間'))
      expect(sched).toHaveLength(1)
      expect(sched[0]).toContain('**還沒有專案**')
      expect(sched[0]).toContain('- `ac-1`：')
      expect(sched[0]).toContain('estimateMinutes')
      // 骨架的工作單與工作內容
      const wo = c.handoffs.find((h) => h.kind === 'work-order' && h.workItemId === 'wi-1')!
      expect(wo.sections.some((s) => s.title === '專案骨架')).toBe(true)
      const scaffoldPrompt = prompts(
        w,
        (p) => p.includes('你做的是**專案骨架**') && p.includes('工作項目 wi-1'),
      )
      expect(scaffoldPrompt.length).toBeGreaterThan(0)
      // 「實際的指令寫在 details.commandsChanged」只對工程師說；驗證與審查的交付格式沒有這個欄位
      const askedToWrite = prompts(
        w,
        (p) =>
          p.includes('實際的指令寫在 `details.commandsChanged`') && p.includes('工作項目 wi-1'),
      )
      expect(askedToWrite.length).toBeGreaterThan(0)
      for (const p of askedToWrite) expect(p).toContain('的「開發」部門成員')
      const others = prompts(
        w,
        (p) => p.includes('這個工作項目是**專案骨架**') && p.includes('工作項目 wi-1'),
      )
      expect(others.some((p) => p.includes('的「驗證」部門成員'))).toBe(true)
      expect(others.some((p) => p.includes('的「審查」部門成員'))).toBe(true)
      for (const p of others) {
        expect(p).not.toContain('實際的指令寫在 `details.commandsChanged`')
        expect(p).toMatch(/的「(驗證|審查)」部門成員/)
      }
      // 骨架合併後，後面的工程師、驗證、審查、整體驗收、最終文件的工作內容都有指令
      const withCmd = prompts(w, (p) => p.includes('## 專案的指令（平台整理的目前版本）'))
      const has = (frag: string) => withCmd.some((p) => p.includes(frag) && p.includes('`npm ci`'))
      expect(has('工作項目 wi-2「API」')).toBe(true)
      expect(has('整體驗收（第 1 輪）')).toBe(true)
      expect(has('寫最終的交接文件')).toBe(true)
      // 估計時間用分鐘；預計完成時間照分鐘算
      const start = Date.parse(c.scheduleStartedAt!)
      const wi1 = c.workItems[0]!
      expect(wi1.estimateMinutes).toBe(10)
      expect(Date.parse(wi1.dueAt!) - start).toBe(10 * 60_000)
      expect(Date.parse(c.workItems[1]!.dueAt!) - start).toBe(20 * 60_000)
      // 每個工作項目都記了涵蓋的驗收條件
      expect(c.workItems[1]!.covers).toEqual(['ac-1', 'ac-2', 'ac-3'])
    })

    it('排程沒有專案骨架 → 平台退回排程規劃師重排；骨架沒附指令 → 平台退回工程師重交', async () => {
      w = await createGitWorld({ seed: false })
      const c = await run(
        w,
        [
          {
            department: 'planning',
            agent: 'scheduler',
            once: true,
            schedule: { noScaffold: true },
          },
          { department: 'development', workItem: 1, nth: 1, omitCommands: true },
        ],
        THREE,
      )
      expect(c.status).toBe('waiting_close_approval')
      const rejected = timelineOf(c, 'step.rejected').map((t) => t.message)
      expect(rejected).toHaveLength(2)
      expect(rejected[0]).toContain('公司工作區還沒有專案')
      expect(rejected[0]).toContain('scaffold: true')
      expect(rejected[1]).toContain('details.commandsChanged')
      expect(timelineOf(c, 'scaffold.commands-missing')).toHaveLength(1)
      expect(c.workItems[0]).toMatchObject({ scaffold: true, status: 'done', rejects: 1 })
      expect(ranPath(c, 'wi-1')).toEqual(['dev', 'dev', 'verify', 'review'])
    })

    it('不用安裝的專案（#105 實跑）：架構文件與專案骨架的指令 install 寫 null → 格式檢查收下、沒有退件；後面每個人的工作內容寫「沒有安裝步驟，跳過」，不會出現空的或 null 的指令', async () => {
      w = await createGitWorld({ seed: false })
      const c = await run(
        w,
        [
          { department: 'planning', agent: 'architect', noInstall: true },
          { department: 'development', workItem: 1, noInstall: true },
        ],
        THREE,
      )
      expect(c.status).toBe('waiting_close_approval')
      // 沒有任何退件、沒有被當成「骨架沒附指令」
      expect(timelineOf(c, 'step.rejected')).toHaveLength(0)
      expect(timelineOf(c, 'scaffold.commands-missing')).toHaveLength(0)
      expect(c.workItems.filter((x) => x.source === 'plan').map((x) => x.rejects)).toEqual([
        0, 0, 0,
      ])
      // 核准的架構文件真的是 install: null 那一份
      const arch = c.handoffs.find((h) => h.id === c.approvedPlanHandoffId)!
      expect((arch.details as { commands: unknown }).commands).toMatchObject({
        install: null,
        test: 'node --test',
        build: null,
      })
      const withCmd = prompts(w, (p) => p.includes('## 專案的指令（平台整理的目前版本）'))
      expect(withCmd.length).toBeGreaterThan(0)
      for (const p of withCmd) {
        expect(p).toContain('- 安裝：（沒有安裝步驟：這個專案不用安裝，跳過這一步')
        expect(p).toContain('- 測試：`node --test`')
        expect(p).toContain('- 建置：（沒有建置步驟，跳過這一步）')
        expect(p).not.toMatch(/^- (安裝|測試|建置|啟動)：.*null/m)
        expect(p).not.toContain('- 安裝：``')
        expect(p).not.toContain('npm ci')
      }
      // 做的人、驗證、審查、整體驗收、最終文件都看得到
      const has = (frag: string) => withCmd.some((p) => p.includes(frag))
      expect(has('工作項目 wi-1')).toBe(true)
      expect(has('工作項目 wi-2「API」')).toBe(true)
      expect(has('的「驗證」部門成員')).toBe(true)
      expect(has('的「審查」部門成員')).toBe(true)
      expect(has('整體驗收（第 1 輪）')).toBe(true)
      expect(has('寫最終的交接文件')).toBe(true)
    })

    it('已經有專案：不用專案骨架；排程漏掉一項驗收條件 → 平台退回重排', async () => {
      w = await createGitWorld()
      const c = await run(
        w,
        [{ department: 'planning', agent: 'scheduler', once: true, schedule: { uncovered: [2] } }],
        THREE,
      )
      expect(c.status).toBe('waiting_close_approval')
      expect(c.workItems.some((x) => x.scaffold)).toBe(false)
      const rejected = timelineOf(c, 'step.rejected').map((t) => t.message)
      expect(rejected).toHaveLength(1)
      expect(rejected[0]).toContain('驗收條件 ac-2 沒有任何工作項目涵蓋')
      const sched = prompts(w, (p) => p.includes('## 專案骨架與估計時間'))
      expect(sched).toHaveLength(2)
      expect(sched[0]).toContain('已經有專案')
      // 重排之後每一項都涵蓋到了
      expect(new Set(c.workItems.flatMap((x) => x.covers))).toEqual(
        new Set(['ac-1', 'ac-2', 'ac-3']),
      )
    })

    it('整體驗收不過 → 修正工作項目帶著那一項驗收條件的編號', async () => {
      w = await createGitWorld()
      const c = await run(
        w,
        [
          {
            department: 'verification',
            stepKind: 'acceptance',
            nth: 1,
            acceptance: { fail: [{ criterion: 2, role: 'backend', reason: '排序不對' }] },
          },
        ],
        THREE.slice(0, 1),
      )
      expect(c.status).toBe('waiting_close_approval')
      const fix = c.workItems.find((x) => x.source === 'acceptance')!
      expect(fix.covers).toEqual(['ac-2'])
      expect(fix.status).toBe('done')
    })

    it('落後通知照分鐘算：過了預計完成的那一分鐘就通知', async () => {
      w = await createGitWorld()
      const world = w
      world.launcher.hold = () => false
      let c = await world.h.engine.createCase('acme', {
        title: '記帳工具',
        idea: '做一個記帳工具',
        fake: script(
          [{ department: 'verification', workItem: 1, decision: 'question', question: '?' }],
          {
            options: 0,
            workItems: [
              {
                title: 'API',
                doneWhen: 'ok',
                role: 'backend',
                estimateMinutes: 8,
                dueAfterMinutes: 12,
              },
            ] as never,
          },
        ),
      })
      c = await settle(world.h, c.id, 30_000)
      await world.h.engine.approvePlan(c.id, {})
      c = await settle(world.h, c.id, 60_000)
      const item = c.workItems[0]!
      expect(item.estimateMinutes).toBe(8)
      expect(Date.parse(item.dueAt!) - Date.parse(c.scheduleStartedAt!)).toBe(12 * 60_000)
      world.h.clock.minutes(11)
      await world.h.engine.tick()
      expect(timelineOf(world.h.engine.getCase(c.id), 'schedule.late')).toHaveLength(0)
      world.h.clock.minutes(3)
      await world.h.engine.tick()
      const late = timelineOf(world.h.engine.getCase(c.id), 'schedule.late')
      expect(late).toHaveLength(1)
      expect(late[0]!.message).toMatch(/已經晚了 \d+ 分鐘/)
    })
  },
)
