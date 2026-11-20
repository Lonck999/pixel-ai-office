import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  CONFIG_FILES,
  FORMAT_DETAIL_EXAMPLES,
  FORMAT_DETAIL_SCHEMAS,
  HANDOFF_DECISIONS,
  SCHEDULE_WORK_ITEMS_EXAMPLE,
  acceptanceCounts,
  checkAcceptanceCoverage,
  checkDeliverableDetails,
  describeAcceptance,
  parseDetails,
  checkOptimizationMetrics,
  compareOptimizationMetrics,
  composeFakeDeliverable,
  optimizationKey,
  workItemSpecSchema,
  deliverableSchema,
  expectedFreshness,
  validateCompanyConfig,
} from '../index.ts'
import type { AcceptanceRound, ConfigFileKey, FakeResultSpec, KnownFormatId } from '../index.ts'

const defaultsDir = new URL('../../../config/defaults/', import.meta.url)
const read = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(name, defaultsDir), 'utf8')) as unknown

// 測試裡直接改 JSON 物件，用寬鬆型別比較好寫
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const FORMATS = Object.keys(FORMAT_DETAIL_SCHEMAS) as KnownFormatId[]

function base(formatId: string, decision: 'pass' | 'reject' | 'question', details: unknown) {
  return {
    decision,
    formatId,
    done: '做了',
    missing: '沒有',
    notes: '無',
    rejectReason: decision === 'reject' ? '不過' : null,
    question: decision === 'question' ? '一題' : null,
    workItems:
      formatId === 'plan'
        ? [{ id: 'wi-1', title: '登入', doneWhen: '能登入' }]
        : formatId === 'schedule'
          ? structuredClone(SCHEDULE_WORK_ITEMS_EXAMPLE)
          : [],
    details,
  }
}

function issues(formatId: string, decision: 'pass' | 'reject' | 'question', details: unknown) {
  const r = deliverableSchema.safeParse(base(formatId, decision, details))
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')} ${i.message}`)
}

const ex = (f: KnownFormatId): Loose => structuredClone(FORMAT_DETAIL_EXAMPLES[f])

