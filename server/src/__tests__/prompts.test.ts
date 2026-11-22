import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  ENV_SECTION_TITLE,
  FORMAT_DETAIL_EXAMPLES,
  FORMAT_DETAIL_SCHEMAS,
  agentFormatId,
  agentToolProfileId,
  isKnownFormat,
} from '@pixel-ai-office/shared'
import type { CompanyConfig } from '@pixel-ai-office/shared'
import { loadCompanyConfigDir } from '../configLoader.ts'
import { checkPromptFiles, promptRefs } from '../departments/instructions.ts'
import { TEMPLATE_DIR } from './flowHarness.ts'

/**
 * 看板 #99：預設範本的工作說明（config/defaults/prompts）跟平台實際檢查的東西要一致。
 * - 每個 agent 的工作說明（部門共同＋自己的）都有同一套段落
 * - 交付格式 details 的必填欄位，工作說明都提到了（欄位名稱不能寫錯、不能漏）
 * - 工具權限限制的寫檔範圍、不能用的 git 指令，工作說明也寫了
 * - 沒有看板編號、沒有已經不成立的說法
 */

const SECTIONS = [
  '為什麼有這個角色',
  '收到什麼',
  '步驟',
  '交出前自我檢查',
  '交出什麼',
  '不做什麼',
  '遇到狀況怎麼辦',
]

/** 平台另外檢查、但在格式裡不是必填的欄位（舊資料沒有，所以格式上有預設值） */
const ENFORCED_EXTRA: Record<string, string[]> = {
  'architecture-doc': ['commands', 'layout', 'interfaces', 'criteriaModules'],
  schedule: [
    'behaviourChange',
    'workItems',
    'covers',
    'scaffold',
    'estimateMinutes',
    'dueAfterMinutes',
    'totalEstimateMinutes',
    'dependsOn',
  ],
  'change-note': ['commandsChanged', 'howToRun'],
  'optimization-report': ['metrics', 'failingTests'],
  'acceptance-report': ['fixRole', 'howVerified', 'evidence', 'failingTests'],
  'baseline-report': [
    'kind',
    'command',
    'result',
    'durationSeconds',
    'summary',
    'failingTests',
    'notVerifiable',
    'stack',
    'not-runnable',
    'not-present',
  ],
  'verification-report': ['failingTests'],
  'review-notes': ['comments', 'severity'],
  'requirements-doc': ['pending', 'measurableTargets', 'chosenForUser'],
}

/** 已經不成立、不該再出現的說法 */
const STALE = [
  '資安',
  '第一版',
  '已確認的規則',
  '（已確認）',
  '照舊',
  'PyPI',
  '同時會有一份給文件部門',
  '審查是最後一關',
  '驗證部門過了就算功能完成',
  '你過了就算功能完成',
  'estimateHours',
  'dueAfterHours',
]

function requiredKeys(formatId: string): string[] {
  if (!isKnownFormat(formatId)) return []
  const json = z.toJSONSchema(FORMAT_DETAIL_SCHEMAS[formatId], {
    unrepresentable: 'any',
    io: 'input',
  }) as { required?: string[] }
  return [...(json.required ?? []), ...(ENFORCED_EXTRA[formatId] ?? [])]
}

interface AgentText {
  id: string
  departmentId: string
  formatIds: string[]
  profileId: string
  text: string
}

async function load(): Promise<{ cfg: CompanyConfig; preamble: string; agents: AgentText[] }> {
  const cfg = await loadCompanyConfigDir(TEMPLATE_DIR)
  const read = (rel: string) => readFile(join(TEMPLATE_DIR, rel), 'utf8')
  const agents: AgentText[] = []
  for (const dept of cfg.departments.departments) {
    const deptText = await read(dept.prompt)
    for (const agent of dept.agents) {
      const own = agent.prompt ? await read(agent.prompt) : ''
      const formatIds = [agentFormatId(dept, agent)]
      // 驗證部門的人在整體驗收時交 acceptance-report
      if (dept.permissions.verifiesSkills) formatIds.push('acceptance-report')
      // 基準由「會驗證、不用畫面」的人跑（測試工程師）：他的工作說明要寫 baseline-report 的欄位
      if (
        dept.permissions.verifiesSkills &&
        !agent.requiresUi &&
        (agent.verifiesRoles ?? []).length > 0
      ) {
        formatIds.push('baseline-report')
      }
      agents.push({
        id: agent.id,
        departmentId: dept.id,
        formatIds,
        profileId: agentToolProfileId(dept, agent),
        text: `${deptText}\n\n${own}`,
      })
    }
  }
  return { cfg, preamble: await read(cfg.departments.promptPreamble), agents }
}

