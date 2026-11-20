import { afterEach, describe, expect, it } from 'vitest'
import type { FlowCase, PlatformEvent, WorkItemWorktree } from '@pixel-ai-office/shared'
import type { CommitResult, MergeCheck, WorkspaceGitApi } from '../flow/workspaceGit.ts'
import { TEMPLATE_DIR, createHarness, nodePath, script, settle, until } from './flowHarness.ts'
import type { Harness, RuleInput } from './flowHarness.ts'

/**
 * #88 部門編制：架構師（要使用者核准）→ 排程規劃師（不用同意，平台檢查過直接派工）→
 * 照工作項目角色派給設計師／資料庫／後端／前端工程師（依賴的合併進 main 才開工）→
 * 驗證挑測試工程師或畫面驗證員 → 審查合併 → 回報；專案經理照排程追進度。
 * 用 config/defaults 的新設定（TEMPLATE_DIR）。
 */

/** 跟 config/defaults/fake-scenario.json 一樣的五個工作項目（有畫面的案件） */
const UI_ITEMS = [
  {
    title: '介面版面與視覺風格',
    doneWhen: '可點原型',
    role: 'ui-ux',
    priority: 'must' as const,
    estimateHours: 2,
    dueAfterHours: 2,
  },
  {
    title: '互動與各種狀態',
    doneWhen: '狀態都有設計',
    role: 'interaction',
    dependsOn: [1],
    priority: 'important' as const,
    estimateHours: 1,
    dueAfterHours: 3,
  },
  {
    title: '資料表與 migration',
    doneWhen: 'migration 可以跑',
    role: 'db',
    priority: 'must' as const,
    estimateHours: 2,
    dueAfterHours: 2,
  },
  {
    title: 'API 與商業邏輯',
    doneWhen: 'API 測試通過',
    role: 'backend',
    dependsOn: [3],
    priority: 'must' as const,
    estimateHours: 3,
    dueAfterHours: 5,
  },
  {
    title: '畫面與串接 API',
    doneWhen: '畫面跟設計稿一致',
    role: 'frontend',
    dependsOn: [1, 2, 4],
    priority: 'must' as const,
    estimateHours: 3,
    dueAfterHours: 8,
  },
]

const NEEDS_UI: RuleInput = { department: 'requirements', nth: 1, needsUi: true }

class FakeGit implements WorkspaceGitApi {
  readonly calls: string[] = []
  async ensureWorktree(_companyId: string, workItemId: string) {
    this.calls.push(`ensure ${workItemId}`)
    const worktree: WorkItemWorktree = {
      path: `.worktrees/${workItemId}`,
      branch: `work/${workItemId}`,
      base: 'base0000',
      status: 'active',
      error: null,
    }
    return { ok: true as const, worktree }
  }
  async removeWorktree(_companyId: string, wt: WorkItemWorktree): Promise<string | null> {
    this.calls.push(`remove ${wt.branch}`)
    return null
  }
  async checkMerged(_companyId: string, wt: WorkItemWorktree): Promise<MergeCheck> {
    this.calls.push(`merged ${wt.branch}`)
    return { merged: true, kind: 'merged', commit: `tip-${wt.branch}`, reason: '已在 main 上' }
  }
  async commitOutputs(): Promise<CommitResult> {
    return { committed: false, commit: null, error: null }
  }
  pathOf(rel: string | null): string {
    return rel ? `/workspace/${rel}` : '/workspace'
  }
}

let h: Harness | null = null
afterEach(async () => {
  await h?.close()
  h = null
})

async function setup(opts: { git?: WorkspaceGitApi; settings?: Record<string, unknown> } = {}) {
  const harness = await createHarness({}, undefined, opts.git ? { git: opts.git } : {})
  await harness.companies.add('acme', {
    template: TEMPLATE_DIR,
    ...(opts.settings ? { settings: opts.settings } : {}),
  })
  h = harness
  return harness
}