describe('各交付格式的 details（#65）', () => {
  it('預設設定的 10 種交付格式都有 schema 與範例，範例本身通過檢查', () => {
    const file = read(CONFIG_FILES.departments) as { deliverableFormats: Array<{ id: string }> }
    expect(file.deliverableFormats.map((f) => f.id).sort()).toEqual([...FORMATS].sort())
    for (const f of FORMATS) expect(issues(f, 'pass', ex(f)), f).toEqual([])
  })

  it('認得的格式 pass 一定要有 details；退件與問題可以不給（驗證、審查退件例外）', () => {
    expect(issues('plan', 'pass', null)).toEqual([expect.stringContaining('要有 details')])
    expect(issues('plan', 'reject', null)).toEqual([])
    expect(issues('requirements-doc', 'question', null)).toEqual([])
    expect(issues('verification-report', 'reject', null)).toEqual([
      expect.stringContaining('要有 details'),
    ])
    expect(issues('review-notes', 'reject', null)).toEqual([
      expect.stringContaining('要有 details'),
    ])
  })

  it('不認得的格式（設定檔新增的部門）只檢查共同欄位', () => {
    expect(issues('security-report', 'pass', null)).toEqual([])
    expect(issues('security-report', 'pass', { anything: 1 })).toEqual([])
  })

  it('資料蒐集：新鮮度要跟日期與來源一致、重要說法兩個來源、查不到要寫查不到', () => {
    expect(
      expectedFreshness({ official: true, publishedAt: '2026-01-01', checkedAt: '2026-11-18' }),
    ).toBe('official-recent')
    expect(
      expectedFreshness({ official: true, publishedAt: '2025-01-01', checkedAt: '2026-11-18' }),
    ).toBe('unofficial-or-old')
    expect(
      expectedFreshness({ official: false, publishedAt: '2026-11-01', checkedAt: '2026-11-18' }),
    ).toBe('unofficial-or-old')
    expect(expectedFreshness({ official: true, publishedAt: null, checkedAt: '2026-11-18' })).toBe(
      'no-date',
    )

    const d = ex('research-report')
    d.items[0].publishedAt = null
    expect(issues('research-report', 'pass', d)).toEqual([expect.stringContaining('查不到日期')])
    const d2 = ex('research-report')
    d2.items[0].important = true
    expect(issues('research-report', 'pass', d2)).toEqual([expect.stringContaining('兩個來源')])
    const d3 = ex('research-report')
    d3.questions[1].answer = '沒有找到'
    expect(issues('research-report', 'pass', d3)).toEqual([expect.stringContaining('查不到')])
    const d4 = ex('research-report')
    d4.items[0].sourceUrl = 'ftp://x'
    expect(issues('research-report', 'pass', d4).join()).toContain('http')
    const d5 = ex('research-report')
    d5.questions[0].itemIds = ['nope']
    expect(issues('research-report', 'pass', d5)).toEqual([expect.stringContaining('nope')])
    const d6 = ex('research-report')
    d6.costAndLicense = []
    expect(issues('research-report', 'pass', d6)).toEqual([expect.stringContaining('費用與授權')])
  })

  it('資料蒐集：引用他公司報告超過期限（技術 30 天、產品 90 天）要重新查證', () => {
    const d = ex('research-report')
    d.reusedReports = [
      {
        companyId: 'other',
        ref: 'r1',
        kind: 'tech',
        reportDate: '2026-10-01',
        usedAt: '2026-11-18',
        rechecked: false,
      },
      {
        companyId: 'other',
        ref: 'r2',
        kind: 'product',
        reportDate: '2026-10-01',
        usedAt: '2026-11-18',
        rechecked: false,
      },
    ]
    expect(issues('research-report', 'pass', d)).toEqual([
      expect.stringMatching(/reusedReports\.0.*30 天/),
    ])
    d.reusedReports[0].rechecked = true
    expect(issues('research-report', 'pass', d)).toEqual([])
  })

  it('專案經理的工作單：workItemId 寫成空字串當成沒有（第二次角色實跑）；亂寫的 id 照樣擋', () => {
    const order = { to: 'documentation', task: '修正架構文件', doneWhen: '文件與程式一致' }
    const parse = (workItemId: unknown) =>
      FORMAT_DETAIL_SCHEMAS['work-order'].safeParse({
        ...(FORMAT_DETAIL_EXAMPLES['work-order'] as object),
        workOrders: [{ ...order, workItemId }],
      })
    const blank = parse('')
    expect(blank.success).toBe(true)
    if (blank.success) {
      expect(
        (blank.data as { workOrders: { workItemId: unknown }[] }).workOrders[0]!.workItemId,
      ).toBeNull()
    }
    expect(parse(null).success).toBe(true)
    expect(parse('wi-1').success).toBe(true)
    expect(parse('第 5 節').success).toBe(false)
  })

  it('需求：交給規劃時待確認要是空的', () => {
    const d = ex('requirements-doc')
    d.pending = [{ question: '要不要手機版？', impact: 'high', assumption: '先做（暫定）' }]
    expect(issues('requirements-doc', 'pass', d)).toEqual([expect.stringContaining('待確認')])
    expect(issues('requirements-doc', 'question', d)).toEqual([])
  })

  it('設計：每個畫面要有手機與電腦', () => {
    const d = ex('design-spec')
    d.screens[0].viewports = ['desktop']
    expect(issues('design-spec', 'pass', d)).toEqual([expect.stringContaining('手機')])
  })

  it('技能：外來的要使用者點頭；放進技能庫要過審查與驗證', () => {
    const d = ex('skill')
    d.origin = 'external'
    expect(issues('skill', 'pass', d).join()).toContain('來源網址')
    d.sourceUrl = 'https://example.com/skill'
    expect(issues('skill', 'pass', d).join()).toContain('使用者點頭')
    d.userApproval = 'approved'
    expect(issues('skill', 'pass', d)).toEqual([])
    d.verification = 'pending'
    expect(issues('skill', 'pass', d)).toEqual([expect.stringContaining('通過審查與驗證')])
  })

  it('開發：不能在 main 上、測試沒過不能交', () => {
    const d = ex('change-note')
    d.branch = 'main'
    d.tests.passed = false
    const got = issues('change-note', 'pass', d)
    expect(got).toHaveLength(2)
  })

  it('#92 優化報告：不能在 main 上、既有測試沒過不能交、不能改變行為', () => {
    const d = ex('optimization-report')
    d.branch = 'main'
    d.tests.passed = false
    d.behaviourChanged = true
    const got = issues('optimization-report', 'pass', d)
    expect(got).toHaveLength(3)
    expect(got.join()).toContain('不能改變行為')
    // 沒附數據：格式本身收（假 agent、真的 agent 都會到平台），由平台檢查退回
    const none = ex('optimization-report')
    none.metrics = []
    expect(issues('optimization-report', 'pass', none)).toEqual([])
    expect(checkOptimizationMetrics(none)).toEqual([
      expect.stringContaining('沒有附優化前後的數據'),
    ])
    expect(checkOptimizationMetrics(ex('optimization-report'))).toEqual([])
    expect(checkOptimizationMetrics({ branch: 'work/x' })[0]).toContain('格式不對')
    // 數據要寫怎麼量的
    const noMethod = ex('optimization-report')
    noMethod.metrics[0].method = ''
    expect(issues('optimization-report', 'pass', noMethod).join()).toContain('method')
  })

  it('#92 優化前後比較：至少一項變好、沒有一項變差才算改善', () => {
    const m = (before: number, after: number, betterWhen: 'lower' | 'higher' = 'lower') => ({
      name: `m${before}-${after}`,
      unit: 'ms',
      before,
      after,
      betterWhen,
      method: '量 3 次取中位數',
    })
    expect(compareOptimizationMetrics([m(10, 5)]).improved).toBe(true)
    expect(compareOptimizationMetrics([m(10, 10)]).improved).toBe(false)
    expect(compareOptimizationMetrics([m(10, 5), m(3, 4)])).toMatchObject({
      improved: false,
      worse: ['m3-4'],
    })
    expect(compareOptimizationMetrics([m(50, 80, 'higher')]).improved).toBe(true)
    expect(compareOptimizationMetrics([]).improved).toBe(false)
  })

  it('#92 優化需求：去重 key 不管空白、標點、大小寫；驗證 hard 不能交 pass、審查不能 hard', () => {
    expect(optimizationKey('performance', '清單 API：200ms 內回應！')).toBe(
      optimizationKey('performance', '清單 api 200 ms 內回應'),
    )
    expect(optimizationKey('refactor', 'x')).not.toBe(optimizationKey('performance', 'x'))
    const v = ex('verification-report')
    v.optimizationRequests = [{ target: '1 秒內載入', evidence: '量到 3 秒', scope: 'performance' }]
    expect(issues('verification-report', 'pass', v)).toEqual([])
    v.optimizationRequests[0].hard = true
    expect(issues('verification-report', 'pass', v)).toEqual([
      expect.stringContaining('硬性的完成條件'),
    ])
    v.criteria[0].result = 'fail'
    v.criteria[0].reproSteps = ['打開清單頁', '量載入時間']
    expect(issues('verification-report', 'reject', v)).toEqual([])
    const r = ex('review-notes')
    r.optimizationRequests = [
      { target: '重複的格式化', evidence: 'a.ts、b.ts', scope: 'refactor', hard: true },
    ]
    expect(issues('review-notes', 'pass', r)).toEqual([expect.stringContaining('hard 要是 false')])
    r.optimizationRequests[0].hard = false
    expect(issues('review-notes', 'pass', r)).toEqual([])
    // 範圍只能是 performance／refactor／dependencies
    r.optimizationRequests[0].scope = 'speed'
    expect(issues('review-notes', 'pass', r).join()).toContain('scope')
  })

  it('#92 排程的工作項目可以寫優化目標（role=optimization）', () => {
    expect(
      workItemSpecSchema.parse({
        id: 'wi-4',
        title: '清單效能',
        doneWhen: '200 ms 內',
        role: 'optimization',
        optimization: { target: '清單 API 200 ms 內' },
      }).optimization,
    ).toEqual({ target: '清單 API 200 ms 內', scope: 'performance', ui: false })
  })

  it('驗證：不過要有重現步驟；退件要指出哪一項不過', () => {
    const d = ex('verification-report')
    d.criteria[0].result = 'fail'
    expect(issues('verification-report', 'reject', d)).toEqual([
      expect.stringContaining('重現步驟'),
    ])
    expect(issues('verification-report', 'reject', ex('verification-report'))).toEqual([
      expect.stringContaining('退件要指出'),
    ])
    const ui = ex('verification-report')
    ui.uiChecks[1].matchesPrototype = false
    expect(issues('verification-report', 'pass', ui)).toEqual([
      expect.stringContaining('不能降低標準'),
    ])
  })

  it('審查：有一定要改就要退回；退回要至少一條；沒過不能合併', () => {
    const d = ex('review-notes')
    d.comments[0].severity = 'must-fix'
    expect(issues('review-notes', 'pass', d)).toEqual([expect.stringContaining('一定要改')])
    expect(issues('review-notes', 'reject', d)).toEqual([expect.stringContaining('沒通過不能合併')])
    d.merge.merged = false
    expect(issues('review-notes', 'reject', d)).toEqual([])
    expect(issues('review-notes', 'reject', ex('review-notes')).join()).toContain('至少一條')
  })

  it('文件：要有白話摘要與交接文件', () => {
    const d = ex('handover-doc')
    d.userSummary = ''
    expect(issues('handover-doc', 'pass', d).join()).toContain('userSummary')
  })

  it('假 agent：每種格式 × 每種結論都產生合格的交付', () => {
    for (const formatId of FORMATS) {
      for (const decision of HANDOFF_DECISIONS) {
        for (const agentSkill of ['tech-research', 'requirement-research']) {
          const spec: FakeResultSpec = {
            decision,
            departmentName: '部門',
            formatId,
            formatName: formatId,
            sections: ['做了什麼', '還缺什麼', '要注意什麼', '段落'],
            rejectReason: '不對',
            question: '一題',
            agentSkill,
            workItems: [
              {
                id: 'wi-1',
                title: '登入',
                doneWhen: '能登入',
                role: 'backend',
                priority: 'must',
                estimateHours: 1,
                dueAfterHours: 1,
              },
            ],
            options: 3,
          }
          const d = composeFakeDeliverable(spec)
          const r = deliverableSchema.safeParse(d)
          expect(
            r.success,
            `${formatId}/${decision}：${JSON.stringify(r.success ? [] : r.error.issues)}`,
          ).toBe(true)
          expect(checkDeliverableDetails(d)).toEqual([])
        }
      }
    }
  })
})