describe('預設範本的工作說明（#99）', () => {
  it('departments.json 引用的每個工作說明檔都在、不是空的；一共 17 個 agent', async () => {
    const { cfg, agents } = await load()
    expect(await checkPromptFiles(TEMPLATE_DIR, cfg.departments)).toEqual([])
    expect(agents).toHaveLength(17)
    expect(new Set(promptRefs(cfg.departments).map((r) => r.path)).size).toBe(23)
  })

  it('每個 agent 的工作說明（部門共同＋自己的）都有同一套段落', async () => {
    const { agents } = await load()
    for (const a of agents) {
      const missing = SECTIONS.filter((s) => !a.text.includes(`## ${s}`))
      expect(missing, `${a.id} 少了段落`).toEqual([])
    }
  })

  it('交付格式 details 的必填欄位（與平台另外檢查的欄位），工作說明都用正確的名稱提到', async () => {
    const { agents } = await load()
    for (const a of agents) {
      for (const formatId of a.formatIds) {
        expect(a.text, `${a.id} 沒有提到交付格式 ${formatId}`).toContain(`\`${formatId}\``)
        const missing = requiredKeys(formatId).filter((k) => !a.text.includes(k))
        expect(missing, `${a.id} 的工作說明沒有提到 ${formatId} 的欄位`).toEqual([])
      }
    }
  })

  it('整體驗收報告的 details 欄位，工作說明列的就是格式真的有的；畫面驗證員知道沒有 uiChecks（#102 實跑：兩輪整體驗收畫面驗證員都多放 uiChecks 被退回重交）', async () => {
    const { agents } = await load()
    const example = FORMAT_DETAIL_EXAMPLES['acceptance-report'] as Record<string, unknown>
    const keys = Object.keys(example).sort()
    // 格式是嚴格的：多放 uiChecks 真的會被退
    expect(FORMAT_DETAIL_SCHEMAS['acceptance-report'].safeParse(example).success).toBe(true)
    expect(
      FORMAT_DETAIL_SCHEMAS['acceptance-report'].safeParse({ ...example, uiChecks: [] }).success,
    ).toBe(false)
    const deliverers = agents.filter((a) => a.formatIds.includes('acceptance-report'))
    expect(deliverers.map((a) => a.id)).toEqual(
      expect.arrayContaining(['test-engineer', 'ui-verifier']),
    )
    for (const a of deliverers) {
      const m = /`acceptance-report` 的 `details` 只有 ((?:`[A-Za-z]+`、?)+)/.exec(a.text)
      expect(m, `${a.id} 沒寫整體驗收報告有哪些欄位`).not.toBeNull()
      const listed = [...m![1]!.matchAll(/`([A-Za-z]+)`/g)].map((x) => x[1]!).sort()
      expect(listed, a.id).toEqual(keys)
      expect(a.text, a.id).toMatch(/沒有 `uiChecks`/)
    }
    // 一部分要使用者自己確認的驗收條件：整項寫 not-verifiable（#102：第二輪把真機震動寫成通過）
    const verification = deliverers.find((a) => a.id === 'test-engineer')!.text
    expect(verification).toMatch(/一部分要使用者自己確認[\s\S]{0,120}`not-verifiable`/)
  })

  it('工作說明提到的 commands.<欄位> 都是 details.commands 真的有的欄位（第二次角色實跑：architect 被叫去寫不存在的 commands.notes）', async () => {
    const { agents, preamble } = await load()
    const example = FORMAT_DETAIL_EXAMPLES['architecture-doc'] as unknown as {
      commands: Record<string, unknown>
    }
    const keys = Object.keys(example.commands)
    expect(keys).toEqual(expect.arrayContaining(['install', 'test', 'build', 'start', 'port']))
    for (const [id, text] of [['共同規則', preamble], ...agents.map((a) => [a.id, a.text])] as [
      string,
      string,
    ][]) {
      const used = [...text.matchAll(/`(?:details\.)?commands\.([A-Za-z]+)`/g)].map((m) => m[1]!)
      expect(
        used.filter((k) => !keys.includes(k)),
        `${id} 提到 details.commands 沒有的欄位`,
      ).toEqual([])
    }
  })

  it('專案的指令哪幾欄可以是 null，工作說明寫的跟格式真的收的一樣：test 一定要是指令，install／build／start 沒有這一步就 null（#105 實跑：「沒有就 null」讀起來像四欄都可以，架構師 install 寫 null 被退回）', async () => {
    const { agents } = await load()
    const example = FORMAT_DETAIL_EXAMPLES['architecture-doc'] as unknown as {
      commands: Record<string, unknown>
    }
    const accepts = (commands: Record<string, unknown>) =>
      FORMAT_DETAIL_SCHEMAS['architecture-doc'].safeParse({ ...example, commands }).success
    // 格式真的收的
    const nullable = ['install', 'build', 'start'].filter((k) =>
      accepts({ ...example.commands, [k]: null }),
    )
    expect(nullable).toEqual(['install', 'build', 'start'])
    expect(accepts({ ...example.commands, test: null })).toBe(false)
    // 架構師的工作說明：一句話講清楚，不再有「沒有就 null」這種四欄一起講的寫法
    const architect = agents.find((a) => a.id === 'architect')!.text
    expect(architect).not.toContain('（沒有就 null）')
    const m = /`test` 一定要是指令；((?:`[a-z]+`、?)+) 專案真的沒有這一步就寫 `null`/.exec(
      architect,
    )
    expect(m, '架構師的工作說明沒寫哪幾欄可以是 null').not.toBeNull()
    expect([...m![1]!.matchAll(/`([a-z]+)`/g)].map((x) => x[1]!)).toEqual(nullable)
    // 工作說明裡的小例子，格式真的收
    const sample = /例如[^`]*`(\{ "install": null[^`]*\})`/.exec(architect)
    expect(sample, '架構師的工作說明沒有 install: null 的例子').not.toBeNull()
    expect(accepts(JSON.parse(sample![1]!) as Record<string, unknown>)).toBe(true)
    // 做專案骨架的工程師也知道 install 可以是 null、test 不行
    for (const id of ['backend-engineer', 'frontend-engineer', 'db-engineer']) {
      const text = agents.find((a) => a.id === id)!.text
      expect(text, id).toMatch(/`test` 一定要是指令，專案真的不用安裝 `install` 就寫 `null`/)
    }
  })

  it('沒有看板編號、沒有已經不成立的說法（共同規則也一樣）', async () => {
    const { cfg, preamble, agents } = await load()
    const all = [{ id: '_preamble', text: preamble }, ...agents]
    for (const a of all) {
      expect(a.text.match(/#\d+/g) ?? [], `${a.id} 有看板編號`).toEqual([])
      const stale = STALE.filter((w) => a.text.includes(w))
      expect(stale, `${a.id} 有過時的說法`).toEqual([])
    }
    // 部門與 agent 的說明（會寫進工作內容）也沒有
    for (const d of cfg.departments.departments) {
      const texts = [d.description, ...d.agents.map((x) => x.role)].join('\n')
      expect(texts.match(/#\d+/g) ?? [], `${d.id} 的說明有看板編號`).toEqual([])
      expect(
        STALE.filter((w) => texts.includes(w)),
        `${d.id} 的說明有過時的說法`,
      ).toEqual([])
    }
  })

  it('工具權限限制的寫檔範圍，工作說明寫了同樣的資料夾；不能上網、不能跑指令的人沒有被要求這樣做', async () => {
    const { cfg, agents } = await load()
    for (const a of agents) {
      const p = cfg.departments.toolProfiles.find((x) => x.id === a.profileId)!
      // 只能寫特定資料夾的：每個資料夾都要在工作說明裡出現
      const dirs = p.writePaths
        .filter((g) => g !== '**' && !g.startsWith('**/'))
        .map((g) => g.replace(/\*\*$/, ''))
      const missing = dirs.filter((d) => !a.text.includes(d))
      expect(missing, `${a.id}（${p.id}）的工作說明沒有寫能寫的資料夾`).toEqual([])
      if (p.writePaths.length === 0) {
        expect(a.text, `${a.id} 不能寫檔，工作說明要講`).toMatch(/不能寫檔|只能讀|不能寫/)
      }
      if (p.bash.policy === 'none') {
        expect(a.text, `${a.id} 不能跑指令，工作說明不該叫他執行指令`).not.toMatch(
          /npm (test|ci|install|run)|用 Bash 執行/,
        )
      }
      if (!p.tools.includes('WebSearch')) {
        expect(a.text, `${a.id} 不能上網，工作說明不該叫他上網查`).not.toMatch(
          /上網搜尋（WebSearch）|到外面找現成的（WebSearch/,
        )
      }
    }
  })

  it('工程師不能用的 git 指令、審查能用的 git 指令，跟工具權限一致', async () => {
    const { cfg, agents } = await load()
    const profile = (id: string) => cfg.departments.toolProfiles.find((x) => x.id === id)!
    for (const a of agents.filter((x) => x.departmentId === 'development')) {
      const deny = profile(a.profileId).bash.deny
      for (const cmd of ['git merge', 'git rebase', 'git push']) {
        expect(deny, `${a.profileId} 要擋 ${cmd}`).toContain(cmd)
        expect(a.text, `${a.id} 的工作說明要寫不能 ${cmd}`).toContain(cmd)
      }
      // 解衝突用得到的指令沒有被擋
      expect(deny.some((d) => d === 'git add' || d === 'git commit')).toBe(false)
      expect(a.text).toContain('解決合併衝突')
    }
    const review = agents.find((x) => x.departmentId === 'review')!
    const rp = profile(review.profileId)
    expect(rp.bash.allow).toContain('git merge')
    expect(rp.bash.deny).toContain('git merge --abort')
    expect(review.text).toContain('git merge --no-ff')
    expect(review.text).toContain('不處理合併衝突')
    // 審查的工作說明沒有叫他跑不在允許清單裡的 git 指令
    const used = [...review.text.matchAll(/`(git [a-z-]+)[^`]*`/g)].map((m) => m[1]!)
    const notAllowed = [...new Set(used)].filter((c) => !rp.bash.allow.includes(c))
    expect(notAllowed).toEqual([])
  })

  it('接手現有專案、基準、優化案件：每個相關角色的工作說明都寫了自己要做的事（#101）', async () => {
    const { agents } = await load()
    const text = (id: string) => agents.find((a) => a.id === id)!.text
    const must: Record<string, string[]> = {
      architect: [
        '接手現有專案',
        '現況',
        '這次要改哪裡、不改哪裡',
        '照專案現在的樣子抄',
        '優化計畫',
      ],
      scheduler: ['現有的模組或檔案', '不能改同一個檔案', 'behaviourChange', '優化案件'],
      'requirements-1': ['measurableTargets', '最多問使用者一題', '優化案件'],
      'test-engineer': ['baseline-report', 'failingTests', 'not-runnable', 'notVerifiable', '基準'],
      'ui-verifier': ['基準', 'failingTests'],
      'review-1': ['無關的改動要退回', '基準就已經失敗'],
      optimizer: ['基準', 'failingTests', '優化前後對照表'],
      'backend-engineer': ['照現有的風格', '不升級、不更換套件', '只改工作項目要你改的地方'],
      'frontend-engineer': ['照現有的風格'],
      'db-engineer': ['照現有的風格'],
      'pm-1': ['優化前後對照表', '基準'],
      'documentation-1': ['優化前後對照表', '基準'],
    }
    for (const [id, words] of Object.entries(must)) {
      const missing = words.filter((w) => !text(id).includes(w))
      expect(missing, `${id} 的工作說明少了`).toEqual([])
    }
    // 基準報告的範例本身通過檢查（工作說明照範例寫）
    const ex = FORMAT_DETAIL_EXAMPLES['baseline-report']
    expect(FORMAT_DETAIL_SCHEMAS['baseline-report'].safeParse(ex).success).toBe(true)
  })

  it('共同規則：語言、連接埠、機密與交付 JSON 的規則都在', async () => {
    const { preamble } = await load()
    for (const must of [
      '## 語言',
      '類型：內容',
      'PAO_PORT_BASE',
      'PAO_PORT_COUNT',
      '做完要自己停掉',
      '「這家公司的環境」',
      '不能自己安裝系統套件',
      '絕對不能出現',
      '.env',
      '剛好一個',
      'decision',
      '只有專案經理與需求部門可以直接找使用者',
    ]) {
      expect(preamble, `共同規則少了「${must}」`).toContain(must)
    }
  })
  it('#103 環境不寫死：沒有一份工作說明還在說「沒有 Python」「Node.js 24」這種固定的事；規劃與動手的角色都指到平台寫的「這家公司的環境」', async () => {
    const { cfg, preamble } = await load()
    const all = new Map<string, string>([['prompts/_preamble.md', preamble]])
    for (const ref of promptRefs(cfg.departments)) {
      all.set(ref.path, await readFile(join(TEMPLATE_DIR, ref.path), 'utf8'))
    }
    for (const [path, text] of all) {
      expect(text, `${path} 還寫著「沒有 Python」`).not.toMatch(/沒有\s*Python/)
      expect(text, `${path} 還寫死 Node.js 的版本`).not.toMatch(/Node\.js\s*24/)
      expect(text, `${path} 還寫著「不需要 Python」`).not.toMatch(/不需要 Python|需要 Python 或/)
    }
    // 需求、架構、排程、工程師（開發部門共同規則）、驗證、技術蒐集、資料庫、測試：都要提到去看那一段
    for (const path of [
      'prompts/_preamble.md',
      'prompts/requirements.md',
      'prompts/architect.md',
      'prompts/scheduler.md',
      'prompts/development.md',
      'prompts/verification.md',
      'prompts/test-engineer.md',
      'prompts/tech-research.md',
      'prompts/db-engineer.md',
      'prompts/planning.md',
      'prompts/skills.md',
    ]) {
      expect(all.get(path), `${path} 沒有提到「這家公司的環境」`).toContain('「這家公司的環境」')
    }
    // 那一段的標題跟平台實際寫進工作內容的一樣
    expect(ENV_SECTION_TITLE).toBe('## 這家公司的環境')
    expect(preamble).toContain('不要假設有那一段沒列的東西')
  })
})
