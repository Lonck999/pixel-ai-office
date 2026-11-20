import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import type { FlowCase } from '@pixel-ai-office/shared'
import { TelegramBot } from '../telegram/bot.ts'
import { TelegramApi, redactSecret } from '../telegram/botApi.ts'
import { MockBotApi } from '../telegram/mockBotApi.ts'
import type { MockSentMessage } from '../telegram/mockBotApi.ts'
import { TEMPLATE_DIR, createHarness, script, settle } from './flowHarness.ts'
import type { Harness, RuleInput } from './flowHarness.ts'

/**
 * Telegram 機器人（#68）：用本機假 Bot API（MockBotApi）＋程序內的流程引擎（假 agent）。
 * 不連 api.telegram.org、沒有真的 token。
 */

const TOKEN = '123456789:TEST-fake-token-abcdefghijklmnopqrstuvwxyz'
const USER = 4242
const STRANGER = 999
const WEB = 'http://127.0.0.1:5999'

const ASK: RuleInput = {
  department: 'requirements',
  nth: 1,
  decision: 'question',
  question: '這個功能給誰用？',
}

let h: Harness
let mock: MockBotApi
let bot: TelegramBot
let logs: Array<{ level: string; message: string; data?: object }>
let sleeps: number[]

function makeBot(extra: { poll?: boolean; pollTimeoutSec?: number } = {}): TelegramBot {
  return new TelegramBot({
    settings: {
      enabled: true,
      token: TOKEN,
      allowedUserIds: [USER],
      chatId: USER,
      apiBase: mock.baseUrl,
      webBaseUrl: WEB,
      pollTimeoutSec: extra.pollTimeoutSec ?? 0,
    },
    dataDir: h.tmp,
    engine: h.engine,
    directory: h.companies,
    bus: h.bus,
    poll: extra.poll ?? false,
    pollBackoffMs: 5,
    sleep: async (ms) => {
      sleeps.push(ms)
      await new Promise((r) => setTimeout(r, 1))
    },
    log: (level, message, data) => logs.push(data ? { level, message, data } : { level, message }),
  })
}

beforeEach(async () => {
  logs = []
  sleeps = []
  h = await createHarness()
  await h.companies.add('acme')
  mock = new MockBotApi(TOKEN)
  await mock.start()
  bot = makeBot()
  await bot.start()
})

afterEach(async () => {
  await bot.stop()
  await mock.stop()
  await h.close()
})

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