describe('部門設定：工具權限與工作說明（#65）', () => {
  function raw(): Record<ConfigFileKey, unknown> {
    return {
      company: read(CONFIG_FILES.company),
      departments: read(CONFIG_FILES.departments),
      flows: read(CONFIG_FILES.flows),
      layout: read(CONFIG_FILES.layout),
    }
  }
  function messages(r: Record<ConfigFileKey, unknown>): string[] {
    const v = validateCompanyConfig(r)
    return v.ok ? [] : v.errors.map((e) => `${e.path} ${e.message}`)
  }

  it('每個部門都要指定工具權限與工作說明', () => {
    const r = raw()
    const d = r.departments as Loose
    delete d.departments[0].toolProfile
    delete d.departments[1].prompt
    const got = messages(r)
    expect(got).toEqual(
      expect.arrayContaining([
        expect.stringContaining('departments[0].toolProfile'),
        expect.stringContaining('departments[1].prompt'),
      ]),
    )
  })

  it('工具名稱寫錯、Bash 設定矛盾、寫檔工具沒有可寫路徑、用 bypassPermissions 都擋', () => {
    const r = raw()
    const d = r.departments as Loose
    d.toolProfiles[0].tools.push('Reed')
    expect(messages(r).join()).toContain('toolProfiles[0].tools')

    const r2 = raw()
    const d2 = r2.departments as Loose
    const research = d2.toolProfiles.find((p: Loose) => p.id === 'research')
    research.bash.policy = 'any'
    const docs = d2.toolProfiles.find((p: Loose) => p.id === 'documentation')
    docs.writePaths = []
    const review = d2.toolProfiles.find((p: Loose) => p.id === 'review')
    review.bash.allow = []
    const dev = d2.toolProfiles.find((p: Loose) => p.id === 'development')
    dev.permissionMode = 'bypassPermissions'
    const got = messages(r2).join('\n')
    expect(got).toContain('允許 Bash，但 tools 裡沒有 Bash')
    expect(got).toContain('writePaths 是空的')
    expect(got).toContain('沒有列任何指令')
    expect(got).toContain('不能用 bypassPermissions')
  })

  it('工具權限設定 id 不能重複', () => {
    const r = raw()
    const d = r.departments as Loose
    d.toolProfiles.push(structuredClone(d.toolProfiles[0]))
    expect(messages(r).join()).toContain('工具權限設定 id「pm」重複')
  })
})

