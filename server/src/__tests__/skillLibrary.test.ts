import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FlowCase } from '@pixel-ai-office/shared'
import { createHarness, script, settle } from './flowHarness.ts'
import type { Harness, RuleInput } from './flowHarness.ts'

/**
 * #69 共用技能庫：技能部門交出技能 → 審查 → 驗證 →（外來）使用者點頭 → 放進技能庫（skills/published）。
 * 用 config/defaults 的部門設定，假 agent 照劇本交付（程序內，不連網、不登入 Claude）。
 */

let h: Harness

afterEach(async () => {
  await h?.close()
})

async function setup(): Promise<Harness> {
  h = await createHarness({}, undefined, { library: true })
  await h.companies.add('alpha')
  await h.companies.add('beta')
  return h
}

const EXTERNAL = {
  id: 'excel-export',
  name: '匯出 Excel',
  origin: 'external' as const,
  sourceUrl: 'https://example.com/skills/excel-export',
  license: 'MIT',
  version: '1.0.0',
  whenToUse: '要把表格匯出成 Excel 檔時',
  steps: ['安裝 exceljs', '把資料轉成工作表', '存成 .xlsx'],
}

/** 規劃部門第一次就發技能需求單給技能部門 */
function skillRules(skill: RuleInput['skill'], extra: RuleInput[] = []): RuleInput[] {
  return [
    {
      department: 'planning',
      nth: 1,
      requests: [{ kind: 'skill', to: 'skills', ask: '不會匯出 Excel，需要一個技能' }],
    },
    { department: 'skills', stepKind: 'request', skill },
    ...extra,
  ]
}

async function open(company: string, rules: RuleInput[]): Promise<FlowCase> {
  const c = await h.engine.createCase(company, {
    title: '報表工具',
    idea: '做一個可以匯出報表的工具',
    fake: script(rules),
  })
  return settle(h, c.id)
}

