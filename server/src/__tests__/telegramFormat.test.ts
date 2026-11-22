import { describe, expect, it } from 'vitest'
import type { CaseGate, CaseQuestion } from '@pixel-ai-office/shared'
import { ConfigError, loadServerConfig, loadTelegramSettings } from '../config.ts'
import {
  TELEGRAM_TEXT_LIMIT,
  cleanText,
  formatGate,
  formatQuestion,
  splitText,
  withResult,
} from '../telegram/format.ts'

const TOKEN = '123456789:TEST-fake-token-abcdefghijklmnopqrstuvwxyz'
const ctx = {
  ref: 7,
  companyName: '公司 <b>acme</b>',
  caseTitle: '記帳*小工具*',
  deptName: (id: string) => ({ pm: '專案經理', development: '開發' })[id] ?? id,
  webBaseUrl: 'http://127.0.0.1:5999',
}

function question(over: Partial<CaseQuestion> = {}): CaseQuestion {
  return {
    id: 'q-1',
    caseId: 'case-1',
    companyId: 'acme',
    kind: 'agent',
    askedBy: { departmentId: 'development', agentId: 'dev' },
    via: { departmentId: 'pm', agentId: 'pm' },
    text: '要用 [連結](http://x) 還是 _底線_？',
    status: 'open',
    answer: null,
    stepId: null,
    workItemId: null,
    note: null,
    choices: [],
    choice: null,
    createdAt: '2026-11-26T01:00:00.000Z',
    answeredAt: null,
    lastReminderAt: null,
    reminderCount: 0,
    ...over,
  }
}

describe('Telegram 訊息格式', () => {
  it('純文字：格式符號原樣保留（不設 parse_mode 就不會被解讀）、控制字元拿掉；轉問的部門寫清楚', () => {
    const out = formatQuestion(question({ text: 'a\u0000b\u0007c\r\nd' }), { ...ctx, number: 3 })
    expect(out.text).toContain('公司：公司 <b>acme</b>')
    expect(out.text).toContain('案件：記帳*小工具*')
    expect(out.text).toContain('部門：開發（由「專案經理」轉給你）')
    expect(out.text).toContain('第 3 題：\nabc\nd')
    expect(cleanText('x\u001by')).toBe('xy')
    expect(out.keyboard).toBeNull()
  })

  it('問題的選項變成按鈕（callback_data 只帶編號，64 bytes 內）', () => {
    const out = formatQuestion(
      question({
        kind: 'escalation-reject',
        choices: [
          { id: 'restart', label: '用新對話重做', agentId: null },
          { id: 'cancel-item', label: '取消這個工作項目', agentId: null },
          { id: 'instruct', label: '給文字指示', agentId: null },
        ],
      }),
      { ...ctx, number: 1 },
      { reminderCount: 2 },
    )
    expect(out.text.startsWith('⏰ 每日提醒（第 2 次）')).toBe(true)
    const data = out.keyboard!.inline_keyboard.flat().map((b) => b.callback_data!)
    expect(data).toEqual(['qc:7:0', 'qc:7:1', 'qc:7:2'])
    for (const d of data) expect(Buffer.byteLength(d)).toBeLessThanOrEqual(64)
  })

  it('規劃書：每個方案一個按鈕＋退回；需求變更：同意／不同意；結案：結案／還不結案', () => {
    const base: CaseGate = {
      id: 'g-1',
      caseId: 'case-1',
      companyId: 'acme',
      kind: 'plan',
      flowId: 'f',
      nodeId: 'n',
      handoffId: null,
      options: [
        { id: 'a', title: '方案 A', summary: '便宜', recommended: false },
        { id: 'b', title: '方案 B', summary: '平衡', recommended: true },
      ],
      status: 'open',
      chosenOptionId: null,
      comment: null,
      auto: false,
      changeRequestId: null,
      skillId: null,
      skillVersion: null,
      detail: null,
      createdAt: '2026-11-26T01:00:00.000Z',
      resolvedAt: null,
      lastReminderAt: null,
      reminderCount: 0,
    }
    const plan = formatGate(base, ctx, { ownerDepartmentId: 'pm' })
    expect(plan.text).toContain('2. 方案 B（建議）')
    expect(plan.text).toContain('建議：方案 B')
    expect(plan.text).toContain('部門：專案經理')
    expect(plan.keyboard!.inline_keyboard.flat().map((b) => b.callback_data)).toEqual([
      'po:7:0',
      'po:7:1',
      'pr:7',
    ])
    const change = formatGate({ ...base, kind: 'change', detail: '只有報表頁要重做' }, ctx)
    expect(change.text).toContain('影響評估：\n只有報表頁要重做')
    expect(change.keyboard!.inline_keyboard.flat().map((b) => b.text)).toEqual(['同意', '不同意'])
    const close = formatGate({ ...base, kind: 'close', options: [] }, ctx)
    expect(close.keyboard!.inline_keyboard.flat().map((b) => b.text)).toEqual(['結案', '還不結案'])
    expect(close.text).toContain('網頁：http://127.0.0.1:5999/cases')
    const skill = formatGate(
      { ...base, kind: 'skill', options: [], skillId: 'excel-export', skillVersion: '1.0.0' },
      ctx,
    )
    expect(skill.text).toContain('外來技能等你點頭')
    expect(skill.keyboard!.inline_keyboard.flat().map((b) => b.callback_data)).toEqual([
      'sa:7',
      'sj:7',
    ])
  })

  it('超過 4096 字照行切（單行太長硬切，不切斷 emoji）；處理結果加在最後也不超過上限', () => {
    const long = Array.from({ length: 300 }, (_, i) => `第 ${i} 行：${'字'.repeat(20)}`).join('\n')
    const parts = splitText(long)
    expect(parts.length).toBeGreaterThan(1)
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT)
    expect(parts.join('\n')).toBe(long)
    const oneLine = '😀'.repeat(3000)
    const cut = splitText(oneLine)
    expect(cut.join('')).toBe(oneLine)
    for (const p of cut) {
      expect(p.length).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT)
      expect(p.charCodeAt(p.length - 1)).not.toBe(0xd83d)
    }
    expect(withResult('x'.repeat(5000), '已回答').length).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT)
    // 問題文字很長：切成兩則，按鈕在最後一則
    const q = formatQuestion(question({ text: 'a'.repeat(4000) }), { ...ctx, number: 1 })
    expect(splitText(q.text).length).toBe(2)
  })
})