describe('#69 假 agent：技能草稿與引用其他公司的報告', () => {
  const spec = (over: Partial<FakeResultSpec>): FakeResultSpec => ({
    decision: 'pass',
    departmentName: '技能',
    formatId: 'skill',
    formatName: '技能',
    sections: [],
    ...over,
  })

  it('技能部門交出的是草稿（審查、驗證 pending，不在技能庫），外來的要等使用者點頭', () => {
    const d = composeFakeDeliverable(
      spec({
        skill: {
          id: 'excel-export',
          origin: 'external',
          sourceUrl: 'https://example.com/x',
          license: 'MIT',
        },
      }),
    )
    expect(checkDeliverableDetails(d)).toEqual([])
    expect(d.details).toMatchObject({
      skillId: 'excel-export',
      origin: 'external',
      license: 'MIT',
      review: 'pending',
      verification: 'pending',
      userApproval: 'pending',
      inLibrary: false,
    })
    const internal = composeFakeDeliverable(spec({}))
    expect(checkDeliverableDetails(internal)).toEqual([])
    expect(internal.details).toMatchObject({
      origin: 'internal',
      userApproval: 'not-needed',
      inLibrary: false,
    })
  })

  it('reusedReports 照劇本放進研究報告；過期沒重新查證，交付格式本身就擋', () => {
    const r = spec({
      formatId: 'research-report',
      departmentName: '資料蒐集',
      agentSkill: 'tech-research',
    })
    const ok = composeFakeDeliverable({
      ...r,
      reusedReports: [
        {
          companyId: 'alpha',
          ref: 'research:alpha-0001',
          kind: 'tech',
          reportDate: '2026-11-01',
          usedAt: '2026-11-19',
          rechecked: false,
        },
      ],
    })
    expect(checkDeliverableDetails(ok)).toEqual([])
    const old = composeFakeDeliverable({
      ...r,
      reusedReports: [
        {
          companyId: 'alpha',
          ref: 'research:alpha-0001',
          kind: 'tech',
          reportDate: '2026-10-01',
          usedAt: '2026-11-19',
          rechecked: false,
        },
      ],
    })
    expect(
      checkDeliverableDetails(old)
        .map((i) => i.message)
        .join(),
    ).toContain('30 天')
  })
})