describe('共用技能庫：外來技能', () => {
  it('審查、驗證都過 → 開「等你點頭」關卡（待你處理清單看得到）→ 同意 → 放進技能庫、交回提出的部門', async () => {
    await setup()
    let c = await open('alpha', skillRules(EXTERNAL))
    const lib = h.library.skills
    const skill = lib.get('excel-export')!
    expect(skill.status).toBe('awaiting_approval')
    expect(skill.publishedVersion).toBeNull()
    const v = skill.versions[0]!
    expect(v.approvals.map((a) => `${a.stage}:${a.decision}`)).toEqual([
      'review:pass',
      'verification:pass',
    ])
    expect(v.createdBy).toMatchObject({
      companyId: 'alpha',
      departmentId: 'skills',
      requestedBy: 'planning',
    })
    // 走過的步驟：技能需求單 → 審查部門 → 驗證部門
    expect(
      c.steps.filter((s) => s.skillId === 'excel-export').map((s) => `${s.kind}@${s.departmentId}`),
    ).toEqual(['request@skills', 'skill-review@review', 'skill-verify@verification'])
    const gate = c.gates.find((g) => g.kind === 'skill')!
    expect(gate).toMatchObject({ status: 'open', skillId: 'excel-export', skillVersion: '1.0.0' })
    expect(gate.detail).toContain('授權：MIT')
    expect((await h.engine.inbox()).gates.map((g) => g.kind)).toContain('skill')
    expect(h.events.some((e) => e.type === 'gate.opened' && e.gate.kind === 'skill')).toBe(true)
    // 還沒點頭：容器看得到的 published/ 裡沒有它
    await lib.flush()
    expect(existsSync(join(lib.publishedDir, 'excel-export'))).toBe(false)
    expect(existsSync(join(lib.libraryDir, 'excel-export', 'versions', '1.0.0', 'SKILL.md'))).toBe(
      true,
    )
    // 規劃部門在等技能部門
    expect(c.steps.find((s) => s.departmentId === 'planning')!.status).toBe('waiting_handoff')

    await h.engine.approveSkill('excel-export', { comment: '可以用' })
    c = await settle(h, c.id)
    const after = lib.get('excel-export')!
    expect(after.status).toBe('published')
    expect(after.publishedVersion).toBe('1.0.0')
    expect(after.versions[0]!.approvals.at(-1)).toMatchObject({ stage: 'user', decision: 'pass' })
    expect(c.gates.find((g) => g.kind === 'skill')!.status).toBe('approved')
    await lib.flush()
    const md = await readFile(join(lib.publishedDir, 'excel-export', 'SKILL.md'), 'utf8')
    expect(md).toContain('name: excel-export')
    expect(md).toContain('## 步驟')
    expect(md).toContain('使用者：通過')
    expect(await readFile(join(lib.publishedDir, 'INDEX.md'), 'utf8')).toContain('excel-export')
    // 交回規劃部門（附容器路徑），規劃部門用新的對話繼續，走到規劃確認
    const reply = c.handoffs.find((x) => x.kind === 'reply' && x.from.departmentId === 'skills')!
    expect(reply.to.departmentId).toBe('planning')
    expect(reply.done).toContain('/opt/skills/excel-export/SKILL.md')
    expect(reply.details).toMatchObject({ inLibrary: true, userApproval: 'approved' })
    expect(c.status).toBe('waiting_plan_approval')
    expect(
      h.events
        .filter((e) => e.type === 'skill.updated')
        .map((e) => e.type === 'skill.updated' && e.status),
    ).toEqual(['reviewing', 'verifying', 'awaiting_approval', 'published'])
    // 之後派給任何部門的工作，提示裡都有技能庫清單
    const lastPrompt = h.launcher.launched.at(-1)!.job.prompt
    expect(lastPrompt).toContain('共用技能庫')
    expect(lastPrompt).toContain('excel-export')
  })

  it('使用者不同意 → 沒通過、不放進技能庫；規劃部門收到「沒有可用的技能」照樣繼續', async () => {
    await setup()
    let c = await open('alpha', skillRules(EXTERNAL))
    await expect(h.engine.approveSkill('nope', {})).rejects.toMatchObject({
      code: 'SKILL_NOT_FOUND',
    })
    await h.engine.rejectSkill('excel-export', { comment: '授權不清楚' })
    c = await settle(h, c.id)
    const s = h.library.skills.get('excel-export')!
    expect(s.status).toBe('rejected')
    expect(s.publishedVersion).toBeNull()
    expect(s.versions[0]!.rejectedReason).toContain('授權不清楚')
    await h.library.skills.flush()
    expect(existsSync(join(h.library.skills.publishedDir, 'excel-export'))).toBe(false)
    const reply = c.handoffs.find((x) => x.kind === 'reply' && x.from.departmentId === 'skills')!
    expect(reply.done).toContain('沒有放進技能庫')
    expect(c.status).toBe('waiting_plan_approval')
    // 關卡已經關了，再決定一次 → 409
    await expect(h.engine.approveSkill('excel-export', {})).rejects.toMatchObject({
      code: 'NO_OPEN_GATE',
    })
  })

  it('等點頭時平台重新啟動：關卡、技能狀態都還在，重啟後點頭照樣放進技能庫', async () => {
    await setup()
    const c = await open('alpha', skillRules(EXTERNAL))
    await h.restart()
    expect(h.library.skills.get('excel-export')!.status).toBe('awaiting_approval')
    expect(h.engine.getCase(c.id).gates.find((g) => g.kind === 'skill')!.status).toBe('open')
    await h.engine.approveSkill('excel-export', {})
    const after = await settle(h, c.id)
    expect(h.library.skills.get('excel-export')!.publishedVersion).toBe('1.0.0')
    expect(after.status).toBe('waiting_plan_approval')
    // 再重啟一次：已放進技能庫的還在，published/ 照紀錄重建
    await h.restart()
    await h.library.skills.flush()
    expect(h.library.skills.get('excel-export')!.status).toBe('published')
    expect(existsSync(join(h.library.skills.publishedDir, 'excel-export', 'SKILL.md'))).toBe(true)
  })
})