/** 處理使用者剛剛的操作 */
async function deliver(): Promise<void> {
  await bot.pollOnce(0)
  await flush()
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

async function openCase(
  rules: RuleInput[] = [],
  companyId = 'acme',
  title = '記帳小工具',
): Promise<FlowCase> {
  const c = await h.engine.createCase(companyId, {
    title,
    idea: '做一個記帳的小工具',
    fake: script([ASK, ...rules]),
  })
  return settle(h, c.id)
}

async function questionMessage(caseTitle = '記帳小工具'): Promise<MockSentMessage> {
  await waitFor(() => !!sentWith(`案件：${caseTitle}`) && !!sentWith('第 1 題'), '問題訊息')
  return [...mock.sent.values()].find(
    (m) => m.text.includes(`案件：${caseTitle}`) && m.text.includes('第 1 題'),
  )!
}

async function toPlanGate(): Promise<{ c: FlowCase; msg: MockSentMessage }> {
  let c = await openCase()
  const qm = await questionMessage()
  mock.userText(USER, '給家裡的人用', qm.message_id)
  await deliver()
  c = await settle(h, c.id)
  expect(c.status).toBe('waiting_plan_approval')
  await waitFor(() => !!sentWith('規劃書等你確認'), '規劃書訊息')
  return { c, msg: sentWith('規劃書等你確認')! }
}

describe('送出（平台事件 → Telegram）', () => {
  it('question.opened：寫明公司、案件、部門、第幾題、編號與網頁連結；純文字（不設 parse_mode）', async () => {
    await openCase()
    const m = await questionMessage()
    expect(m.chat_id).toBe(USER)
    expect(m.text).toContain('公司：公司 acme')
    expect(m.text).toContain('案件：記帳小工具')
    expect(m.text).toMatch(/^部門：需求$/m)
    expect(m.text).toContain('第 1 題：')
    expect(m.text).toContain('這個功能給誰用？')
    expect(m.text).toContain('【#1】')
    expect(m.text).toContain(`網頁：${WEB}/cases`)
    const call = mock.callsOf('sendMessage').find((x) => String(x.params.text).includes('第 1 題'))!
    expect(call.params.parse_mode).toBeUndefined()
    expect(m.reply_markup).toBeNull()
  })

  it('回覆問題訊息 → 回答接回那一題（流程引擎 answerQuestion），原訊息改成結果', async () => {
    let c = await openCase()
    const m = await questionMessage()
    mock.userText(USER, '給家裡的人用', m.message_id)
    await deliver()
    c = await settle(h, c.id)
    const q = c.questions[0]!
    expect(q).toMatchObject({ status: 'answered', answer: '給家裡的人用' })
    expect(sentWith('收到，#1 已送出回答')).toBeTruthy()
    // 原本的問題訊息改成結果
    await waitFor(() => mock.sent.get(m.message_id)!.edits.length > 0, '改問題訊息')
    expect(mock.sent.get(m.message_id)!.text).toContain('—— 已回答：給家裡的人用')
    // 之後規劃確認照常送出
    await waitFor(() => !!sentWith('規劃書等你確認'), '規劃書')
  })

  it('gate.opened（規劃書）：列出方案與建議，每個方案一個按鈕＋「退回」；按方案 → approvePlan', async () => {
    const { c, msg } = await toPlanGate()
    const gate = c.gates.find((g) => g.status === 'open')!
    expect(msg.text).toContain('方案：')
    expect(msg.text).toContain('（建議）')
    expect(msg.text).toMatch(/建議：/)
    const btns = buttons(msg)
    expect(btns).toHaveLength(gate.options.length + 1)
    expect(btns.at(-1)!.text).toBe('退回')
    // 選第 1 個方案（不一定是建議的）
    mock.press(USER, msg.message_id, btns[0]!.callback_data)
    await deliver()
    const after = await settle(h, c.id)
    const g = after.gates.find((x) => x.id === gate.id)!
    expect(g).toMatchObject({ status: 'approved', chosenOptionId: gate.options[0]!.id })
    expect(mock.callsOf('answerCallbackQuery').at(-1)!.params.text).toContain('已確認')
    await waitFor(() => mock.sent.get(msg.message_id)!.edits.length > 0, '改訊息')
    const edited = mock.sent.get(msg.message_id)!
    expect(edited.text).toContain(`已確認，選「${gate.options[0]!.title}」`)
    expect(edited.reply_markup).toBeNull()
    // 再按一次：已經回過了（不會重複確認）
    mock.press(USER, msg.message_id, btns[1]!.callback_data)
    await deliver()
    expect(mock.callsOf('answerCallbackQuery').at(-1)!.params.text).toBe('已經回過了')
    expect(h.engine.getCase(c.id).gates.find((x) => x.id === gate.id)!.chosenOptionId).toBe(
      gate.options[0]!.id,
    )
  })

  it('規劃書「退回」：要求回覆 → 回覆的文字就是原因（returnPlan）', async () => {
    const { c, msg } = await toPlanGate()
    const back = buttons(msg).find((b) => b.text === '退回')!
    mock.press(USER, msg.message_id, back.callback_data)
    await deliver()
    const prompt = mock.lastSent()!
    expect(prompt.text).toContain('請寫規劃書哪裡要改')
    expect(prompt.reply_markup).toMatchObject({ force_reply: true })
    mock.userText(USER, '方案太貴，要便宜一點', prompt.message_id)
    await deliver()
    const after = h.engine.getCase(c.id)
    expect(after.gates[0]).toMatchObject({ status: 'returned', comment: '方案太貴，要便宜一點' })
    expect(sentWith('已退回規劃書')).toBeTruthy()
  })

  it('#88 架構文件等核准：寫出架構摘要，「核准」→ approvePlan；回覆的訊息改成結果', async () => {
    await h.companies.add('neo', { template: TEMPLATE_DIR })
    let c = await h.engine.createCase('neo', {
      title: '新編制',
      idea: '做一個記帳網頁',
      fake: script([], { options: 0 }),
    })
    c = await settle(h, c.id)
    expect(c.status).toBe('waiting_architecture_approval')
    await waitFor(() => !!sentWith('架構文件等你核准'), '架構訊息')
    const msg = sentWith('架構文件等你核准')!
    expect(msg.text).toContain('系統架構：')
    expect(msg.text).toContain('不用再問你')
    expect(buttons(msg).map((b) => b.text)).toEqual(['核准', '要求修改'])
    mock.press(USER, msg.message_id, buttons(msg)[0]!.callback_data)
    await deliver()
    expect(mock.callsOf('answerCallbackQuery').at(-1)!.params.text).toBe('已核准架構文件')
    const after = h.engine.getCase(c.id)
    expect(after.gates[0]).toMatchObject({ kind: 'architecture', status: 'approved' })
    await waitFor(() => mock.sent.get(msg.message_id)!.edits.length > 0, '改訊息')
    expect(mock.sent.get(msg.message_id)!.text).toContain('已核准')
  })

  it('#88 架構文件「要求修改」：要求回覆 → 回覆的文字就是意見（退回架構師）', async () => {
    await h.companies.add('neo', { template: TEMPLATE_DIR })
    let c = await h.engine.createCase('neo', {
      title: '新編制',
      idea: '做一個記帳網頁',
      fake: script([], { options: 0 }),
    })
    c = await settle(h, c.id)
    await waitFor(() => !!sentWith('架構文件等你核准'), '架構訊息')
    const msg = sentWith('架構文件等你核准')!
    mock.press(USER, msg.message_id, buttons(msg)[1]!.callback_data)
    await deliver()
    const prompt = mock.lastSent()!
    expect(prompt.text).toContain('請寫架構文件哪裡要改')
    mock.userText(USER, '資料庫改用 SQLite', prompt.message_id)
    await deliver()
    const after = h.engine.getCase(c.id)
    expect(after.gates[0]).toMatchObject({ status: 'returned', comment: '資料庫改用 SQLite' })
    expect(sentWith('已退回架構文件')).toBeTruthy()
  })

  it('#88 進度落後（schedule.late）：白天馬上送一則通知', async () => {
    h.bus.publish({
      type: 'schedule.late',
      companyId: 'acme',
      caseId: 'case-x',
      workItemId: 'wi-1',
      title: '資料表',
      dueAt: '2026-11-26T03:00:00.000Z',
      text: '專案經理追進度：工作項目「資料表」已經晚了 30 分鐘',
      at: '2026-11-26T03:30:00.000Z',
    })
    await waitFor(() => !!sentWith('進度落後通知'), '落後訊息')
    const m = sentWith('進度落後通知')!
    expect(m.text).toContain('工作項目「資料表」已經晚了 30 分鐘')
    expect(m.text).toContain(`${WEB}/cases?company=acme&case=case-x`)
  })

  it('需求變更：影響評估＋同意／不同意；按不同意 → declineChange', async () => {
    const { c } = await toPlanGate()
    await h.engine.submitChangeRequest(c.id, { change: '改成手機 App' })
    await settle(h, c.id)
    await waitFor(() => !!sentWith('需求變更等你決定'), '變更訊息')
    const m = sentWith('需求變更等你決定')!
    expect(m.text).toContain('影響評估：')
    expect(buttons(m).map((b) => b.text)).toEqual(['同意', '不同意'])
    mock.press(USER, m.message_id, buttons(m)[1]!.callback_data)
    await deliver()
    const after = await settle(h, c.id)
    expect(after.changeRequests[0]!.status).toBe('declined')
    await waitFor(() => mock.sent.get(m.message_id)!.edits.length > 0, '改訊息')
    expect(mock.sent.get(m.message_id)!.text).toContain('不同意需求變更')
  })

  it('結案確認：「結案」→ approveClose；「還不結案」→ 原因走 returnClose（不回覆、直接打字也接得到）', async () => {
    const { c, msg } = await toPlanGate()
    mock.press(USER, msg.message_id, buttons(msg)[0]!.callback_data)
    await deliver()
    await settle(h, c.id)
    await waitFor(() => !!sentWith('完成報告等你點頭結案'), '結案訊息')
    let m = sentWith('完成報告等你點頭結案')!
    expect(buttons(m).map((b) => b.text)).toEqual(['結案', '還不結案'])
    // 先「還不結案」，原因直接打字（沒有回覆提示訊息）
    mock.press(USER, m.message_id, buttons(m)[1]!.callback_data)
    await deliver()
    mock.userText(USER, '登出按鈕沒反應')
    await deliver()
    expect(h.engine.getCase(c.id).gates.find((g) => g.kind === 'close')).toMatchObject({
      status: 'returned',
      comment: '登出按鈕沒反應',
    })
    await settle(h, c.id)
    // 修好後再一次結案確認 → 按「結案」
    await waitFor(
      () =>
        [...mock.sent.values()].filter((x) => x.text.includes('完成報告等你點頭結案')).length === 2,
      '第二次結案訊息',
    )
    m = [...mock.sent.values()].filter((x) => x.text.includes('完成報告等你點頭結案')).at(-1)!
    mock.press(USER, m.message_id, buttons(m)[0]!.callback_data)
    await deliver()
    expect(h.engine.getCase(c.id).status).toBe('closed')
    await waitFor(() => mock.sent.get(m.message_id)!.text.includes('已結案'), '改成已結案')
  })

  it('退件太多次的問題：選項變成按鈕，按「重做」→ answerQuestion({ choice })', async () => {
    const rejects: RuleInput[] = [1, 2, 3].map((n) => ({
      department: 'verification',
      workItem: 1,
      nth: n,
      decision: 'reject' as const,
      rejectReason: `第 ${n} 次不過`,
    }))
    let c = await openCase(rejects)
    const qm = await questionMessage()
    mock.userText(USER, '自己用', qm.message_id)
    await deliver()
    c = await settle(h, c.id)
    await h.engine.approvePlan(c.id, {})
    c = await settle(h, c.id)
    const q = c.questions.find((x) => x.status === 'open')!
    expect(q.kind).toBe('escalation-reject')
    await waitFor(() => !!sentWith('退件太多次'), '退件問題訊息')
    const m = sentWith('退件太多次')!
    expect(m.text).toContain('選項：')
    expect(m.text).toContain('第 2 題：')
    const btns = buttons(m)
    expect(btns).toHaveLength(q.choices.length)
    const restart = btns[q.choices.findIndex((x) => x.id === 'restart')]!
    mock.press(USER, m.message_id, restart.callback_data)
    await deliver()
    const after = h.engine.getCase(c.id).questions.find((x) => x.id === q.id)!
    expect(after).toMatchObject({ status: 'answered', choice: 'restart' })
  })

  it('reminder.due（每日提醒）：再送一次，帶按鈕；額度暫停／恢復也會通知', async () => {
    const { c } = await toPlanGate()
    h.clock.hours(24)
    await h.engine.tick()
    await waitFor(() => !!sentWith('每日提醒（第 1 次）'), '提醒')
    const r = sentWith('每日提醒（第 1 次）')!
    expect(r.text).toContain('規劃書等你確認【#2】')
    expect(buttons(r).length).toBeGreaterThan(1)
    // 從提醒按也可以；按完兩則（原訊息＋提醒）都改成結果
    mock.press(USER, r.message_id, buttons(r)[0]!.callback_data)
    await deliver()
    await settle(h, c.id)
    await waitFor(() => mock.sent.get(r.message_id)!.edits.length > 0, '提醒改訊息')
    expect(sentWith('規劃書等你確認【#2】')!.reply_markup).toBeNull()

    h.bus.publish({
      type: 'quota.paused',
      pause: {
        reason: '額度不足',
        windows: ['fiveHour'],
        at: new Date().toISOString(),
        snapshot: {
          source: 'fake',
          fiveHour: { remainingPercent: 15, resetsAt: null },
          weekly: { remainingPercent: 80, resetsAt: null },
          updatedAt: new Date().toISOString(),
        },
        interruptedRunIds: ['r1', 'r2'],
      },
    })
    h.bus.publish({ type: 'quota.resumed', at: new Date().toISOString() })
    await waitFor(() => !!sentWith('額度暫停已解除'), '額度訊息')
    const p = sentWith('額度不足，所有 agent 已暫停')!
    expect(p.text).toContain('5 小時額度剩 15%')
    expect(p.text).toContain('被中斷的工作：2 件')
    expect(p.text).toContain(`網頁：${WEB}/`)
  })
})

describe('收到（Telegram → 平台）', () => {
  it('只有一題在等：直接打字（沒回覆）就是那題的回答', async () => {
    const c = await openCase()
    await questionMessage()
    mock.userText(USER, '會計部門用')
    await deliver()
    expect(h.engine.getCase(c.id).questions[0]).toMatchObject({
      status: 'answered',
      answer: '會計部門用',
    })
  })

  it('好幾題在等：問是哪一題（列出編號＋按鈕），點了才送出；「#編號 內容」也可以', async () => {
    const a = await openCase([], 'acme', '案件甲')
    await h.companies.add('beta')
    const b = await openCase([], 'beta', '案件乙')
    await questionMessage('案件甲')
    await questionMessage('案件乙')
    mock.userText(USER, '給業務用')
    await deliver()
    const prompt = mock.lastSent()!
    expect(prompt.text).toContain('現在有 2 題在等你')
    expect(prompt.text).toContain('#1 公司 acme／需求／第 1 題：這個功能給誰用？')
    expect(prompt.text).toContain('#2 公司 beta')
    expect(h.engine.getCase(a.id).questions[0]!.status).toBe('open')
    const pick = buttons(prompt).find((x) => x.text.startsWith('#2'))!
    mock.press(USER, prompt.message_id, pick.callback_data)
    await deliver()
    expect(h.engine.getCase(b.id).questions[0]).toMatchObject({
      status: 'answered',
      answer: '給業務用',
    })
    expect(h.engine.getCase(a.id).questions[0]!.status).toBe('open')
    // 指定編號
    mock.userText(USER, '#1 給老闆用')
    await deliver()
    expect(h.engine.getCase(a.id).questions[0]).toMatchObject({
      status: 'answered',
      answer: '給老闆用',
    })
    // 已經回答過再回覆原訊息 → 已經回過了
    const qa = await questionMessage('案件甲')
    mock.userText(USER, '改成給員工用', qa.message_id)
    await deliver()
    expect(mock.lastSent()!.text).toContain('已經回過了')
    expect(h.engine.getCase(a.id).questions[0]!.answer).toBe('給老闆用')
  })

  it('/list 列出待你處理（含編號）、/help 說明；沒有東西時直接打字不會亂送', async () => {
    mock.userText(USER, '隨便說說')
    await deliver()
    expect(mock.lastSent()!.text).toContain('目前沒有等你回答的問題')
    await toPlanGate()
    mock.userText(USER, '/list')
    await deliver()
    const list = mock.lastSent()!
    expect(list.text).toContain('待你處理：')
    expect(list.text).toContain('#2 規劃書確認｜公司 acme｜案件：記帳小工具')
    mock.userText(USER, '/help@pao_mock_bot')
    await deliver()
    expect(mock.lastSent()!.text).toContain('/list')
  })

  it('不是使用者本人：訊息與按鈕一律忽略、不回覆；紀錄只有 id 沒有內容', async () => {
    const { c, msg } = await toPlanGate()
    const before = mock.callsOf('sendMessage').length
    mock.userText(STRANGER, '秘密內容：我要改規劃')
    mock.press(STRANGER, msg.message_id, buttons(msg)[0]!.callback_data)
    // 本人的帳號但在別的聊天室（例如群組）也不收
    mock.userText(USER, '群組裡的訊息', undefined, -100123)
    await deliver()
    expect(mock.callsOf('sendMessage').length).toBe(before)
    expect(mock.callsOf('answerCallbackQuery')).toHaveLength(0)
    expect(h.engine.getCase(c.id).gates[0]!.status).toBe('open')
    const warns = logs.filter((l) => l.message.includes('非授權'))
    expect(warns).toHaveLength(3)
    expect(warns[0]!.data).toMatchObject({ userId: STRANGER, updateType: 'message' })
    expect(JSON.stringify(logs)).not.toContain('秘密內容')
    expect(bot.status().ignored).toBe(3)
  })

  it('重新啟動：offset 與訊息對應存在資料目錄，重開後回覆舊訊息照樣接得回、不重複處理', async () => {
    let c = await openCase()
    const m = await questionMessage()
    mock.userText(USER, '/help')
    await deliver()
    const state1 = JSON.parse(await readFile(bot.store.path, 'utf8'))
    expect(state1.offset).toBeGreaterThan(0)
    expect(state1.messages[String(m.message_id)]).toMatchObject({ ref: 1 })
    // 平台整個重開（流程引擎、agent 執行層、機器人）
    await bot.stop()
    await h.restart()
    bot = makeBot()
    await bot.start()
    // 已經送過的問題不重送
    expect([...mock.sent.values()].filter((x) => x.text.includes('第 1 題'))).toHaveLength(1)
    mock.userText(USER, '給家裡的人用', m.message_id)
    await deliver()
    const firstPoll = mock.callsOf('getUpdates').at(-1)!
    expect(firstPoll.params.offset).toBe(state1.offset)
    c = await settle(h, c.id)
    expect(c.questions[0]).toMatchObject({ status: 'answered', answer: '給家裡的人用' })
    // 同一批 update 不會再處理一次
    const helps = [...mock.sent.values()].filter((x) => x.text.startsWith('像素辦公室')).length
    await deliver()
    expect([...mock.sent.values()].filter((x) => x.text.startsWith('像素辦公室')).length).toBe(
      helps,
    )
  })

  it('機器人關著時開出來的問題：啟動時補送', async () => {
    await bot.stop()
    const c = await openCase()
    expect(c.questions[0]!.status).toBe('open')
    const before = mock.sent.size
    bot = makeBot()
    await bot.start()
    expect(mock.sent.size).toBe(before + 1)
    expect(mock.lastSent()!.text).toContain('第 1 題')
  })
})

describe('網路錯誤、429、token 不外洩', () => {
  it('429：照 retry_after 等，再送一次就成功', async () => {
    mock.failNext('sendMessage', 429, {
      ok: false,
      error_code: 429,
      description: 'Too Many Requests: retry after 3',
      parameters: { retry_after: 3 },
    })
    await openCase()
    await questionMessage()
    expect(sleeps).toContain(3000)
    expect(mock.callsOf('sendMessage').length).toBe(2)
  })

  it('5xx 與連不到：指數退避重試，不會讓伺服器掛掉；輪詢失敗後自己恢復', async () => {
    mock.failNext('sendMessage', 502, { ok: false, error_code: 502, description: 'Bad Gateway' })
    mock.failNext('sendMessage', 502, { ok: false, error_code: 502, description: 'Bad Gateway' })
    await openCase()
    await questionMessage()
    expect(sleeps.slice(0, 2)).toEqual([1000, 2000])
    // 長輪詢：getUpdates 連續兩次失敗後繼續收
    await bot.stop()
    sleeps = []
    mock.failNext('getUpdates', 500, { ok: false, error_code: 500, description: 'Internal' })
    mock.failNext('getUpdates', 409, {
      ok: false,
      error_code: 409,
      description: 'Conflict: terminated by other getUpdates request',
    })
    bot = makeBot({ poll: true, pollTimeoutSec: 1 })
    await bot.start()
    mock.userText(USER, '/help')
    await waitFor(() => mock.lastSent()!.text.startsWith('像素辦公室'), '輪詢恢復後回 /help')
    expect(sleeps.slice(0, 2)).toEqual([5, 10])
    expect(bot.status().polling).toBe(true)
  })

  it('token 是網址的一部分：錯誤訊息、紀錄都遮掉', async () => {
    const api = new TelegramApi({ baseUrl: mock.baseUrl, token: TOKEN, sleep: async () => {} })
    mock.failNext('sendMessage', 400, {
      ok: false,
      error_code: 400,
      description: `Bad Request: chat not found for /bot${TOKEN}/sendMessage`,
    })
    const err = await api.call('sendMessage', { chat_id: 1, text: 'x' }).catch((e: Error) => e)
    expect(String(err)).not.toContain(TOKEN)
    expect(String(err)).toContain('***')
    // 連不到（埠關著）
    const dead = new TelegramApi({
      baseUrl: 'http://127.0.0.1:9',
      token: TOKEN,
      sleep: async () => {},
      backoffMs: 1,
    })
    const err2 = await dead.call('getMe', {}, { maxAttempts: 2 }).catch((e: Error) => e)
    expect(String(err2)).toContain('連不到 Telegram')
    expect(String(err2)).not.toContain(TOKEN)
    // 機器人的紀錄：送不出去時也不帶 token
    mock.failNext('sendMessage', 400, {
      ok: false,
      error_code: 400,
      description: `Bad Request: token ${TOKEN} rejected`,
    })
    await openCase()
    await waitFor(() => logs.some((l) => l.message.includes('送不出去')), '送不出去的紀錄')
    expect(JSON.stringify(logs)).not.toContain(TOKEN)
    expect(JSON.stringify(bot.status())).not.toContain(TOKEN)
    expect(redactSecret(`a ${encodeURIComponent(TOKEN)} b`, TOKEN)).toBe('a *** b')
  })
})
