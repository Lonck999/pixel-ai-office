import { describe, expect, it } from 'vitest'
import {
  FORMAT_DETAIL_EXAMPLES,
  SCHEDULE_WORK_ITEMS_EXAMPLE,
  checkArchitectureForGate,
  checkScheduleRoles,
  composeFakeDeliverable,
  deliverableSchema,
  findDependencyCycle,
} from '../index.ts'

// 測試裡直接改 JSON 物件，用寬鬆型別比較好寫
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

/** 一份合格的排程交付（#88，排程規劃師） */
function schedule(mutate: (d: Loose) => void = () => {}): Loose {
  const d: Loose = {
    decision: 'pass',
    formatId: 'schedule',
    done: '排好了',
    missing: '沒有',
    notes: '無',
    workItems: structuredClone(SCHEDULE_WORK_ITEMS_EXAMPLE),
    details: structuredClone(FORMAT_DETAIL_EXAMPLES.schedule),
  }
  mutate(d)
  return d
}

function problems(d: Loose): string[] {
  const r = deliverableSchema.safeParse(d)
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')} ${i.message}`)
}

describe('排程的檢查（#88）', () => {
  it('範例本身合格', () => {
    expect(problems(schedule())).toEqual([])
  })

  it('依賴有循環：擋下並寫出循環的路徑', () => {
    const d = schedule((x) => {
      x.workItems[0].dependsOn = ['wi-2']
    })
    const p = problems(d)
    expect(p.some((m) => m.includes('依賴有循環') && m.includes('wi-1 → wi-2 → wi-1'))).toBe(true)
    expect(findDependencyCycle(d.workItems)).toEqual(['wi-1', 'wi-2', 'wi-1'])
    // 三個一圈也抓得到
    expect(
      findDependencyCycle([
        { id: 'a', dependsOn: ['c'] },
        { id: 'b', dependsOn: ['a'] },
        { id: 'c', dependsOn: ['b'] },
      ]),
    ).toEqual(['a', 'c', 'b', 'a'])
    expect(findDependencyCycle(SCHEDULE_WORK_ITEMS_EXAMPLE)).toBeNull()
  })

  it('依賴自己、依賴不存在的工作項目：擋下', () => {
    expect(
      problems(
        schedule((x) => {
          x.workItems[0].dependsOn = ['wi-1']
        }),
      ).some((m) => m.includes('不能依賴自己')),
    ).toBe(true)
    expect(
      problems(
        schedule((x) => {
          x.workItems[1].dependsOn = ['wi-9']
        }),
      ).some((m) => m.includes('依賴的「wi-9」不在工作項目清單')),
    ).toBe(true)
  })

  it('每個工作項目都要有角色、優先程度、工時、預計完成時間', () => {
    const p = problems(
      schedule((x) => {
        delete x.workItems[2].role
        delete x.workItems[2].priority
        delete x.workItems[2].estimateHours
        delete x.workItems[2].dueAfterHours
      }),
    )
    expect(p).toEqual(
      expect.arrayContaining([
        expect.stringContaining('workItems.2.role'),
        expect.stringContaining('workItems.2.priority'),
        expect.stringContaining('workItems.2.estimateHours'),
        expect.stringContaining('workItems.2.dueAfterHours'),
      ]),
    )
  })

  it('優先程度只能是 must／important／nice；功能要依優先程度排', () => {
    expect(
      problems(
        schedule((x) => {
          x.workItems[0].priority = 'urgent'
        }),
      ).some((m) => m.startsWith('workItems.0.priority')),
    ).toBe(true)
    expect(
      problems(
        schedule((x) => {
          x.details.features.reverse()
        }),
      ).some((m) => m.includes('依優先程度排')),
    ).toBe(true)
  })

  it('時間軸：每項剛好一次、依賴的排前面；預計完成不能早於依賴', () => {
    expect(
      problems(
        schedule((x) => {
          x.details.order = ['wi-2', 'wi-1', 'wi-3']
        }),
      ).some((m) => m.includes('排在它依賴的「wi-1」前面')),
    ).toBe(true)
    expect(
      problems(
        schedule((x) => {
          x.details.order = ['wi-1', 'wi-2']
        }),
      ).some((m) => m.includes('時間軸少了工作項目「wi-3」')),
    ).toBe(true)
    expect(
      problems(
        schedule((x) => {
          x.workItems[1].dueAfterHours = 4
          x.workItems[1].estimateHours = 1
          x.workItems[0].dueAfterHours = 6
          x.workItems[0].estimateHours = 1
        }),
      ).some((m) => m.includes('預計完成時間早於它依賴的「wi-1」')),
    ).toBe(true)
  })

  it('每個工作項目都要屬於某個功能；文件要寫在 docs/plans/', () => {
    expect(
      problems(
        schedule((x) => {
          x.details.features[1].workItemIds = ['wi-2']
        }),
      ).some((m) => m.includes('「wi-3」不屬於任何功能')),
    ).toBe(true)
    expect(
      problems(
        schedule((x) => {
          x.details.docPath = 'docs/排程.md'
        }),
      ).some((m) => m.includes('docs/plans/')),
    ).toBe(true)
  })

  it('角色要有人負責（平台照公司設定檢查）', () => {
    const roles = new Set(['db', 'backend', 'frontend'])
    expect(checkScheduleRoles(SCHEDULE_WORK_ITEMS_EXAMPLE, roles)).toEqual([])
    const bad = checkScheduleRoles(
      [
        { id: 'wi-1', role: 'devops' },
        { id: 'wi-2', role: undefined },
      ],
      roles,
    )
    expect(bad).toEqual([
      expect.stringContaining('role「devops」沒有 agent 負責（可用：db、backend、frontend）'),
      expect.stringContaining('工作項目「wi-2」沒有寫 role'),
    ])
  })

  it('假排程規劃師照劇本的工作項目產生合格的排程（依賴的排前面、功能依優先程度排）', () => {
    const d = composeFakeDeliverable({
      decision: 'pass',
      departmentName: '規劃',
      formatId: 'schedule',
      formatName: '排程',
      sections: ['做了什麼', '還缺什麼', '要注意什麼'],
      workItems: [
        {
          id: 'wi-1',
          title: '畫面',
          doneWhen: '可以點',
          role: 'frontend',
          dependsOn: ['wi-2'],
          priority: 'nice',
          estimateHours: 1,
          dueAfterHours: 3,
        },
        {
          id: 'wi-2',
          title: 'API',
          doneWhen: '測試過',
          role: 'backend',
          priority: 'must',
          estimateHours: 2,
          dueAfterHours: 2,
        },
      ],
    })
    expect(problems(d)).toEqual([])
    expect((d.details as Loose).order).toEqual(['wi-2', 'wi-1'])
    expect((d.details as Loose).features.map((f: Loose) => f.priority)).toEqual(['must', 'nice'])
  })
})

