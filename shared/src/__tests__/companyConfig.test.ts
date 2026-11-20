import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  CONFIG_FILES,
  checkPlanForGate,
  formatConfigErrors,
  formatPath,
  validateCompanyConfig,
} from '../index.ts'
import type { ConfigFileKey } from '../index.ts'

const defaultsDir = new URL('../../../config/defaults/', import.meta.url)

type RawConfig = Record<ConfigFileKey, unknown>

/** 每次都重新讀一份預設設定，讓各測試可以放心改 */
function loadDefaults(): RawConfig {
  const read = (name: string): unknown =>
    JSON.parse(readFileSync(new URL(name, defaultsDir), 'utf8')) as unknown
  return {
    company: read(CONFIG_FILES.company),
    departments: read(CONFIG_FILES.departments),
    flows: read(CONFIG_FILES.flows),
    layout: read(CONFIG_FILES.layout),
  }
}

// 測試裡直接改 JSON 物件，用寬鬆型別比較好寫
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

function messages(raw: RawConfig): string[] {
  const result = validateCompanyConfig(raw)
  if (result.ok) return []
  return result.errors.map((e) => `${e.file} ${e.path} ${e.message}`)
}

describe('預設公司設定', () => {
  it('通過驗證', () => {
    const result = validateCompanyConfig(loadDefaults())
    if (!result.ok) throw new Error(formatConfigErrors(result.errors))
    expect(result.ok).toBe(true)
  })

  it('有第一版的 10 個部門，資料蒐集部有 2 個 agent', () => {
    const result = validateCompanyConfig(loadDefaults())
    if (!result.ok) throw new Error('預設設定沒過')
    const deps = result.config.departments.departments
    expect(deps.map((d) => d.name)).toEqual([
      '專案經理',
      '需求',
      '規劃',
      '資料蒐集',
      '設計',
      '技能',
      '開發',
      '驗證',
      '審查',
      '文件',
    ])
    expect(deps.find((d) => d.id === 'research')?.agents.map((a) => a.name)).toEqual([
      '需求資料蒐集',
      '技術資料蒐集',
    ])
  })

  it('只有專案經理與需求部門可以直接找使用者；審查部門可以合併', () => {
    const result = validateCompanyConfig(loadDefaults())
    if (!result.ok) throw new Error('預設設定沒過')
    const deps = result.config.departments.departments
    expect(deps.filter((d) => d.permissions.canContactUser).map((d) => d.id)).toEqual([
      'pm',
      'requirements',
    ])
    expect(deps.filter((d) => d.permissions.canMerge).map((d) => d.id)).toEqual(['review'])
  })

  it('流程含退件迴圈與架構核准關卡（#88），公司預設要核准', () => {
    const result = validateCompanyConfig(loadDefaults())
    if (!result.ok) throw new Error('預設設定沒過')
    const { flows, company } = result.config
    expect(company.settings.requireUserConfirmPlan).toBe(true)
    const f1 = flows.flows.find((f) => f.id === 'requirement-to-plan')
    const f2 = flows.flows.find((f) => f.id === 'dispatch-to-done')
    const f1Rejects = f1?.edges.filter((e) => e.kind === 'reject').map((e) => `${e.from}->${e.to}`)
    expect(f1Rejects).toEqual(['architecture->req', 'schedule->architecture'])
    // 只有架構文件要使用者核准；排程不用（核准後直接到排程規劃師，排程交出就進圖 2）
    expect(f1?.nodes.filter((n) => n.type === 'userGate').map((n) => n.id)).toEqual([
      'confirm-architecture',
    ])
    expect(f1?.edges.find((e) => e.kind === 'approve')?.to).toBe('schedule')
    expect(f1?.edges.find((e) => e.from === 'schedule' && e.kind === 'handoff')?.to).toBe(
      'to-dispatch',
    )
    expect(f2?.nodes.find((n) => n.id === 'dev')).toMatchObject({ assign: 'role' })
    expect(f2?.nodes.find((n) => n.id === 'verify')).toMatchObject({ assign: 'verifier' })
    const rejects = f2?.edges.filter((e) => e.kind === 'reject').map((e) => `${e.from}->${e.to}`)
    // #94：整體驗收不過 → 開修正工作項目給開發
    expect(rejects).toEqual(['verify->dev', 'review->dev', 'acceptance->dev'])
  })

  it('格局有每個部門一區，加上茶水間、會議桌、貓窩', () => {
    const result = validateCompanyConfig(loadDefaults())
    if (!result.ok) throw new Error('預設設定沒過')
    const kinds = result.config.layout.zones.map((z) => z.kind)
    expect(kinds.filter((k) => k === 'department')).toHaveLength(10)
    expect(kinds).toEqual(expect.arrayContaining(['pantry', 'meeting', 'catBed']))
  })
})

