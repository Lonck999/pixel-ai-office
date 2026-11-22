import { describe, expect, it } from 'vitest'
import {
  FORMAT_DETAIL_EXAMPLES,
  SCHEDULE_WORK_ITEMS_EXAMPLE,
  checkArchitectureForGate,
  applyCommandsPatch,
  checkScheduleCoverage,
  checkScheduleRoles,
  checkScheduleScaffold,
  composeFakeDeliverable,
  parseDetails,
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

  it('每個工作項目都要有角色、優先程度、估計時間、預計完成時間（分鐘）', () => {
    const p = problems(
      schedule((x) => {
        delete x.workItems[2].role
        delete x.workItems[2].priority
        delete x.workItems[2].estimateMinutes
        delete x.workItems[2].dueAfterMinutes
      }),
    )
    expect(p).toEqual(
      expect.arrayContaining([
        expect.stringContaining('workItems.2.role'),
        expect.stringContaining('workItems.2.priority'),
        expect.stringContaining('workItems.2.estimateMinutes'),
        expect.stringContaining('workItems.2.dueAfterMinutes'),
      ]),
    )
  })

  it('估計時間用分鐘：至少 5 分鐘、預計完成不能早於估計；全部加起來要寫', () => {
    expect(
      problems(
        schedule((x) => {
          x.workItems[0].estimateMinutes = 2
        }),
      ).some((m) => m.includes('至少 5 分鐘')),
    ).toBe(true)
    expect(
      problems(
        schedule((x) => {
          x.workItems[0].estimateMinutes = 30
          x.workItems[0].dueAfterMinutes = 10
        }),
      ).some((m) => m.includes('預計完成時間不能早於估計時間')),
    ).toBe(true)
    expect(
      problems(
        schedule((x) => {
          delete x.details.totalEstimateMinutes
        }),
      ).some((m) => m.includes('totalEstimateMinutes')),
    ).toBe(true)
  })

  it('舊的小時欄位照樣讀（舊案件、舊設定）：estimateHours／dueAfterHours／totalEstimateHours', () => {
    const d = schedule((x) => {
      for (const [i, w] of x.workItems.entries()) {
        delete w.estimateMinutes
        delete w.dueAfterMinutes
        w.estimateHours = 2
        w.dueAfterHours = 2 * (i + 1)
      }
      delete x.details.totalEstimateMinutes
      x.details.totalEstimateHours = 6
    })
    expect(problems(d)).toEqual([])
    // 新舊混用：都換成分鐘比（wi-2 用分鐘，比依賴的 wi-1（2 小時 = 120 分鐘）早就擋下）
    const mixed = schedule((x) => {
      delete x.workItems[0].estimateMinutes
      delete x.workItems[0].dueAfterMinutes
      x.workItems[0].estimateHours = 2
      x.workItems[0].dueAfterHours = 2
    })
    expect(problems(mixed).some((m) => m.includes('預計完成時間早於它依賴的「wi-1」'))).toBe(true)
  })

  it('專案骨架：還沒有專案時要剛好一個 scaffold，其他要用到專案的都要（直接或間接）依賴它', () => {
    const needsProject = (w: Loose) => w.role !== 'ui-ux'
    const items = structuredClone(SCHEDULE_WORK_ITEMS_EXAMPLE) as unknown as Loose[]
    expect(checkScheduleScaffold(items, { required: true, needsProject })).toEqual([])
    // wi-3 只依賴 wi-2（wi-2 依賴骨架）：間接依賴也算
    expect(items[2].dependsOn).toEqual(['wi-2'])
    // 沒有骨架
    const none = items.map((w) => ({ ...w, scaffold: false }))
    expect(checkScheduleScaffold(none, { required: true, needsProject })[0]).toContain('還沒有專案')
    // 已經有專案：不用排
    expect(checkScheduleScaffold(none, { required: false, needsProject })).toEqual([])
    // 兩個骨架
    const two = items.map((w, i) => ({ ...w, scaffold: i < 2 }))
    expect(checkScheduleScaffold(two, { required: false, needsProject })[0]).toContain('只能有一個')
    // 有人沒依賴骨架
    const loose = structuredClone(items)
    loose[1].dependsOn = []
    expect(checkScheduleScaffold(loose, { required: true, needsProject })[0]).toMatch(
      /沒有（直接或間接）依賴專案骨架「wi-1」：wi-2、wi-3/,
    )
    // 設計的工作項目不用依賴骨架；骨架不能交給設計
    const withDesign = [...items, { id: 'wi-4', role: 'ui-ux', dependsOn: [] }]
    expect(checkScheduleScaffold(withDesign, { required: true, needsProject })).toEqual([])
    const designScaffold = [{ id: 'wi-1', role: 'ui-ux', scaffold: true }]
    expect(checkScheduleScaffold(designScaffold, { required: true, needsProject })[0]).toContain(
      '要交給寫程式的角色',
    )
  })

  it('驗收條件：每一項都要有不會被略過的工作項目涵蓋；不認得的編號擋下', () => {
    const crit = [{ id: 'ac-1' }, { id: 'ac-2' }, { id: 'ac-3' }]
    expect(checkScheduleCoverage(SCHEDULE_WORK_ITEMS_EXAMPLE, crit)).toEqual([])
    const missing = checkScheduleCoverage(
      [
        { id: 'wi-1', covers: ['ac-1'] },
        { id: 'wi-2', covers: ['ac-9'] },
      ],
      crit,
    )
    expect(missing).toEqual([
      expect.stringContaining('「wi-2」的 covers 有平台沒有給的驗收條件編號：ac-9'),
      expect.stringContaining('驗收條件 ac-2、ac-3 沒有任何工作項目涵蓋'),
    ])
    // 會被略過的工作項目（案件沒有畫面時的設計）不算
    const skipped = checkScheduleCoverage(
      [
        { id: 'wi-1', role: 'backend', covers: ['ac-1', 'ac-2'] },
        { id: 'wi-2', role: 'ui-ux', covers: ['ac-3'] },
      ],
      crit,
      (w) => w.role === 'ui-ux',
    )
    expect(skipped).toEqual([expect.stringContaining('驗收條件 ac-3 沒有任何工作項目涵蓋')])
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
          x.details.features = [
            { id: 'f-a', name: '加分', priority: 'nice', workItemIds: ['wi-1'] },
            { id: 'f-b', name: '必要', priority: 'must', workItemIds: ['wi-2', 'wi-3'] },
          ]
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
          x.workItems[1].dueAfterMinutes = 20
          x.workItems[1].estimateMinutes = 10
          x.workItems[0].dueAfterMinutes = 30
          x.workItems[0].estimateMinutes = 10
        }),
      ).some((m) => m.includes('預計完成時間早於它依賴的「wi-1」')),
    ).toBe(true)
  })

  it('每個工作項目都要屬於某個功能；文件要寫在 docs/plans/', () => {
    expect(
      problems(
        schedule((x) => {
          x.details.features[0].workItemIds = ['wi-1', 'wi-2']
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

describe('架構文件：專案的指令、目錄配置、介面的內容', () => {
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

  it('範例合格；沒寫 commands、layout 擋下', () => {
    expect(problems(arch())).toEqual([])
    const p = problems(
      arch((x) => {
        delete x.details.commands
        delete x.details.layout
      }),
    )
    expect(p).toEqual(
      expect.arrayContaining([
        expect.stringContaining('details.commands'),
        expect.stringContaining('details.layout'),
      ]),
    )
  })

  it('專案的指令：install、build、start 沒有這一步可以寫 null；test 一定要是指令（#105 實跑：不用裝套件的專案 install 寫 null 被退回）', () => {
    const withCommands = (commands: Loose) =>
      problems(
        arch((x) => {
          x.details.commands = commands
        }),
      )
    // 實跑被退回的那一份：不用安裝的專案
    expect(
      withCommands({ install: null, test: 'node --test', build: null, start: null, port: '' }),
    ).toEqual([])
    const parsed = parseDetails('architecture-doc', {
      ...(structuredClone(FORMAT_DETAIL_EXAMPLES['architecture-doc']) as Loose),
      commands: { install: null, test: 'node --test' },
    })
    expect(parsed!.commands).toEqual({
      install: null,
      test: 'node --test',
      build: null,
      start: null,
      port: '',
    })
    // test 不能是 null、不能不寫、不能是空的
    for (const test of [null, undefined, '', '   ']) {
      const p = withCommands({ install: 'npm ci', test, build: null, start: null, port: '' })
      expect(
        p.some((m) => m.startsWith('details.commands.test')),
        String(test),
      ).toBe(true)
    }
    // install 這一欄要寫出來：省略、空字串都擋下（null 才是「沒有這一步」）
    for (const install of [undefined, '', '  ']) {
      const p = withCommands({ install, test: 'npm test', build: null, start: null, port: '' })
      expect(
        p.some((m) => m.startsWith('details.commands.install')),
        String(install),
      ).toBe(true)
    }
    // 其他的沒有放寬：多的欄位、不是字串的值照樣擋下
    expect(withCommands({ install: null, test: 'npm test', notes: '補充' })).not.toEqual([])
    expect(withCommands({ install: null, test: 'npm test', lint: null })).not.toEqual([])
    expect(withCommands({ install: 0, test: 'npm test' })).not.toEqual([])
    // port 沒有就空字串；寫 null 也當成空字串（實跑 2026-11-23：命令列工具沒有連接埠，工程師寫 null 被退回）
    expect(withCommands({ install: null, test: 'npm test', port: null })).toEqual([])
    expect(
      parseDetails('architecture-doc', {
        ...(structuredClone(FORMAT_DETAIL_EXAMPLES['architecture-doc']) as Loose),
        commands: { install: null, test: 'node --test', port: null },
      })!.commands!.port,
    ).toBe('')
    expect(withCommands({ install: null, test: 'npm test', port: 3000 })).not.toEqual([])
  })

  it('kind=cli 的 exitCodes 只寫成一段文字時當成一項（實跑 2026-11-23：架構師寫成字串被格式退回）', () => {
    const cli = (exitCodes: Loose): Loose =>
      arch((x) => {
        x.details.interfaces = [
          {
            name: 'textstat',
            kind: 'cli',
            description: '統計文字檔',
            usage: 'node src/cli.js <檔案路徑>',
            exitCodes,
          },
        ]
      })
    expect(problems(cli('0：成功；1：錯誤'))).toEqual([])
    expect(
      parseDetails('architecture-doc', cli('0：成功；1：錯誤').details)!.interfaces[0]!.exitCodes,
    ).toEqual(['0：成功；1：錯誤'])
    // 其他的沒有放寬：空字串、空陣列、數字照樣擋下
    for (const bad of ['', '   ', [], 0, [0, 1]]) {
      expect(
        problems(cli(bad)).some((m) => m.startsWith('details.interfaces.0.exitCodes')),
        JSON.stringify(bad),
      ).toBe(true)
    }
  })

  it('kind=api 要有 method、path、input、output、errors；kind=cli 要有 usage、exitCodes；其他種類不用', () => {
    const p = problems(
      arch((x) => {
        x.details.interfaces = [
          { name: '列出支出', kind: 'api', description: '列出' },
          { name: '匯出指令', kind: 'cli', description: '匯出 CSV' },
          { name: '存檔完成', kind: 'event', description: '存檔後發出' },
        ]
      }),
    )
    for (const k of ['method', 'path', 'input', 'output', 'errors']) {
      expect(p.some((m) => m.startsWith(`details.interfaces.0.${k}`))).toBe(true)
    }
    expect(p.some((m) => m.startsWith('details.interfaces.1.usage'))).toBe(true)
    expect(p.some((m) => m.startsWith('details.interfaces.1.exitCodes'))).toBe(true)
    expect(p.some((m) => m.startsWith('details.interfaces.2'))).toBe(false)
    expect(
      problems(
        arch((x) => {
          x.details.interfaces = [
            {
              name: '匯出指令',
              kind: 'cli',
              description: '匯出 CSV',
              usage: 'node cli.js export <檔名>',
              exitCodes: ['0：成功', '1：檔案寫不進去'],
            },
          ]
        }),
      ),
    ).toEqual([])
  })

  it('舊的架構文件（沒有 commands、layout、介面細節）照樣讀得出來，新欄位是預設值', () => {
    const old = structuredClone(FORMAT_DETAIL_EXAMPLES['architecture-doc']) as Loose
    for (const k of ['commands', 'layout', 'criteriaModules', 'nonFunctional', 'testStrategy'])
      delete old[k]
    old.interfaces = [{ name: 'GET /api/expenses', kind: 'api', description: '列出支出' }]
    const parsed = parseDetails('architecture-doc', old)
    expect(parsed).not.toBeNull()
    expect(parsed!.commands).toBeNull()
    expect(parsed!.layout).toEqual([])
  })

  it('程式改動說明：howToRun、commandsChanged 可以不寫；改過的指令套到目前的指令上', () => {
    const note = structuredClone(FORMAT_DETAIL_EXAMPLES['change-note']) as Loose
    delete note.howToRun
    delete note.commandsChanged
    const parsed = parseDetails('change-note', note)
    expect(parsed).toMatchObject({ howToRun: null, commandsChanged: null })
    const base = { install: 'npm ci', test: 'npm test', build: null, start: null, port: '' }
    expect(applyCommandsPatch(base, { start: 'node server.js', port: '讀 PORT' })).toEqual({
      ...base,
      start: 'node server.js',
      port: '讀 PORT',
    })
    // 沒有原本的指令時，至少要有 install、test 才成立
    expect(applyCommandsPatch(null, { start: 'npm start' })).toBeNull()
    expect(applyCommandsPatch(null, { install: 'npm ci', test: 'npm test' })).toMatchObject({
      install: 'npm ci',
      build: null,
    })
    expect(applyCommandsPatch(base, null)).toEqual(base)
    // #105 不用安裝的專案：install 寫 null 也成立；只有 test 沒有 install 這一欄、test 是 null 都不成立
    expect(applyCommandsPatch(null, { install: null, test: 'node --test' })).toEqual({
      install: null,
      test: 'node --test',
      build: null,
      start: null,
      port: '',
    })
    expect(applyCommandsPatch(null, { test: 'node --test' })).toBeNull()
    expect(applyCommandsPatch(base, { install: null })).toEqual({ ...base, install: null })
    const changed = (commandsChanged: Loose) =>
      parseDetails('change-note', {
        ...(structuredClone(FORMAT_DETAIL_EXAMPLES['change-note']) as Loose),
        commandsChanged,
      })
    expect(changed({ install: null })!.commandsChanged).toEqual({ install: null })
    // 實跑 2026-11-23 被退回的那一份：命令列工具沒有連接埠、沒有測試資料，工程師寫 null
    expect(changed({ install: null, test: 'node --test', port: null })!.commandsChanged).toEqual({
      install: null,
      test: 'node --test',
      port: null,
    })
    expect(applyCommandsPatch(null, { install: null, test: 'node --test', port: null })).toEqual({
      install: null,
      test: 'node --test',
      build: null,
      start: null,
      port: '',
    })
    expect(applyCommandsPatch(base, { port: null })).toEqual({ ...base, port: '' })
    const run = (howToRun: Loose) =>
      parseDetails('change-note', {
        ...(structuredClone(FORMAT_DETAIL_EXAMPLES['change-note']) as Loose),
        howToRun,
      })
    expect(run({ start: 'node src/cli.js', env: null, seed: null })!.howToRun).toEqual({
      start: 'node src/cli.js',
      env: '',
      seed: '',
    })
    expect(run({ start: 'node src/cli.js' })!.howToRun).toEqual({
      start: 'node src/cli.js',
      env: '',
      seed: '',
    })
    expect(run({ start: 'npm start', env: 'PORT=3000', seed: 'npm run seed' })!.howToRun).toEqual({
      start: 'npm start',
      env: 'PORT=3000',
      seed: 'npm run seed',
    })
    // 其他的沒有放寬：start 還是一定要寫、不是字串的值照樣擋下
    expect(run({ start: null, env: null, seed: null })).toBeNull()
    expect(run({ start: 'node src/cli.js', seed: 0 })).toBeNull()
    expect(changed({ test: null })).toBeNull()
    expect(changed({ install: '' })).toBeNull()
    // 假工程師做不用安裝的專案骨架：交出 install: null、test 是指令
    const fake = composeFakeDeliverable({
      departmentName: '開發',
      formatId: 'change-note',
      formatName: '程式改動說明',
      sections: ['做了什麼', '還缺什麼', '要注意什麼'],
      decision: 'pass',
      scaffold: true,
      noInstall: true,
    } as Loose)
    expect(parseDetails('change-note', fake.details)!.commandsChanged).toMatchObject({
      install: null,
      test: 'node --test',
    })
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