async function open(
  x: Harness,
  rules: RuleInput[],
  items: Array<Record<string, unknown>> = UI_ITEMS,
): Promise<FlowCase> {
  const c = await x.engine.createCase('acme', {
    title: '記帳網頁',
    idea: '做一個記帳網頁',
    fake: script(rules, { options: 0, workItems: items as never }),
  })
  return settle(x, c.id)
}

/** 開案 → 架構文件等核准 → 核准 → 一路做到等結案 */
async function toClose(
  x: Harness,
  rules: RuleInput[],
  items: Array<Record<string, unknown>> = UI_ITEMS,
): Promise<FlowCase> {
  let c = await open(x, rules, items)
  expect(c.status).toBe('waiting_architecture_approval')
  await x.engine.approvePlan(c.id, { comment: '可以' })
  c = await settle(x, c.id, 15_000)
  expect(c.status).toBe('waiting_close_approval')
  return c
}

function dispatchedAgents(c: FlowCase, workItemId: string): string[] {
  return c.steps
    .filter((s) => s.workItemId === workItemId && s.kind === 'main' && s.runIds.length > 0)
    .map((s) => `${s.nodeId}:${s.departmentId}/${s.agentId}`)
}

function timelineIndex(c: FlowCase, pred: (t: FlowCase['timeline'][number]) => boolean): number {
  return c.timeline.findIndex(pred)
}