describe('架構文件（#88，架構師）', () => {
  const arch = (mutate: (d: Loose) => void = () => {}): Loose => {
    const d: Loose = {
      decision: 'pass',
      formatId: 'architecture-doc',
      done: '寫好了',
      missing: '沒有',
      notes: '無',
      details: structuredClone(FORMAT_DETAIL_EXAMPLES['architecture-doc']),
    }
    mutate(d)
    return d
  }

  it('範例合格；文件要寫在 docs/architecture/；要有模組', () => {
    expect(problems(arch())).toEqual([])
    expect(
      problems(
        arch((d) => {
          d.details.docPath = 'docs/plans/架構.md'
        }),
      ).some((m) => m.includes('docs/architecture/')),
    ).toBe(true)
    expect(
      problems(
        arch((d) => {
          d.details.modules = []
        }),
      ).some((m) => m.startsWith('details.modules')),
    ).toBe(true)
  })

  it('核准關卡的檢查：方案可以不給；給了就要 2～3 個、剛好一個建議', () => {
    const parsed = (d: Loose) => deliverableSchema.parse(d)
    expect(checkArchitectureForGate(parsed(arch()))).toBeNull()
    const two = arch((d) => {
      d.options = [
        { id: 'option-a', title: 'SQLite', summary: '簡單', recommended: true },
        { id: 'option-b', title: 'PostgreSQL', summary: '可擴充', recommended: false },
      ]
      d.details.recommendedOptionId = 'option-a'
    })
    expect(checkArchitectureForGate(parsed(two))).toBeNull()
    const one = arch((d) => {
      d.options = [{ id: 'option-a', title: 'SQLite', summary: '簡單', recommended: true }]
      d.details.recommendedOptionId = 'option-a'
    })
    expect(checkArchitectureForGate(parsed(one))).toContain('2～3 個')
    const noRec = arch((d) => {
      d.options = [
        { id: 'option-a', title: 'A', summary: 'a', recommended: false },
        { id: 'option-b', title: 'B', summary: 'b', recommended: false },
      ]
    })
    expect(checkArchitectureForGate(parsed(noRec))).toContain('剛好標出一個建議')
    // 建議的方案 id 要跟 options 對得上（runner 的格式檢查）
    expect(
      problems(
        arch((d) => {
          d.options = two.options
          d.details.recommendedOptionId = 'option-b'
        }),
      ).some((m) => m.includes('recommendedOptionId')),
    ).toBe(true)
  })
})
