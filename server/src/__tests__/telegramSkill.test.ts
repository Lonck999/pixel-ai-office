import { afterEach, describe, expect, it } from 'vitest'
import { TelegramBot } from '../telegram/bot.ts'
import { MockBotApi } from '../telegram/mockBotApi.ts'
import type { MockSentMessage } from '../telegram/mockBotApi.ts'
import { createHarness, script, settle } from './flowHarness.ts'
import type { Harness, RuleInput } from './flowHarness.ts'

/**
 * #68 × #69：外來技能的「等你點頭」關卡也會發到 Telegram，
 * 按「同意／不同意」走 approveSkill／rejectSkill（不能被當成結案確認）。
 */

const TOKEN = '123456789:***'
const USER = 4242

let h: Harness
let mock: MockBotApi
let bot: TelegramBot

afterEach(async () => {
  await bot?.stop()
  await mock?.stop()
  await h?.close()
})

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

const RULES: RuleInput[] = [
  {
    department: 'planning',
    nth: 1,
    requests: [{ kind: 'skill', to: 'skills', ask: '不會匯出 Excel，需要一個技能' }],
  },
  { department: 'skills', stepKind: 'request', skill: EXTERNAL },
]

async function setup(): Promise<void> {
  h = await createHarness({}, undefined, { library: true })
  await h.companies.add('alpha')
  mock = new MockBotApi(TOKEN)
  await mock.start()
  bot = new TelegramBot({
    settings: {
      enabled: true,
      token: TOKEN,
      allowedUserIds: [USER],
      chatId: USER,
      apiBase: mock.baseUrl,
      webBaseUrl: 'http://127.0.0.1:5999',
      pollTimeoutSec: 0,
      pollStallSec: 120,
    },
    dataDir: h.tmp,
    engine: h.engine,
    directory: h.companies,
    bus: h.bus,
    poll: false,
    pollBackoffMs: 5,
    sleep: async () => {
      await new Promise((r) => setTimeout(r, 1))
    },
  })
  await bot.start()
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await h.engine.idle()
    await bot.idle()
  }
}

async function waitFor(pred: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  for (;;) {
    await flush()
    if (pred()) return
    if (Date.now() - start > timeoutMs) throw new Error(`等不到：${what}`)
    await new Promise((r) => setTimeout(r, 5))
  }
}

function sentWith(s: string): MockSentMessage | undefined {
  return [...mock.sent.values()].find((m) => m.text.includes(s))
}

function buttons(m: MockSentMessage): Array<{ text: string; callback_data: string }> {
  const kb = (
    m.reply_markup as { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> }
  )?.inline_keyboard
  return kb?.flat() ?? []
}

async function toSkillGate(): Promise<{ caseId: string; msg: MockSentMessage }> {
  const c = await h.engine.createCase('alpha', {
    title: '報表工具',
    idea: '做一個可以匯出報表的工具',
    fake: script(RULES),
  })
  await settle(h, c.id)
  await waitFor(() => !!sentWith('外來技能等你點頭'), '技能關卡訊息')
  return { caseId: c.id, msg: sentWith('外來技能等你點頭')! }
}

describe('Telegram：外來技能關卡', () => {
  it('訊息寫技能與版本、按鈕是同意／不同意；按同意 → 放進技能庫，案件沒有被結案', async () => {
    await setup()
    const { caseId, msg } = await toSkillGate()
    expect(msg.text).toContain('excel-export（1.0.0）')
    expect(buttons(msg).map((b) => b.text)).toEqual(['同意', '不同意'])
    mock.press(USER, msg.message_id, buttons(msg)[0]!.callback_data)
    await bot.pollOnce(0)
    await flush()
    const c = await settle(h, caseId)
    expect(c.gates.find((g) => g.kind === 'skill')!.status).toBe('approved')
    expect(c.gates.some((g) => g.kind === 'close' && g.status === 'approved')).toBe(false)
    expect(h.library.skills.get('excel-export')!.publishedVersion).toBe('1.0.0')
    await waitFor(
      () => mock.sent.get(msg.message_id)!.text.includes('已同意，放進技能庫'),
      '改訊息',
    )
  })

  it('按不同意 → 不放進技能庫', async () => {
    await setup()
    const { caseId, msg } = await toSkillGate()
    mock.press(USER, msg.message_id, buttons(msg)[1]!.callback_data)
    await bot.pollOnce(0)
    await flush()
    const c = await settle(h, caseId)
    expect(c.gates.find((g) => g.kind === 'skill')!.status).toBe('returned')
    expect(h.library.skills.get('excel-export')!.publishedVersion).toBeNull()
    await waitFor(
      () => mock.sent.get(msg.message_id)!.text.includes('不同意，不放進技能庫'),
      '改訊息',
    )
  })
})
