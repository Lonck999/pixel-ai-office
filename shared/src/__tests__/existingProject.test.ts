import { describe, expect, it } from 'vitest'
import {
  FORMAT_DETAIL_EXAMPLES,
  checkDeliverableDetails,
  companyRecordSchema,
  composeFakeDeliverable,
  createCaseRequestSchema,
  deliverableSchema,
  describeBaseline,
  flowCaseSchema,
  isSafeBranchName,
  newFailures,
  normalizeTestName,
  parseRepoInput,
  prBranchName,
  summarizeBaseline,
  summarizeCase,
  testsAcceptable,
} from '../index.ts'
import type { BaselineContext, BaselineDetails, FakeResultSpec } from '../index.ts'

/**
 * 看板 #100、#101 的資料格式：基準報告、跟基準比、優化案件的開案資料、來源倉庫的寫法。
 */

// 測試裡直接改 JSON 物件，用寬鬆型別比較好寫
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
const ex = (f: keyof typeof FORMAT_DETAIL_EXAMPLES): Loose =>
  structuredClone(FORMAT_DETAIL_EXAMPLES[f])

const OLD = 'test/report.test.js > 月報表四捨五入'
const NEW = 'test/sum.test.js > 加總'
const BASE: BaselineContext = { testsRunnable: true, failingTests: [OLD] }

function d(formatId: string, decision: 'pass' | 'reject', details: unknown) {
  return {
    decision,
    formatId,
    done: '做了',
    missing: '沒有',
    notes: '無',
    rejectReason: decision === 'reject' ? '不過' : null,
    details: details as Record<string, unknown>,
  }
}
const msgs = (
  formatId: string,
  decision: 'pass' | 'reject',
  details: unknown,
  baseline?: BaselineContext | null,
) =>
  checkDeliverableDetails(
    d(formatId, decision, details),
    baseline === undefined ? {} : { baseline },
  ).map((i) => i.message)

describe('基準報告（baseline-report）', () => {
  it('範例通過檢查；整理出「基準就失敗的測試」與「無法驗證的」', () => {
    expect(msgs('baseline-report', 'pass', ex('baseline-report'))).toEqual([])
    const sum = summarizeBaseline(ex('baseline-report') as BaselineDetails)
    expect(sum.testsRunnable).toBe(true)
    expect(sum.failingTests).toHaveLength(2)
    expect(sum.notVerifiable).toHaveLength(1)
    const text = describeBaseline({ ...ex('baseline-report'), ...sum })
    expect(text).toContain('npm test')
    expect(text).toContain('基準就已經失敗的測試（2 個')
    expect(text).toContain('這個環境沒辦法驗證的')
  })

  it('檢查：報告要在 verification/、要有 install 與 test、測試失敗要列名稱、跑不起來要寫原因與無法驗證的東西', () => {
    const a = ex('baseline-report')
    a.reportPath = 'docs/baseline.md'
    expect(msgs('baseline-report', 'pass', a)).toEqual(['基準報告要寫在 verification/ 底下'])
    const b = ex('baseline-report')
    b.commands = b.commands.filter((c: Loose) => c.kind !== 'install')
    expect(msgs('baseline-report', 'pass', b)[0]).toContain('kind=install')
    const c = ex('baseline-report')
    c.commands[1].failingTests = []
    expect(msgs('baseline-report', 'pass', c)[0]).toContain('測試失敗要列出失敗的測試名稱')
    const e = ex('baseline-report')
    e.commands[0] = { ...e.commands[0], result: 'not-runnable', summary: '' }
    e.notVerifiable = []
    expect(msgs('baseline-report', 'pass', e)).toEqual([
      '跑不起來要寫原因（缺什麼）',
      '有跑不起來的指令時，要在 notVerifiable 寫清楚哪些東西沒辦法驗證、為什麼',
    ])
    const f = ex('baseline-report')
    f.commands[3].failingTests = ['x']
    expect(msgs('baseline-report', 'pass', f)).toEqual(['沒有失敗的指令不能列失敗的測試'])
  })

  it('安裝跑不起來 = 測試跑不了；假 agent 的三種基準（全過、有失敗、裝不起來）都通過格式檢查', () => {
    const spec = (baseline: FakeResultSpec['baseline']): FakeResultSpec => ({
      decision: 'pass',
      departmentName: '驗證',
      formatId: 'baseline-report',
      formatName: '基準報告',
      sections: [],
      ...(baseline ? { baseline } : {}),
    })
    for (const b of [
      undefined,
      { failingTests: [OLD], notRunnable: false },
      { failingTests: [], notRunnable: true },
    ]) {
      const out = composeFakeDeliverable(spec(b))
      expect(deliverableSchema.safeParse(out).success, JSON.stringify(b)).toBe(true)
      const sum = summarizeBaseline(out.details as unknown as BaselineDetails)
      expect(sum.testsRunnable).toBe(b?.notRunnable !== true)
      expect(sum.failingTests).toEqual(b?.failingTests ?? [])
      expect(sum.notVerifiable.length > 0).toBe(b?.notRunnable === true)
    }
  })
})

