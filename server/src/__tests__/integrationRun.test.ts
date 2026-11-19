import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { describeEnumFields, verificationDetailsSchema } from '@pixel-ai-office/shared'
import { REPO_ROOT } from '../config.ts'
import { loadCompanyConfigDir } from '../configLoader.ts'
import { describeDeliverableContract, describeDetailEnums } from '../departments/instructions.ts'
import { allowedRequests, findFlow } from '../flow/flowGraph.ts'
import { requestRules } from '../flow/prompt.ts'

/**
 * 整合試跑（#70，第一次用真的 Claude 跑完整案件）發現的問題：給 agent 的說明不夠具體，
 * agent 照自己的猜測填，被平台檢查擋下、整件重做（6 件交付因此作廢），或發出不合流程圖的請求（7 次）。
 */

const templateDir = join(REPO_ROOT, 'config', 'defaults')

describe('交付說明列出只能填固定值的欄位', () => {
  it('驗證報告：criteria[].source 只能是四種（實測 agent 寫了 "workitem"）', () => {
    const lines = describeDetailEnums('verification-report')
    expect(lines.join('\n')).toContain(
      '- criteria[].source："requirements"｜"work-order"｜"design"｜"skill"',
    )
    expect(lines.join('\n')).toContain('- criteria[].result："pass"｜"fail"')
    expect(lines.join('\n')).toContain('- uiChecks[].viewport："desktop"｜"mobile"')
  })

  it('沒有固定值欄位的格式、不認得的格式：不加任何字', () => {
    expect(describeDetailEnums('plan')).toEqual([])
    expect(describeDetailEnums('handover-doc')).toEqual([])
    expect(describeDetailEnums('some-new-format')).toEqual([])
  })

  it('完整交付說明：mismatches 寫明四個欄位名稱、impact 寫明結構、審查的 severity 列出可用的值', () => {
    const handover = describeDeliverableContract(undefined, 'handover-doc')
    expect(handover).toContain(
      '[{ "document": 哪份文件, "says": 文件寫什麼, "reality": 實際是什麼, "evidence": 證據 }]（欄位名稱只能是這四個）',
    )
    expect(handover).toContain('"affectedWorkItemIds"')
    // 第二次試跑：規劃的方案 id 寫成不合格式（id 只能小寫英文、數字、連字號），被擋下重做
    expect(handover).toContain('options[].id、workItems[].id：只能用小寫英文、數字與連字號')
    const review = describeDeliverableContract(undefined, 'review-notes')
    expect(review).toContain('- comments[].severity："must-fix"｜"suggest"')
  })

  it('shared 的 describeEnumFields：路徑用 [] 表示陣列裡的每一項', () => {
    expect(describeEnumFields(verificationDetailsSchema)).toEqual(
      expect.arrayContaining([
        { path: 'criteria[].source', values: ['requirements', 'work-order', 'design', 'skill'] },
      ]),
    )
  })
})

describe('提示列出這一步能發的請求', () => {
  it('跟流程圖一致：規劃能找技術資料蒐集（query）與設計（discuss）；技能部門任何一步都能找', async () => {
    const cfg = await loadCompanyConfigDir(templateDir)
    const flow = findFlow(cfg.flows, 'requirement-to-plan')
    const plan = allowedRequests(cfg.departments, flow, 'plan')
    expect(plan).toEqual(
      expect.arrayContaining([
        { kind: 'query', departmentId: 'research', agentId: 'tech-research' },
        { kind: 'discuss', departmentId: 'design', agentId: null },
        { kind: 'skill', departmentId: 'skills', agentId: null },
      ]),
    )
    // 實測：專案經理開案時發了 notify 給需求部門，流程圖上沒有這條邊
    const intake = allowedRequests(cfg.departments, flow, 'pm-intake')
    expect(intake.some((r) => r.kind === 'notify' && r.departmentId === 'requirements')).toBe(false)
    // 不在流程圖上的步驟（文件副本、判斷文件對不上）只能發技能需求單
    expect(allowedRequests(cfg.departments, undefined, null)).toEqual([
      { kind: 'skill', departmentId: 'skills', agentId: null },
    ])
  })

  it('規則文字：寫出 kind、to（部門 id）、agent；不需要就填 []；沒有傳就是舊的一句話', () => {
    const name = (id: string) => ({ research: '資料蒐集', skills: '技能' })[id] ?? id
    const text = requestRules(
      [
        { kind: 'query', departmentId: 'research', agentId: 'tech-research' },
        { kind: 'skill', departmentId: 'skills', agentId: null },
      ],
      name,
    ).join('\n')
    expect(text).toContain(
      'kind="query"（查詢單），to="research"（資料蒐集），agent="tech-research"',
    )
    expect(text).toContain('kind="skill"（技能需求單），to="skills"（技能）')
    expect(text).toContain('不需要就填 []')
    expect(requestRules([], name)[0]).toContain('不能發任何 requests')
    expect(requestRules(undefined, name)[0]).toContain('只能找流程圖上有連到你的部門')
  })
})