describe('錯誤的設定', () => {
  it('流程的邊引用不存在的部門', () => {
    const raw = loadDefaults()
    const flows = raw.flows as Loose
    flows.flows[0].nodes.push({
      type: 'department',
      id: 'ghost',
      label: '幽靈部門',
      department: 'marketing',
    })
    flows.flows[0].edges.push({ id: 'e-ghost', from: 'req', to: 'ghost', kind: 'handoff' })
    const msgs = messages(raw)
    expect(msgs.some((m) => m.includes('不存在的部門「marketing」'))).toBe(true)
  })

  it('邊指到不存在的節點', () => {
    const raw = loadDefaults()
    ;(raw.flows as Loose).flows[1].edges[1].to = 'nobody'
    const msgs = messages(raw)
    expect(msgs).toContain(
      'flows.json flows[1].edges[1].to 流程「dispatch-to-done」的邊「e-dispatch」的終點「nobody」不是這張流程圖的節點',
    )
  })

  it('部門 id 重複', () => {
    const raw = loadDefaults()
    const deps = (raw.departments as Loose).departments
    deps[1].id = 'pm'
    const msgs = messages(raw)
    expect(msgs.some((m) => m.includes('部門 id「pm」重複'))).toBe(true)
  })

  it('agent id 在整家公司內重複', () => {
    const raw = loadDefaults()
    const deps = (raw.departments as Loose).departments
    deps[2].agents[0].id = 'pm-1'
    expect(messages(raw).some((m) => m.includes('agent id「pm-1」重複'))).toBe(true)
  })

  it('流程節點引用的 agent 不在該部門', () => {
    const raw = loadDefaults()
    const node = (raw.flows as Loose).flows[0].nodes.find((n: Loose) => n.id === 'tech-research')
    node.agent = 'design-1'
    expect(messages(raw).some((m) => m.includes('agent「design-1」不在部門「research」裡'))).toBe(
      true,
    )
  })

  it('沒有找使用者權限的部門連到使用者', () => {
    const raw = loadDefaults()
    ;(raw.flows as Loose).flows[0].edges.push({
      id: 'e-plan-ask-user',
      from: 'architecture',
      to: 'user-answer',
      kind: 'query',
      bidirectional: true,
    })
    expect(messages(raw).some((m) => m.includes('沒有 canContactUser 權限'))).toBe(true)
  })

  it('確認關卡少了「要改」的邊、引用不認得的設定', () => {
    const raw = loadDefaults()
    const flow = (raw.flows as Loose).flows[0]
    flow.edges = flow.edges.filter((e: Loose) => e.kind !== 'revise')
    flow.nodes.find((n: Loose) => n.id === 'confirm-architecture').settingKey = 'alwaysYes'
    const msgs = messages(raw)
    expect(msgs.some((m) => m.includes('要同時有「可以」（approve）與「要改」（revise）'))).toBe(
      true,
    )
    expect(msgs.some((m) => m.includes('不認得的公司設定「alwaysYes」'))).toBe(true)
  })

  it('#88 照角色派工的預設角色要有 agent 負責；agent 自己的工具權限設定與交付格式要存在', () => {
    const raw = loadDefaults()
    const dev = (raw.flows as Loose).flows[1].nodes.find((n: Loose) => n.id === 'dev')
    dev.defaultRole = 'devops'
    const planning = (raw.departments as Loose).departments.find((d: Loose) => d.id === 'planning')
    planning.agents[0].toolProfile = 'nope'
    planning.agents[1].deliverableFormat = 'nope-format'
    const msgs = messages(raw)
    expect(msgs.some((m) => m.includes('預設角色「devops」沒有 agent 負責'))).toBe(true)
    expect(msgs.some((m) => m.includes('agent「architect」的工具權限設定「nope」不存在'))).toBe(
      true,
    )
    expect(msgs.some((m) => m.includes('agent「scheduler」的交付格式「nope-format」不存在'))).toBe(
      true,
    )
  })

  it('節點從起點走不到', () => {
    const raw = loadDefaults()
    ;(raw.flows as Loose).flows[1].nodes.push({
      type: 'department',
      id: 'island',
      label: '孤島',
      department: 'design',
    })
    expect(messages(raw).some((m) => m.includes('節點「island」從起點走不到'))).toBe(true)
  })

  it('end 接到不存在的流程、entryFlow 不存在', () => {
    const raw = loadDefaults()
    const flows = raw.flows as Loose
    flows.entryFlow = 'nope'
    flows.flows[0].nodes.find((n: Loose) => n.id === 'to-dispatch').next = 'missing-flow'
    const msgs = messages(raw)
    expect(msgs.some((m) => m.includes('開案流程「nope」不存在'))).toBe(true)
    expect(msgs.some((m) => m.includes('要接的流程「missing-flow」不存在'))).toBe(true)
  })

  it('交付格式少了必要段落、部門引用不存在的交付格式', () => {
    const raw = loadDefaults()
    const file = raw.departments as Loose
    file.deliverableFormats[0].sections = ['做什麼']
    file.departments[3].deliverableFormat = 'poem'
    const msgs = messages(raw)
    expect(msgs.some((m) => m.includes('少了必要段落「還缺什麼」'))).toBe(true)
    expect(msgs.some((m) => m.includes('交付格式「poem」不存在'))).toBe(true)
  })

  it('格局：區域重疊、超出範圍、缺共用區、部門沒有區域', () => {
    const raw = loadDefaults()
    const layout = raw.layout as Loose
    layout.zones = layout.zones.filter(
      (z: Loose) => z.kind !== 'catBed' && z.department !== 'documentation',
    )
    layout.zones[0].w = 100
    const msgs = messages(raw)
    expect(msgs.some((m) => m.includes('超出樓層範圍'))).toBe(true)
    expect(msgs.some((m) => m.includes('重疊'))).toBe(true)
    expect(msgs.some((m) => m.includes('缺少共用區「貓窩」'))).toBe(true)
    expect(msgs.some((m) => m.includes('部門「documentation」要剛好一個部門區'))).toBe(true)
  })

  it('格式錯誤用中文說明，並指出檔案與位置', () => {
    const raw = loadDefaults()
    ;(raw.company as Loose).status = 'closed'
    ;(raw.departments as Loose).departments[0].id = 'PM 部門'
    const result = validateCompanyConfig(raw)
    expect(result.ok).toBe(false)
    if (result.ok) return
    const text = formatConfigErrors(result.errors)
    expect(text).toContain('company.json 的 status：狀態只能是 active、paused、archived')
    expect(text).toContain('departments.json 的 departments[0].id：id 只能用小寫英文')
  })

  it('多出不認得的欄位會被擋下（避免打錯字沒發現）', () => {
    const raw = loadDefaults()
    ;(raw.company as Loose).setings = {}
    const result = validateCompanyConfig(raw)
    expect(result.ok).toBe(false)
  })
})