describe('Telegram 設定', () => {
  it('預設關閉：不設任何東西平台照常跑', () => {
    const c = loadServerConfig({})
    expect(c.telegram).toMatchObject({ enabled: false, token: null, chatId: null })
    expect(c.telegram.apiBase).toBe('https://api.telegram.org')
    expect(c.telegram.webBaseUrl).toBe('http://127.0.0.1:5180')
    // 有 token 但沒開也不啟用、不保留 token
    expect(loadTelegramSettings({ PAO_TELEGRAM_BOT_TOKEN: TOKEN }).token).toBeNull()
  })

  it('#104 長輪詢卡住的門檻：不設 = 長輪詢秒數 × 3 + 30；太短（比一次請求的逾時還短）拒絕', () => {
    expect(loadTelegramSettings({}).pollStallSec).toBe(120)
    expect(loadTelegramSettings({ PAO_TELEGRAM_POLL_TIMEOUT_SEC: '50' }).pollStallSec).toBe(180)
    expect(loadTelegramSettings({ PAO_TELEGRAM_POLL_STALL_SEC: '300' }).pollStallSec).toBe(300)
    expect(() => loadTelegramSettings({ PAO_TELEGRAM_POLL_STALL_SEC: '40' })).toThrow(
      /PAO_TELEGRAM_POLL_STALL_SEC/,
    )
  })

  it('開啟：要 token 與允許的使用者；chat id 預設是使用者本人；錯誤訊息不帶 token', () => {
    const t = loadTelegramSettings({
      PAO_TELEGRAM_ENABLED: 'true',
      PAO_TELEGRAM_BOT_TOKEN: TOKEN,
      PAO_TELEGRAM_ALLOWED_USER_IDS: '4242, 5151',
      PAO_TELEGRAM_API_BASE: 'http://127.0.0.1:4999/',
      PAO_WEB_URL: 'http://127.0.0.1:5183/',
    })
    expect(t).toMatchObject({
      enabled: true,
      token: TOKEN,
      allowedUserIds: [4242, 5151],
      chatId: 4242,
      apiBase: 'http://127.0.0.1:4999',
      webBaseUrl: 'http://127.0.0.1:5183',
    })
    expect(() => loadTelegramSettings({ PAO_TELEGRAM_ENABLED: 'true' })).toThrow(ConfigError)
    expect(() =>
      loadTelegramSettings({ PAO_TELEGRAM_ENABLED: 'true', PAO_TELEGRAM_BOT_TOKEN: TOKEN }),
    ).toThrow(/ALLOWED_USER_IDS/)
    const bad = 'not-a-token-secret-value-xyz'
    try {
      loadTelegramSettings({
        PAO_TELEGRAM_ENABLED: 'true',
        PAO_TELEGRAM_BOT_TOKEN: bad,
        PAO_TELEGRAM_ALLOWED_USER_IDS: '1',
      })
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError)
      expect(String(e)).not.toContain(bad)
    }
    expect(() => loadTelegramSettings({ PAO_TELEGRAM_ALLOWED_USER_IDS: '@someone' })).toThrow(
      ConfigError,
    )
  })
})
