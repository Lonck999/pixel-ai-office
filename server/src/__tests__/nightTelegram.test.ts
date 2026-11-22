import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentRun } from '@pixel-ai-office/shared'
import { NightModeController } from '../nightMode/controller.ts'
import { CriticalAlertMonitor } from '../nightMode/criticalAlerts.ts'
import { TelegramBot } from '../telegram/bot.ts'
import { MockBotApi } from '../telegram/mockBotApi.ts'
import { TEMPLATE_DIR, createHarness, script, settle, until } from './flowHarness.ts'
import type { Harness } from './flowHarness.ts'

/**
 * 夜間自動模式＋Telegram（docs/12）：晚上開出來的問題不送 Telegram（網頁照常看得到），
 * 09:00 送一份晨報，接著補送還開著的問題（帶按鈕，可以直接回答）。
 * 本機假 Bot API、假 agent，不連 api.telegram.org、不呼叫 Claude。
 */

const TOKEN = '123456789:***'
const USER = 4242
const WEB = 'http://127.0.0.1:5999'

let h: Harness
let mock: MockBotApi
let bot: TelegramBot
let night: NightModeController
let logs: Array<{ level: string; message: string; data?: object }>

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await h.engine.idle()
    await bot.idle()
    await night.idle()
  }
}

beforeEach(async () => {
  logs = []
  h = await createHarness()
  await h.companies.add('acme')
  // 台灣時間 11/26 23:30
  h.clock.t = Date.parse('2026-11-26T15:30:00.000Z')
  mock = new MockBotApi(TOKEN)
  await mock.start()
  let ctl: NightModeController | null = null
  bot = new TelegramBot({
    settings: {
      enabled: true,
      token: TOKEN,
      allowedUserIds: [USER],
      chatId: USER,
      apiBase: mock.baseUrl,
      webBaseUrl: WEB,
      pollTimeoutSec: 0,
      pollStallSec: 120,
    },
    dataDir: h.tmp,
    engine: h.engine,
    directory: h.companies,
    bus: h.bus,
    poll: false,
    now: h.clock.now,
    log: (level, message, data) => logs.push(data ? { level, message, data } : { level, message }),
    deferOutgoing: () => ctl?.deferNotifications() ?? false,
  })
  night = new NightModeController({
    settings: {
      enabled: true,
      start: '23:00',
      end: '09:00',
      timeZone: 'Asia/Taipei',
      tickMs: 60_000,
      devClock: false,
    },
    pauseAtPercent: 20,
    manager: h.manager,
    bus: h.bus,
    dataDir: h.tmp,
    flow: h.engine,
    sender: () => bot,
    companyName: (id) => h.companies.configs.get(id)?.company.name ?? null,
    webBaseUrl: WEB,
    now: h.clock.now,
  })
  ctl = night
  await night.init({ startTimer: false })
  await bot.start()
})

afterEach(async () => {
  await night.close()
  await bot.stop()
  await mock.stop()
  await h.close()
})