describe('工作項目拆分與匯合（#64）', () => {
  it('預設流程：專案經理分派是拆分節點、整體驗收是匯合節點（#94），通過才到完成報告', () => {
    const result = validateCompanyConfig(loadDefaults())
    if (!result.ok) throw new Error(formatConfigErrors(result.errors))
    const f = result.config.flows.flows[1]!
    const byId = new Map(f.nodes.map((n) => [n.id, n]))
    expect(byId.get('pm-dispatch')).toMatchObject({ workItems: 'split' })
    expect(byId.get('acceptance')).toMatchObject({
      workItems: 'join',
      acceptance: true,
      department: 'verification',
      agent: 'test-engineer',
    })
    expect(byId.get('pm-report')).not.toHaveProperty('workItems')
    const next = (id: string) =>
      f.edges.filter((e) => e.from === id && e.kind === 'handoff').map((e) => e.to)
    expect(next('review')).toEqual(['acceptance'])
    expect(next('acceptance')).toEqual(['pm-report'])
    expect(next('pm-report')).toEqual(['done'])
  })

  it('#96 預設設定：派工節點平台代辦、文件部門只在兩個時間點跑；byPlatform 只能設在拆分節點', () => {
    const raw = loadDefaults()
    const f = (raw.flows as Loose).flows[1]
    expect(f.nodes.find((n: Loose) => n.id === 'pm-dispatch')).toMatchObject({
      workItems: 'split',
      byPlatform: true,
    })
    const docs = (raw.departments as Loose).departments.find((d: Loose) => d.id === 'documentation')
    expect(docs.permissions).toMatchObject({
      receivesAllDeliverables: true,
      documentsAtMilestones: true,
    })
    expect(validateCompanyConfig(raw).ok).toBe(true)
    f.nodes.find((n: Loose) => n.id === 'pm-report').byPlatform = true
    const r = validateCompanyConfig(raw)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(formatConfigErrors(r.errors)).toContain('不是拆分節點（workItems=split）')
  })

  it('#94 整體驗收節點：要是匯合節點、要有下一關、同一張圖要有拆分節點', () => {
    const notJoin = loadDefaults()
    const f1 = (notJoin.flows as Loose).flows[1]
    delete f1.nodes.find((n: Loose) => n.id === 'acceptance').workItems
    const r1 = validateCompanyConfig(notJoin)
    expect(r1.ok).toBe(false)
    if (!r1.ok) expect(formatConfigErrors(r1.errors)).toContain('要設 workItems=join')

    const noSplit = loadDefaults()
    const f2 = (noSplit.flows as Loose).flows[1]
    delete f2.nodes.find((n: Loose) => n.id === 'pm-dispatch').workItems
    const r2 = validateCompanyConfig(noSplit)
    expect(r2.ok).toBe(false)
    if (!r2.ok) expect(formatConfigErrors(r2.errors)).toContain('沒有拆分節點')

    // 舊的設定（匯合節點是完成報告、沒有整體驗收）照樣合法
    const old = loadDefaults()
    const f3 = (old.flows as Loose).flows[1]
    f3.nodes = f3.nodes.filter((n: Loose) => n.id !== 'acceptance')
    f3.nodes.find((n: Loose) => n.id === 'pm-report').workItems = 'join'
    f3.edges = f3.edges.filter((e: Loose) => !String(e.id).startsWith('e-acceptance'))
    f3.edges.find((e: Loose) => e.id === 'e-review-merge').to = 'pm-report'
    expect(validateCompanyConfig(old).ok).toBe(true)
  })

  it('拆分節點沒有交給部門的邊、兩個拆分節點都會被擋下', () => {
    const raw = loadDefaults()
    const f = (raw.flows as Loose).flows[1]
    f.nodes.find((n: Loose) => n.id === 'dev').workItems = 'split'
    f.edges = f.edges.filter((e: Loose) => e.id !== 'e-dev-verify')
    f.edges.push({ id: 'e-dev-end', from: 'dev', to: 'done', kind: 'handoff' })
    // verify 還要從起點走得到
    f.edges.push({ id: 'e-dev-verify2', from: 'dev', to: 'verify', kind: 'notify' })
    const msgs = messages(raw)
    expect(msgs.some((m) => m.includes('最多只能有一個 workItems=split'))).toBe(true)
    expect(msgs.some((m) => m.includes('拆分節點「dev」要有一條交下一關'))).toBe(true)
  })
})

describe('規劃書檢查（#64）', () => {
  const opt = (id: string, recommended: boolean) => ({ id, title: id, summary: '', recommended })
  const wi = [{ id: 'wi-1', title: 'a', doneWhen: '' }]
  it('2～3 個方案、剛好一個建議、有工作項目才過', () => {
    expect(
      checkPlanForGate({ options: [opt('a', true), opt('b', false)], workItems: wi }),
    ).toBeNull()
    expect(checkPlanForGate({ options: [opt('a', true)], workItems: wi })).toContain('2～3 個方案')
    expect(
      checkPlanForGate({ options: [opt('a', true), opt('b', true)], workItems: wi }),
    ).toContain('剛好標出一個建議')
    expect(
      checkPlanForGate({ options: [opt('a', true), opt('b', false)], workItems: [] }),
    ).toContain('工作項目')
  })
})

describe('formatPath', () => {
  it('把路徑排成好讀的寫法', () => {
    expect(formatPath(['flows', 0, 'edges', 3, 'to'])).toBe('flows[0].edges[3].to')
    expect(formatPath([])).toBe('（根）')
  })
})