describe('跟基準比：原本就失敗的不算、新的失敗才算', () => {
  it('比對測試名稱不看大小寫與多的空白', () => {
    expect(normalizeTestName('  Test/A.js  >  加總 ')).toBe('test/a.js > 加總')
    expect(newFailures([` ${OLD.toUpperCase()} `, NEW], BASE)).toEqual([NEW])
  })

  it('testsAcceptable：全過算過；沒有基準時沒過就是沒過；有基準時沒過的都在清單裡才算過；沒列名稱不算', () => {
    expect(testsAcceptable({ passed: true }, null)).toBe(true)
    expect(testsAcceptable({ passed: false, failingTests: [OLD] }, null)).toBe(false)
    expect(testsAcceptable({ passed: false, failingTests: [OLD] }, BASE)).toBe(true)
    expect(testsAcceptable({ passed: false, failingTests: [OLD, NEW] }, BASE)).toBe(false)
    expect(testsAcceptable({ passed: false, failingTests: [] }, BASE)).toBe(false)
    // 基準時測試就跑不起來：不算在案件上
    expect(testsAcceptable({ passed: false }, { testsRunnable: false, failingTests: [] })).toBe(
      true,
    )
    // 不知道基準（runner）：有列名稱就先放行
    expect(testsAcceptable({ passed: false, failingTests: [NEW] }, 'unknown')).toBe(true)
    expect(testsAcceptable({ passed: false, failingTests: [] }, 'unknown')).toBe(false)
  })

  it('驗證報告：沒過的只有基準那一個 → 可以交 pass、不能拿它退件；有新的失敗 → 不能交 pass', () => {
    const v = ex('verification-report')
    v.automatedTests = { command: 'npm test', passed: false, failingTests: [OLD] }
    expect(msgs('verification-report', 'pass', v, BASE)).toEqual([])
    expect(msgs('verification-report', 'reject', v, BASE)[0]).toContain('不能算在這個工作項目上')
    // 沒有基準的案件：照原本的規則，測試沒過不能交 pass
    expect(msgs('verification-report', 'pass', v, null)[0]).toContain('不能交 pass')
    v.automatedTests.failingTests = [OLD, NEW]
    const blamed = msgs('verification-report', 'pass', v, BASE)
    expect(blamed).toHaveLength(1)
    expect(blamed[0]).toContain(NEW)
    expect(blamed[0]).not.toContain(OLD)
    expect(msgs('verification-report', 'reject', v, BASE)).toEqual([])
    // 沒列名稱：請他列出來
    v.automatedTests.failingTests = []
    expect(msgs('verification-report', 'pass', v, BASE)[0]).toContain(
      'failingTests 列出沒過的測試名稱',
    )
  })

  it('格式本身的檢查（runner、事件）不知道基準：測試沒過但有列名稱的，交 pass 或退件都先收；沒列名稱照原本擋', () => {
    const v = ex('verification-report')
    v.automatedTests = { command: 'npm test', passed: false, failingTests: [NEW] }
    expect(deliverableSchema.safeParse(d('verification-report', 'pass', v)).success).toBe(true)
    expect(deliverableSchema.safeParse(d('verification-report', 'reject', v)).success).toBe(true)
    v.automatedTests.failingTests = []
    expect(deliverableSchema.safeParse(d('verification-report', 'pass', v)).success).toBe(false)
    const a = ex('acceptance-report')
    a.fullTest = {
      command: 'npm test',
      passed: false,
      summary: '',
      failingTests: [OLD],
      fixRole: null,
    }
    expect(deliverableSchema.safeParse(d('acceptance-report', 'pass', a)).success).toBe(true)
    a.verdict = 'fail'
    a.fullTest.fixRole = 'backend'
    expect(deliverableSchema.safeParse(d('acceptance-report', 'reject', a)).success).toBe(true)
    a.fullTest.fixRole = null
    expect(deliverableSchema.safeParse(d('acceptance-report', 'reject', a)).success).toBe(false)
  })

  it('整體驗收：沒過的都是基準的 → verdict 要是 pass；有新的失敗 → verdict 要是 fail、要寫交給誰修', () => {
    const a = ex('acceptance-report')
    a.fullTest = {
      command: 'npm test',
      passed: false,
      summary: '',
      failingTests: [OLD],
      fixRole: null,
    }
    expect(msgs('acceptance-report', 'pass', a, BASE)).toEqual([])
    a.verdict = 'fail'
    expect(msgs('acceptance-report', 'reject', a, BASE)[0]).toContain('verdict 要是 pass')
    a.fullTest.failingTests = [OLD, NEW]
    a.verdict = 'pass'
    const bad = msgs('acceptance-report', 'pass', a, BASE)
    expect(bad.some((m) => m.includes('fullTest.fixRole'))).toBe(true)
    expect(bad.some((m) => m.includes(NEW))).toBe(true)
    a.verdict = 'fail'
    a.fullTest.fixRole = 'backend'
    expect(msgs('acceptance-report', 'reject', a, BASE)).toEqual([])
    // 沒有基準：完整測試沒過就是不過
    a.fullTest.failingTests = [OLD]
    a.verdict = 'pass'
    a.fullTest.fixRole = null
    expect(msgs('acceptance-report', 'pass', a, null).length).toBeGreaterThan(0)
  })

  it('優化報告：既有測試沒過的都在基準清單裡才收', () => {
    const o = ex('optimization-report')
    o.tests = { command: 'npm test', passed: false, summary: '', failingTests: [OLD] }
    expect(msgs('optimization-report', 'pass', o, BASE)).toEqual([])
    expect(msgs('optimization-report', 'pass', o, null)[0]).toContain('既有的測試要全過')
    o.tests.failingTests = [NEW]
    expect(msgs('optimization-report', 'pass', o, BASE)[0]).toContain(NEW)
  })
})