describe('共用技能庫：自己寫的技能、退件修改、重複使用', () => {
  it('自己寫的：審查與驗證過了直接放進技能庫（沒有使用者關卡）', async () => {
    await setup()
    const c = await open(
      'alpha',
      skillRules({ id: 'csv-import', origin: 'internal', version: '0.1.0' }),
    )
    const s = h.library.skills.get('csv-import')!
    expect(s.status).toBe('published')
    expect(c.gates.some((g) => g.kind === 'skill')).toBe(false)
    expect(s.versions[0]!.approvals.map((a) => a.stage)).toEqual(['review', 'verification'])
  })

  it('審查不過 → 退回技能部門修改 → 新版本重新審查、驗證 → 放進技能庫', async () => {
    await setup()
    const c = await open(
      'alpha',
      skillRules({ id: 'csv-import', origin: 'internal', version: '0.1.0' }, [
        {
          department: 'review',
          stepKind: 'skill-review',
          nth: 1,
          decision: 'reject',
          rejectReason: '步驟裡有 rm -rf /',
        },
      ]),
    )
    const s = h.library.skills.get('csv-import')!
    expect(s.versions.map((v) => `${v.version}:${v.status}`)).toEqual([
      '0.1.0:rejected',
      '0.1.0.1:published',
    ])
    expect(s.versions[0]!.rejectedReason).toContain('rm -rf')
    expect(s.publishedVersion).toBe('0.1.0.1')
    expect(c.steps.filter((x) => x.skillId === 'csv-import').map((x) => x.kind)).toEqual([
      'request',
      'skill-review',
      'skill-revise',
      'skill-review',
      'skill-verify',
    ])
  })

  it('驗證一直不過，退件到上限就不放進技能庫，交回提出的部門', async () => {
    await setup()
    const c = await open(
      'alpha',
      skillRules({ id: 'csv-import', origin: 'internal' }, [
        {
          department: 'verification',
          stepKind: 'skill-verify',
          decision: 'reject',
          rejectReason: '照做失敗',
        },
      ]),
    )
    const s = h.library.skills.get('csv-import')!
    expect(s.versions).toHaveLength(3)
    expect(s.versions.every((v) => v.status === 'rejected')).toBe(true)
    expect(s.publishedVersion).toBeNull()
    expect(
      c.handoffs.find((x) => x.kind === 'reply' && x.from.departmentId === 'skills')!.done,
    ).toContain('3 次沒通過')
  })

  it('另一家公司要同一個技能：技能庫已有就直接用（不再審查），技能庫所有公司共用', async () => {
    await setup()
    await open('alpha', skillRules({ id: 'csv-import', origin: 'internal', version: '1.0.0' }))
    const c = await open(
      'beta',
      skillRules({ id: 'csv-import', origin: 'internal', version: '1.0.0' }),
    )
    expect(c.steps.filter((x) => x.skillId === 'csv-import').map((x) => x.kind)).toEqual([
      'request',
    ])
    expect(c.timeline.some((t) => t.type === 'skill.reused')).toBe(true)
    expect(h.library.skills.get('csv-import')!.versions).toHaveLength(1)
  })

  it('案件取消：還在等點頭的技能版本標成沒通過', async () => {
    await setup()
    const c = await open('alpha', skillRules(EXTERNAL))
    await h.engine.cancelCase(c.id)
    expect(h.library.skills.get('excel-export')!.status).toBe('rejected')
  })

  it('技能庫不允許跳關：還沒審查驗證不能直接放進技能庫', async () => {
    await setup()
    const lib = h.library.skills
    const { version } = lib.createDraft({
      details: {
        skillId: 'jump',
        origin: 'internal',
        version: '1',
        updatedAt: '2026-11-19',
        whenToUse: '測試',
        steps: ['一步'],
        review: 'pending',
        verification: 'pending',
        userApproval: 'not-needed',
        inLibrary: false,
      },
      createdBy: {
        companyId: 'alpha',
        caseId: null,
        departmentId: 'skills',
        agentId: null,
        runId: null,
        handoffId: null,
        requestedBy: null,
      },
    })
    expect(() => lib.advance('jump', version.version, 'published')).toThrow(/不能直接變成/)
    lib.advance('jump', version.version, 'reviewing')
    lib.advance('jump', version.version, 'verifying')
    expect(() => lib.advance('jump', version.version, 'published')).toThrow(/通過審查與驗證/)
  })
})