describe('#88 架構文件核准關卡', { timeout: 30_000 }, () => {
  it('架構師交出架構文件 → 經專案經理轉給使用者核准；核准後交給排程規劃師（帶著核准過的架構文件）', async () => {
    const x = await setup()
    let c = await open(x, [NEEDS_UI])
    expect(nodePath(c, null)).toEqual(['pm-intake', 'req', 'architecture'])
    const arch = c.steps.find((s) => s.nodeId === 'architecture')!
    expect(arch).toMatchObject({ departmentId: 'planning', agentId: 'architect' })
    expect(c.status).toBe('waiting_architecture_approval')
    const gate = c.gates.find((g) => g.status === 'open')!
    expect(gate.kind).toBe('architecture')
    expect(gate.options).toEqual([])
    expect(gate.detail).toContain('系統架構：')
    expect(gate.detail).toContain('需要畫面：要')
    const archDoc = c.handoffs.find((hh) => hh.id === gate.handoffId)!
    expect(archDoc.formatId).toBe('architecture-doc')
    expect(c.needsUi).toBe(true)
    // 待你處理清單看得到；專案經理在等使用者
    const inbox = await x.engine.inbox()
    expect(inbox.gates.map((g) => g.kind)).toEqual(['architecture'])
    // 核准前排程規劃師不會動
    expect(c.steps.some((s) => s.agentId === 'scheduler')).toBe(false)

    await x.engine.approvePlan(c.id, { comment: '照這樣做' })
    c = x.engine.getCase(c.id)
    expect(c.approvedPlanHandoffId).toBe(gate.handoffId)
    const sched = c.steps.find((s) => s.nodeId === 'schedule')!
    expect(sched.agentId).toBe('scheduler')
    // 排程規劃師收到核准過的架構文件與使用者的意見
    expect(sched.inputHandoffIds[0]).toBe(gate.handoffId)
    const approval = c.handoffs.find((hh) => hh.id === sched.inputHandoffIds[1])!
    expect(approval).toMatchObject({ kind: 'gate', answer: '照這樣做' })
    expect(approval.done).toContain('核准架構文件')
  })

  it('要求修改：退回架構師（帶意見與原本的文件）→ 改好再給你核准；退回不算退件', async () => {
    const x = await setup()
    let c = await open(x, [NEEDS_UI])
    await expect((async () => x.engine.returnPlan(c.id, { comment: '' }))()).rejects.toMatchObject({
      statusCode: 400,
    })
    // 沒附方案時，指定不存在的方案 → 400
    await expect(x.engine.approvePlan(c.id, { optionId: 'option-x' })).rejects.toMatchObject({
      statusCode: 400,
    })
    const first = c.gates[0]!
    await x.engine.returnPlan(c.id, { comment: '資料庫改用 SQLite' })
    c = await settle(x, c.id)
    expect(c.gates.map((g) => `${g.kind}:${g.status}`)).toEqual([
      'architecture:returned',
      'architecture:open',
    ])
    expect(c.gates[0]!.comment).toBe('資料庫改用 SQLite')
    const archSteps = c.steps.filter((s) => s.nodeId === 'architecture')
    expect(archSteps).toHaveLength(2)
    const back = c.handoffs.find((hh) => hh.id === archSteps[1]!.inputHandoffIds.at(-1))!
    expect(back).toMatchObject({
      kind: 'gate',
      decision: 'reject',
      rejectReason: '資料庫改用 SQLite',
    })
    expect(archSteps[1]!.inputHandoffIds).toContain(first.handoffId)
    expect(c.rejectCounts['flow:requirement-to-plan'] ?? 0).toBe(0)
    expect(c.status).toBe('waiting_architecture_approval')
  })

  it('架構文件附方案時：一樣 2～3 個、剛好一個建議；選方案核准', async () => {
    const x = await setup()
    let c = await x.engine.createCase('acme', {
      idea: '做一個記帳網頁',
      fake: script([NEEDS_UI], { options: 2, workItems: UI_ITEMS as never }),
    })
    c = await settle(x, c.id)
    const gate = c.gates.find((g) => g.status === 'open')!
    expect(gate.kind).toBe('architecture')
    expect(gate.options.map((o) => o.recommended)).toEqual([false, true])
    await x.engine.approvePlan(c.id, { optionId: gate.options[0]!.id })
    c = x.engine.getCase(c.id)
    expect(c.chosenOptionId).toBe(gate.options[0]!.id)
  })

  it('只附一個方案：平台退回架構師重做（算一次退件），不開關卡', async () => {
    const x = await setup()
    let c = await x.engine.createCase('acme', {
      idea: '做一個記帳網頁',
      fake: script([{ department: 'planning', agent: 'architect', nth: 1, options: 1 }], {
        options: 0,
        workItems: UI_ITEMS as never,
      }),
    })
    c = await settle(x, c.id)
    const rej = c.handoffs.find((hh) => hh.kind === 'reject' && hh.from.kind === 'platform')!
    expect(rej.rejectReason).toContain('2～3 個')
    expect(c.steps.filter((s) => s.nodeId === 'architecture')).toHaveLength(2)
    expect(c.gates.map((g) => g.kind)).toEqual(['architecture'])
  })
})