describe('開案資料：一般／優化', () => {
  const ok = (v: unknown) => createCaseRequestSchema.safeParse(v).success

  it('一般案件照原本：要有 idea、不能帶 goals；優化案件要有目標（goals.text 或 idea）', () => {
    expect(ok({ idea: '做記帳' })).toBe(true)
    expect(ok({})).toBe(false)
    expect(ok({ idea: '  ' })).toBe(false)
    expect(ok({ idea: 'x', goals: { text: 'y' } })).toBe(false)
    expect(ok({ kind: 'standard', idea: 'x' })).toBe(true)
    expect(ok({ kind: 'optimize' })).toBe(false)
    expect(ok({ kind: 'optimize', goals: { scopes: ['performance'] } })).toBe(false)
    expect(
      ok({ kind: 'optimize', goals: { text: '打包小一半', scopes: ['performance', 'tests'] } }),
    ).toBe(true)
    expect(ok({ kind: 'optimize', idea: '加快' })).toBe(true)
    expect(ok({ kind: 'optimize', goals: { text: 'x', scopes: ['speed'] } })).toBe(false)
    expect(ok({ kind: 'other', idea: 'x' })).toBe(false)
  })

  it('舊的案件檔與公司狀態檔沒有新欄位也讀得進來（補上預設值）', () => {
    const t = '2026-11-20T00:00:00.000Z'
    const c = flowCaseSchema.parse({
      schemaVersion: 1,
      id: 'case-old',
      companyId: 'acme',
      title: '舊案件',
      idea: '以前開的',
      status: 'closed',
      flowId: 'dispatch-to-done',
      needsUi: false,
      chosenOptionId: null,
      approvedPlanHandoffId: null,
      mode: 'fake',
      fake: null,
      steps: [],
      workItems: [],
      handoffs: [],
      questions: [],
      gates: [],
      timeline: [],
      rejectCounts: {},
      dispatchCounts: {},
      nextSeq: 1,
      createdAt: t,
      updatedAt: t,
      closedAt: t,
    })
    expect(c).toMatchObject({
      kind: 'standard',
      goals: null,
      existingProject: false,
      baseline: null,
      pullRequest: null,
    })
    expect(summarizeCase(c)).toMatchObject({ kind: 'standard', pullRequestUrl: null })
    const rec = companyRecordSchema.parse({
      schemaVersion: 1,
      id: 'acme',
      name: '舊公司',
      floor: 1,
      status: 'active',
      priority: false,
      settings: { requireUserConfirmPlan: true, escalationPolicy: 'ask-user' },
      templateId: 'default',
      createdAt: t,
      updatedAt: t,
      container: { name: 'pao-company-acme', state: 'disabled', lastError: null },
    })
    expect(rec.source).toBeNull()
    expect(rec.timeline).toEqual([])
  })
})

describe('來源倉庫與分支名稱', () => {
  it('parseRepoInput 與 isSafeBranchName', () => {
    expect(parseRepoInput('a/b')).toEqual({ ok: true, owner: 'a', name: 'b', slug: 'a/b' })
    expect(parseRepoInput('https://github.com/a/b/')).toMatchObject({ ok: true, slug: 'a/b' })
    expect(parseRepoInput('http://github.com/a/b').ok).toBe(false)
    expect(parseRepoInput('-a/b').ok).toBe(false)
    for (const good of ['main', 'release/1.2', 'feat/x-y_z'])
      expect(isSafeBranchName(good)).toBe(true)
    for (const bad of ['', '-x', 'a..b', 'a b', 'x.lock', 'a//b', 'a/', 'x@{1}', 'a~1', 'a:b']) {
      expect(isSafeBranchName(bad), bad).toBe(false)
    }
    expect(isSafeBranchName(prBranchName('case-mabc-12ab', 'Hello World'))).toBe(true)
  })
})