describe('夜間通知與晨報（Telegram）', () => {
  it('晚上的問題不送 Telegram；09:00 送一份晨報，再補送問題（有按鈕可以回答）', async () => {
    expect(night.status().mode).toBe('night')
    const c = await h.engine.createCase('acme', {
      title: '記帳小工具',
      idea: '做一個記帳的小工具',
      fake: script([
        { department: 'requirements', nth: 1, decision: 'question', question: '這個功能給誰用？' },
      ]),
    })
    await settle(h, c.id)
    await flush()
    // 網頁（inbox）馬上看得到
    expect((await h.engine.inbox()).questions.map((q) => q.text)).toContain('這個功能給誰用？')
    // Telegram 沒送
    const texts = () => [...mock.sent.values()].map((m) => m.text)
    expect(texts().some((x) => x.includes('這個功能給誰用？'))).toBe(false)
    expect(night.status().queuedCount).toBeGreaterThanOrEqual(1)

    // 09:00（台灣）
    h.clock.t = Date.parse('2026-11-27T01:00:00.000Z')
    await night.tick()
    await flush()
    const all = texts()
    const reportIdx = all.findIndex((x) => x.includes('晨報'))
    const questionIdx = all.findIndex((x) => x.includes('這個功能給誰用？') && !x.includes('晨報'))
    expect(reportIdx).toBeGreaterThanOrEqual(0)
    expect(questionIdx).toBeGreaterThan(reportIdx)
    // #104 補送有紀錄（幾項、什麼時候），不記內容
    const flushed = logs.filter((l) => l.message === 'Telegram：晨報後補送夜間排著的通知')
    expect(flushed).toHaveLength(1)
    expect(flushed[0]).toMatchObject({
      level: 'info',
      data: { reportSent: true, count: 1, at: '2026-11-27T01:00:00.000Z' },
    })
    expect(JSON.stringify(logs)).not.toContain('這個功能給誰用')
    const report = all[reportIdx] ?? ''
    expect(report).toContain('公司 acme')
    expect(report).toContain('等你處理（1）')
    expect(report).toContain(`${WEB}/cases?company=acme&case=`)
    // 補送的問題有記編號，回覆那則訊息就是回答（跟平常的 Telegram 問題一樣）
    const qid = (await h.engine.inbox()).questions[0]?.id ?? ''
    expect(bot.store.itemById('question', qid)?.messageIds.length).toBeGreaterThan(0)
    expect(night.reports()[0]?.telegram.status).toBe('sent')
    expect(night.reports()[0]?.companies[0]?.cases[0]?.title).toBe('記帳小工具')

    // 之後的問題照常馬上送
    const before = mock.sent.size
    const c2 = await h.engine.createCase('acme', {
      title: '第二件',
      idea: '另一個想法',
      fake: script([
        { department: 'requirements', nth: 1, decision: 'question', question: '白天的問題？' },
      ]),
    })
    await settle(h, c2.id)
    await flush()
    expect(mock.sent.size).toBeGreaterThan(before)
    expect(texts().some((x) => x.includes('白天的問題？'))).toBe(true)
    // 晨報只有一份
    expect(texts().filter((x) => x.includes('☀️ 晨報'))).toHaveLength(1)
  })

  it('#88 夜間的進度落後通知不送 Telegram（排著），09:00 晨報列出；白天的馬上送', async () => {
    await h.companies.add('neo', { template: TEMPLATE_DIR })
    // 資料庫工程師一直做不完
    h.launcher.hold = (spec) =>
      (spec.job.fake as { result?: { workItemTitle?: string } } | undefined)?.result
        ?.workItemTitle === '資料表'
    let c = await h.engine.createCase('neo', {
      title: '新編制',
      idea: '做一個記帳網頁',
      fake: script([], {
        options: 0,
        workItems: [
          { title: '資料表', doneWhen: 'ok', role: 'db', estimateHours: 1, dueAfterHours: 1 },
          { title: 'API', doneWhen: 'ok', role: 'backend', dependsOn: [1], dueAfterHours: 12 },
        ] as never,
      }),
    })
    c = await settle(h, c.id)
    await h.engine.approvePlan(c.id, {})
    await until(h, () => h.engine.getCase(c.id).flowId === 'dispatch-to-done', '進圖 2')
    // 23:30 + 2 小時 = 01:30，還在夜間
    h.clock.hours(2)
    await h.engine.tick()
    await flush()
    const texts = () => [...mock.sent.values()].map((m) => m.text)
    expect(h.events.filter((e) => e.type === 'schedule.late')).toHaveLength(1)
    expect(texts().some((x) => x.includes('進度落後通知'))).toBe(false)
    expect(night.status().queuedCount).toBeGreaterThanOrEqual(1)
    // 09:00 晨報列出落後的工作項目
    h.clock.t = Date.parse('2026-11-27T01:00:00.000Z')
    await night.tick()
    await flush()
    const report = texts().find((x) => x.includes('☀️ 晨報')) ?? ''
    expect(report).toContain('進度落後（專案經理通知）：工作項目「資料表」')
    // 白天：API 過了預計時間 → 馬上送
    h.clock.hours(4)
    await h.engine.tick()
    await flush()
    expect(texts().filter((x) => x.includes('進度落後通知'))).toHaveLength(1)
    expect(texts().find((x) => x.includes('進度落後通知'))).toContain('API')
    h.launcher.hold = () => false
  })

  it('重大失敗：夜間不排著，馬上送 Telegram（同一家公司同一種 60 分鐘一次），晨報的錯誤也列出', async () => {
    const monitor = new CriticalAlertMonitor({
      bus: h.bus,
      isNight: () => night.isNightNow(),
      sender: () => bot,
      companyName: (id) => h.companies.configs.get(id)?.company.name ?? null,
      timeZone: 'Asia/Taipei',
      webBaseUrl: WEB,
      now: h.clock.now,
    })
    const run = { id: 'r-x', companyId: 'acme' } as AgentRun
    const down = { cause: 'launch' as const, exitCode: null, detail: '無法啟動 runner：容器沒在跑' }
    monitor.runFailed(run, down)
    monitor.runFailed({ ...run, id: 'r-y' }, down)
    await monitor.idle()
    await flush()
    const texts = () => [...mock.sent.values()].map((m) => m.text)
    expect(texts().filter((x) => x.includes('🚨 重大失敗'))).toHaveLength(1)
    expect(texts().find((x) => x.includes('🚨'))).toContain('時間：11/26 23:30（台灣時間）')
    // 晨報
    h.clock.t = Date.parse('2026-11-27T01:00:00.000Z')
    await night.tick()
    await flush()
    const report = texts().find((x) => x.includes('☀️ 晨報')) ?? ''
    expect(report).toContain('錯誤（重大失敗 2、失敗的工作 0）：')
    expect(report).toContain('60 分鐘內已通知過，這次沒送')
  })
})