describe('#94 整體驗收報告（acceptance-report）', () => {
  const ex = () => structuredClone(FORMAT_DETAIL_EXAMPLES['acceptance-report']) as Loose
  const msgs = (decision: 'pass' | 'reject', details: unknown) =>
    checkDeliverableDetails({ decision, formatId: 'acceptance-report', details }).map(
      (i) => i.message,
    )

  it('範例合格：通過與無法驗證都不算不過，verdict 是 pass', () => {
    expect(msgs('pass', ex())).toEqual([])
    expect(msgs('reject', ex()).join()).toContain('退件（reject）要有不過的項目')
  })

  it('不過的項目要寫 fixRole 與證據；有不過的 verdict 要是 fail、decision 要是 reject', () => {
    const d = ex()
    d.criteria[0].result = 'fail'
    d.criteria[0].evidence = ''
    const m = msgs('pass', d).join('｜')
    expect(m).toContain('不過的項目要寫交給哪個角色修（fixRole）')
    expect(m).toContain('不過的項目要寫證據')
    expect(m).toContain('verdict 要是 fail')
    d.criteria[0].fixRole = 'backend'
    d.criteria[0].evidence = '清單沒有多一筆'
    d.verdict = 'fail'
    expect(msgs('pass', d).join()).toContain('整體驗收沒過就不能交 pass')
    expect(msgs('reject', d)).toEqual([])
  })

  it('完整測試沒過也算沒過；沒有哪一項不過時要寫 fullTest.fixRole', () => {
    const d = ex()
    d.fullTest.passed = false
    expect(msgs('pass', d).join('｜')).toContain('fullTest.fixRole')
    d.fullTest.fixRole = 'backend'
    d.verdict = 'fail'
    expect(msgs('reject', d)).toEqual([])
    const b = ex()
    b.build.passed = false
    expect(msgs('pass', b).join()).toContain('verdict 要是 fail')
  })

  it('重複的編號、不認得的結果都擋下', () => {
    const d = ex()
    d.criteria[1].id = 'ac-1'
    expect(msgs('pass', d).join()).toContain('驗收條件「ac-1」重複了')
    const bad = ex()
    bad.criteria[0].result = 'skipped'
    expect(msgs('pass', bad).length).toBeGreaterThan(0)
  })

  it('平台檢查：每個驗收條件剛好一次、不能多、角色要存在', () => {
    const d = parseDetails('acceptance-report', ex())!
    const roles = new Set(['backend', 'frontend', 'db'])
    expect(checkAcceptanceCoverage(d, [{ id: 'ac-1' }, { id: 'ac-2' }], roles)).toEqual([])
    expect(
      checkAcceptanceCoverage(d, [{ id: 'ac-1' }, { id: 'ac-2' }, { id: 'ac-3' }], roles).join(),
    ).toContain('少了驗收條件 ac-3')
    expect(checkAcceptanceCoverage(d, [{ id: 'ac-1' }], roles).join()).toContain(
      '多了平台沒有給的驗收條件編號 ac-2',
    )
    const dup = parseDetails('acceptance-report', ex())!
    dup.criteria.push({ ...dup.criteria[0]! })
    expect(checkAcceptanceCoverage(dup, [{ id: 'ac-1' }, { id: 'ac-2' }], roles).join()).toContain(
      '驗收條件 ac-1 出現不只一次',
    )
    const role = parseDetails('acceptance-report', ex())!
    Object.assign(role.criteria[0]!, { result: 'fail', fixRole: 'devops', evidence: 'x' })
    expect(checkAcceptanceCoverage(role, [{ id: 'ac-1' }, { id: 'ac-2' }], roles).join()).toContain(
      'fixRole「devops」沒有 agent 負責（可用：backend、frontend、db）',
    )
  })

  it('假 agent：照劇本產生不過、無法驗證、漏掉的報告', () => {
    const spec: FakeResultSpec = {
      decision: 'reject',
      departmentName: '驗證',
      formatId: 'acceptance-report',
      formatName: '整體驗收報告',
      sections: [],
      acceptance: {
        criteria: [
          { id: 'ac-1', text: '一' },
          { id: 'ac-2', text: '二' },
          { id: 'ac-3', text: '三' },
          { id: 'ac-4', text: '四' },
        ],
        fail: [{ id: 'ac-2', role: 'frontend', reason: '按了沒反應' }],
        notVerifiable: ['ac-3'],
        omit: ['ac-4'],
      },
    }
    const d = composeFakeDeliverable(spec)
    expect(checkDeliverableDetails(d)).toEqual([])
    const a = parseDetails('acceptance-report', d.details)!
    expect(a.criteria.map((c) => `${c.id}:${c.result}:${c.fixRole}`)).toEqual([
      'ac-1:pass:null',
      'ac-2:fail:frontend',
      'ac-3:not-verifiable:null',
    ])
    expect(a.verdict).toBe('fail')
  })

  it('摘要：數字、完整測試、不過與無法驗證的項目逐項列出', () => {
    const round: AcceptanceRound = {
      round: 2,
      status: 'passed',
      requirementVersion: 3,
      criteria: [],
      criteriaHandoffId: null,
      verifiers: [],
      results: [
        {
          id: 'ac-1',
          text: '一',
          result: 'pass',
          evidence: 'e',
          howVerified: 'h',
          fixRole: null,
          fixHint: '',
          by: ['t'],
        },
        {
          id: 'ac-2',
          text: '二',
          result: 'not-verifiable',
          evidence: '',
          howVerified: '要真的金流',
          fixRole: null,
          fixHint: '',
          by: ['t'],
        },
      ],
      fullTests: [
        { agentId: 'test-engineer', command: 'npm test', passed: true, summary: '52 個全過' },
      ],
      fixWorkItemIds: [],
      summaryHandoffId: null,
      startedAt: '2026-11-20T00:00:00.000Z',
      finishedAt: null,
    }
    expect(acceptanceCounts(round)).toEqual({ total: 2, pass: 1, fail: 0, notVerifiable: 1 })
    expect(describeAcceptance(round).split('\n')).toEqual([
      '整體驗收通過（第 2 輪）：2 項驗收條件，1 項通過、0 項不過、1 項無法驗證（照需求文件 v3）',
      '完整測試（test-engineer）：npm test → 通過（52 個全過）',
      '無法驗證、請你自己確認的項目：',
      '- ac-2 二：要真的金流',
    ])
  })
})