describe('#88 排程：不用使用者同意、平台檢查', { timeout: 30_000 }, () => {
  it('排程通過檢查直接進圖 2，不開任何關卡；工作項目帶角色、依賴、優先程度、預計完成時間', async () => {
    const x = await setup()
    let c = await open(x, [NEEDS_UI])
    const approvedAt = x.clock.now().getTime()
    await x.engine.approvePlan(c.id, {})
    c = await settle(x, c.id, 15_000)
    // 只有架構核准與結案兩個關卡
    expect(c.gates.map((g) => g.kind)).toEqual(['architecture', 'close'])
    expect(x.events.filter((e) => e.type === 'gate.opened')).toHaveLength(2)
    const sched = c.handoffs.find((hh) => hh.id === c.scheduleHandoffId)!
    expect(sched.formatId).toBe('schedule')
    expect(c.timeline.some((t) => t.type === 'schedule.accepted')).toBe(true)
    expect(c.scheduleStartedAt).not.toBeNull()
    const byTitle = new Map(c.workItems.map((w) => [w.title, w]))
    expect(byTitle.get('畫面與串接 API')).toMatchObject({
      role: 'frontend',
      dependsOn: ['wi-1', 'wi-2', 'wi-4'],
      priority: 'must',
      estimateHours: 3,
    })
    const due = Date.parse(byTitle.get('API 與商業邏輯')!.dueAt!)
    expect(due - Date.parse(c.scheduleStartedAt!)).toBe(5 * 3_600_000)
    expect(Date.parse(c.scheduleStartedAt!)).toBeGreaterThanOrEqual(approvedAt)
    // 工作單寫明交給誰（角色）、依賴
    const wo = c.handoffs.find((hh) => hh.kind === 'work-order' && hh.workItemId === 'wi-5')!
    expect(wo.sections.find((s) => s.title === '交給誰')?.body).toContain('前端工程師')
    expect(wo.sections.find((s) => s.title.startsWith('依賴'))?.body).toContain('wi-4')
  })

  it('角色沒有人負責：平台退回排程規劃師重做；一直不對第 3 次找使用者', async () => {
    const x = await setup()
    let c = await open(
      x,
      [],
      [{ title: '部署設定', doneWhen: '可以部署', role: 'devops', estimateHours: 1 }],
    )
    await x.engine.approvePlan(c.id, {})
    c = await settle(x, c.id)
    const rejects = c.handoffs.filter((hh) => hh.kind === 'reject' && hh.from.kind === 'platform')
    expect(rejects).toHaveLength(3)
    expect(rejects[0]!.rejectReason).toContain('role「devops」沒有 agent 負責')
    expect(c.steps.filter((s) => s.nodeId === 'schedule').length).toBe(4)
    expect(c.questions.find((q) => q.status === 'open')?.kind).toBe('escalation-reject')
    expect(c.flowId).toBe('requirement-to-plan')
    expect(c.workItems).toEqual([])
  })

  it('依賴有循環：交付過不了格式檢查，排程不算數、不會派工（runner 的格式檢查擋下，平台帶原因重做或問你）', async () => {
    const x = await setup()
    let c = await open(
      x,
      [],
      [
        { title: 'A', doneWhen: 'a', role: 'backend', dependsOn: [2] },
        { title: 'B', doneWhen: 'b', role: 'backend', dependsOn: [1] },
      ],
    )
    await x.engine.approvePlan(c.id, {})
    c = await settle(x, c.id)
    expect(c.scheduleHandoffId).toBeNull()
    expect(c.flowId).toBe('requirement-to-plan')
    expect(c.workItems).toEqual([])
    const sched = c.steps.find((s) => s.nodeId === 'schedule')!
    expect(sched.status).toBe('held')
    expect(c.questions.find((q) => q.status === 'open')?.text).toContain('沒有交出規定格式')
  })
})

describe('#88 照角色派工、依賴、要不要畫面', { timeout: 30_000 }, () => {
  it('有畫面的案件：每個工作項目派給對應角色的人；依賴的做完（合併）才開工；沒依賴的同時開工；驗證挑對的人', async () => {
    const x = await setup()
    const c = await toClose(x, [NEEDS_UI])
    expect(dispatchedAgents(c, 'wi-1')).toEqual([
      'dev:design/ui-ux-designer',
      'verify:verification/ui-verifier',
      'review:review/review-1',
    ])
    expect(dispatchedAgents(c, 'wi-2')[0]).toBe('dev:design/interaction-designer')
    expect(dispatchedAgents(c, 'wi-3')).toEqual([
      'dev:development/db-engineer',
      'verify:verification/test-engineer',
      'review:review/review-1',
    ])
    expect(dispatchedAgents(c, 'wi-4')[0]).toBe('dev:development/backend-engineer')
    expect(dispatchedAgents(c, 'wi-5')).toEqual([
      'dev:development/frontend-engineer',
      'verify:verification/ui-verifier',
      'review:review/review-1',
    ])
    // 依賴順序：依賴的工作項目都做完（審查合併）之後，才派出依賴它們的
    const devDispatch = (wi: string) => {
      const s = c.steps.find((x2) => x2.workItemId === wi && x2.nodeId === 'dev')!
      return timelineIndex(c, (t) => t.type === 'step.dispatched' && t.stepId === s.id)
    }
    const done = (wi: string) => {
      const title = c.workItems.find((w) => w.id === wi)!.title
      return timelineIndex(c, (t) => t.type === 'work-item.done' && t.message.includes(title))
    }
    for (const [wi, deps] of [
      ['wi-2', ['wi-1']],
      ['wi-4', ['wi-3']],
      ['wi-5', ['wi-1', 'wi-2', 'wi-4']],
    ] as const) {
      for (const d of deps) expect(devDispatch(wi), `${wi} 在 ${d} 之後`).toBeGreaterThan(done(d))
    }
    // 沒有依賴的（wi-1 設計、wi-3 資料庫）在任何一項做完之前就都派出了（同時開工）
    const firstDone = Math.min(...['wi-1', 'wi-3'].map(done))
    expect(devDispatch('wi-1')).toBeLessThan(firstDone)
    expect(devDispatch('wi-3')).toBeLessThan(firstDone)
    // 等依賴有記在時間軸
    expect(c.timeline.some((t) => t.type === 'work-item.waiting-deps')).toBe(true)
    expect(c.workItems.every((w) => w.status === 'done')).toBe(true)
  })

  it('沒有畫面的案件：設計工作項目略過、依賴它們的照樣開工；不派給設計師與畫面驗證員', async () => {
    const x = await setup()
    const c = await toClose(x, [])
    expect(c.needsUi).toBe(false)
    const skipped = c.workItems.filter((w) => w.status === 'cancelled')
    expect(skipped.map((w) => w.role)).toEqual(['ui-ux', 'interaction'])
    expect(skipped.every((w) => w.skipReason?.includes('不需要畫面'))).toBe(true)
    expect(c.steps.some((s) => s.workItemId === 'wi-1' || s.workItemId === 'wi-2')).toBe(false)
    const used = new Set(c.steps.map((s) => s.agentId))
    for (const a of ['ui-ux-designer', 'interaction-designer', 'ui-verifier']) {
      expect(used.has(a), a).toBe(false)
    }
    // 前端工作項目（依賴兩個被略過的設計）照樣做完，驗證由測試工程師做
    expect(dispatchedAgents(c, 'wi-5')).toEqual([
      'dev:development/frontend-engineer',
      'verify:verification/test-engineer',
      'review:review/review-1',
    ])
    // 資料庫、後端、前端 3 項＋必要的都合併後平台排的整體優化（#92）
    const done = c.workItems.filter((w) => w.status === 'done')
    expect(done).toHaveLength(4)
    expect(
      done.filter((w) => w.role === 'optimization').map((w) => w.optimization?.trigger),
    ).toEqual(['holistic'])
    expect(c.timeline.filter((t) => t.type === 'work-item.skipped')).toHaveLength(2)
  })

  it('驗證退件退回做的人（照角色），改完從驗證重走', async () => {
    const x = await setup()
    const c = await toClose(
      x,
      [
        {
          department: 'verification',
          workItem: 2,
          nth: 1,
          decision: 'reject',
          rejectReason: 'API 回 500',
        },
      ],
      [
        { title: '資料表', doneWhen: 'ok', role: 'db' },
        { title: 'API', doneWhen: 'ok', role: 'backend', dependsOn: [1] },
      ],
    )
    expect(dispatchedAgents(c, 'wi-2')).toEqual([
      'dev:development/backend-engineer',
      'verify:verification/test-engineer',
      'dev:development/backend-engineer',
      'verify:verification/test-engineer',
      'review:review/review-1',
    ])
  })

  it('依賴的工作項目合併進 main 之後，平台才替依賴它的工作項目建 worktree（從那時的 main 開）', async () => {
    const git = new FakeGit()
    const x = await setup({ git })
    await toClose(
      x,
      [],
      [
        { title: '資料表', doneWhen: 'ok', role: 'db' },
        { title: 'API', doneWhen: 'ok', role: 'backend', dependsOn: [1] },
        { title: '匯出', doneWhen: 'ok', role: 'backend' },
      ],
    )
    const at = (s: string) => git.calls.indexOf(s)
    expect(at('ensure wi-1')).toBeGreaterThanOrEqual(0)
    expect(at('merged work/wi-1')).toBeGreaterThan(at('ensure wi-1'))
    // wi-2 依賴 wi-1：wi-1 確認合併之後才建 wi-2 的 worktree
    expect(at('ensure wi-2')).toBeGreaterThan(at('merged work/wi-1'))
    // wi-3 沒有依賴：跟 wi-1 一起開工
    expect(at('ensure wi-3')).toBeLessThan(at('merged work/wi-1'))
  })
})

describe('#88 專案經理照排程追進度', { timeout: 30_000 }, () => {
  it('過了預計完成時間還沒做完 → 通知使用者一次（交接單、時間軸、SSE、待你處理清單）；做完的不通知', async () => {
    const x = await setup()
    // 資料庫工程師一直做不完（卡在執行中）；其他照常
    x.launcher.hold = (spec) =>
      (spec.job.fake as { result?: { workItemTitle?: string } } | undefined)?.result
        ?.workItemTitle === '資料表'
    let c = await open(
      x,
      [],
      [
        { title: '資料表', doneWhen: 'ok', role: 'db', estimateHours: 1, dueAfterHours: 2 },
        { title: '匯出', doneWhen: 'ok', role: 'backend', estimateHours: 1, dueAfterHours: 1 },
        { title: 'API', doneWhen: 'ok', role: 'backend', dependsOn: [1], dueAfterHours: 4 },
      ],
    )
    await x.engine.approvePlan(c.id, {})
    await until(
      x,
      () => x.engine.getCase(c.id).workItems.find((w) => w.title === '匯出')?.status === 'done',
      '匯出做完',
    )
    // 1.5 小時：還沒到任何一項的預計時間（匯出已經做完）
    x.clock.minutes(90)
    await x.engine.tick()
    c = x.engine.getCase(c.id)
    expect(c.workItems.some((w) => w.lateNotifiedAt)).toBe(false)
    // 2.5 小時：資料表過了 2 小時的預計時間；API 還沒到 4 小時
    x.clock.minutes(60)
    await x.engine.tick()
    c = x.engine.getCase(c.id)
    const late = c.workItems.filter((w) => w.lateNotifiedAt)
    expect(late.map((w) => w.title)).toEqual(['資料表'])
    const ev = x.events.filter(
      (e): e is Extract<PlatformEvent, { type: 'schedule.late' }> => e.type === 'schedule.late',
    )
    expect(ev).toHaveLength(1)
    expect(ev[0]!.text).toContain('資料表')
    expect(ev[0]!.text).toContain('正在做')
    const notify = c.handoffs.find((hh) => hh.kind === 'notify' && hh.to.kind === 'user')!
    expect(notify.from).toMatchObject({ departmentId: 'pm', agentId: 'pm-1' })
    expect(c.timeline.some((t) => t.type === 'schedule.late')).toBe(true)
    const inbox = await x.engine.inbox()
    expect(inbox.late?.map((l) => l.title)).toEqual(['資料表'])
    // 再檢查一次不重複通知；4.5 小時 API（等依賴中）也落後了
    x.clock.minutes(120)
    await x.engine.tick()
    c = x.engine.getCase(c.id)
    const ev2 = x.events.filter((e) => e.type === 'schedule.late')
    expect(ev2).toHaveLength(2)
    const apiNote = c.timeline.filter((t) => t.type === 'schedule.late').at(-1)!
    expect(apiNote.message).toContain('API')
    expect(apiNote.message).toContain('在等依賴的工作項目 wi-1')
    x.launcher.hold = () => false
  })
})
