import { quotaResetsText, quotaWindowLabel } from '@pixel-ai-office/shared'
import type { CaseGate, CaseQuestion, QuotaPause, QuestionKind } from '@pixel-ai-office/shared'
import type { InlineKeyboardButton, InlineKeyboardMarkup } from './botApi.ts'

/**
 * Telegram 訊息的文字與按鈕（純函式，方便測試）。
 *
 * 格式：一律用**純文字**送（不設 parse_mode），agent 或使用者寫的內容不會被當成格式或連結語法；
 * 只把控制字元拿掉。每則最多 4096 字，太長就照行切成幾則，按鈕放在最後一則。
 * 每則訊息都寫明「公司、案件、部門、編號（第幾題）」，回覆時對得回去。
 */

/** Telegram 一則訊息最多 4096 個字（UTF-16） */
export const TELEGRAM_TEXT_LIMIT = 4096
/** 按鈕文字太長 Telegram 會截掉，自己先截 */
const BUTTON_LIMIT = 40

export interface ItemContext {
  ref: number
  companyName: string
  caseTitle: string
  /** 部門 id → 名稱 */
  deptName: (id: string) => string
  /** 網頁連結開頭 */
  webBaseUrl: string
}

export interface OutMessage {
  text: string
  keyboard: InlineKeyboardMarkup | null
}

/** 拿掉控制字元（保留換行、tab） */
export function cleanText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\r\n?/g, '\n')
}

/** 照行切成每段不超過 limit 字；單一行太長就硬切（不切斷代理對） */
export function splitText(text: string, limit = TELEGRAM_TEXT_LIMIT): string[] {
  if (text.length <= limit) return [text]
  const out: string[] = []
  let cur = ''
  const push = () => {
    if (cur.length > 0) out.push(cur)
    cur = ''
  }
  for (const line of text.split('\n')) {
    const piece = cur.length === 0 ? line : `${cur}\n${line}`
    if (piece.length <= limit) {
      cur = piece
      continue
    }
    push()
    let rest = line
    while (rest.length > limit) {
      let cut = limit
      const code = rest.charCodeAt(cut - 1)
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1
      out.push(rest.slice(0, cut))
      rest = rest.slice(cut)
    }
    cur = rest
  }
  push()
  return out
}

export function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`
}

export function button(text: string, data: string): InlineKeyboardButton {
  return { text: clip(text, BUTTON_LIMIT), callback_data: data }
}

const QUESTION_KIND_LABEL: Record<QuestionKind, string> = {
  agent: '部門的問題',
  'escalation-reject': '退件太多次，要你決定',
  'escalation-stuck': '工作卡住太久，要你決定',
  failure: '工作失敗，要不要重做',
  mismatch: '文件與實際對不上，要你判斷',
  acceptance: '整體驗收沒過太多次，要你決定',
}

function header(lines: string[], ctx: ItemContext, departmentLine: string | null): void {
  lines.push(`公司：${cleanText(ctx.companyName)}`)
  lines.push(`案件：${cleanText(ctx.caseTitle)}`)
  if (departmentLine) lines.push(departmentLine)
}

function link(ctx: ItemContext, path = '/cases'): string {
  return `網頁：${ctx.webBaseUrl}${path}`
}

/** 問題在案件裡是第幾題（依提出時間） */
export function questionNumber(all: CaseQuestion[], q: CaseQuestion): number {
  const sorted = [...all].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const i = sorted.findIndex((x) => x.id === q.id)
  return i < 0 ? sorted.length + 1 : i + 1
}

export function questionDepartmentLine(q: CaseQuestion, deptName: (id: string) => string): string {
  const asked = deptName(q.askedBy.departmentId)
  return q.via ? `部門：${asked}（由「${deptName(q.via.departmentId)}」轉給你）` : `部門：${asked}`
}

/** question.opened（與每日提醒） */
export function formatQuestion(
  q: CaseQuestion,
  ctx: ItemContext & { number: number },
  opts: { reminderCount?: number } = {},
): OutMessage {
  const lines: string[] = []
  if (opts.reminderCount) {
    lines.push(`⏰ 每日提醒（第 ${opts.reminderCount} 次）：這題還在等你`)
  }
  lines.push(`❓ ${QUESTION_KIND_LABEL[q.kind]}【#${ctx.ref}】`)
  header(lines, ctx, questionDepartmentLine(q, ctx.deptName))
  lines.push(`第 ${ctx.number} 題：`)
  lines.push(cleanText(q.text))
  lines.push('')
  const rows: InlineKeyboardButton[][] = []
  if (q.choices.length > 0) {
    lines.push('選項：')
    q.choices.forEach((c, i) => {
      lines.push(`${i + 1}. ${cleanText(c.label)}`)
      rows.push([button(`${i + 1}. ${c.label}`, `qc:${ctx.ref}:${i}`)])
    })
    lines.push('')
    lines.push('按下面的按鈕選；也可以直接回覆這則訊息寫文字指示。')
  } else {
    lines.push('直接回覆這則訊息就是回答。')
  }
  lines.push(link(ctx))
  return { text: lines.join('\n'), keyboard: rows.length > 0 ? { inline_keyboard: rows } : null }
}

/** #88 專案經理追進度：工作項目落後的通知（不用回答） */
export function formatScheduleLate(
  e: { text: string; caseId: string; companyId: string },
  ctx: { companyName: string; caseTitle: string; webBaseUrl: string },
): string {
  return [
    '⏳ 進度落後通知（專案經理）',
    `公司：${cleanText(ctx.companyName)}`,
    `案件：${cleanText(ctx.caseTitle)}`,
    '',
    cleanText(e.text),
    '',
    `看案件：${ctx.webBaseUrl}/cases?company=${encodeURIComponent(e.companyId)}&case=${encodeURIComponent(e.caseId)}`,
  ].join('\n')
}

/** gate.opened（與每日提醒） */
export function formatGate(
  g: CaseGate,
  ctx: ItemContext,
  opts: { reminderCount?: number; ownerDepartmentId?: string | null } = {},
): OutMessage {
  const lines: string[] = []
  if (opts.reminderCount) {
    lines.push(`⏰ 每日提醒（第 ${opts.reminderCount} 次）：這個確認還在等你`)
  }
  const dept = opts.ownerDepartmentId ? `部門：${ctx.deptName(opts.ownerDepartmentId)}` : null
  const rows: InlineKeyboardButton[][] = []
  if (g.kind === 'plan') {
    lines.push(`📋 規劃書等你確認【#${ctx.ref}】`)
    header(lines, ctx, dept)
    lines.push('')
    lines.push('方案：')
    g.options.forEach((o, i) => {
      const mark = o.recommended ? '（建議）' : ''
      lines.push(`${i + 1}. ${cleanText(o.title)}${mark}`)
      lines.push(`   ${cleanText(o.summary)}`)
      rows.push([
        button(`選 ${i + 1}. ${o.title}${o.recommended ? '（建議）' : ''}`, `po:${ctx.ref}:${i}`),
      ])
    })
    const rec = g.options.find((o) => o.recommended)
    if (rec) lines.push(`建議：${cleanText(rec.title)}`)
    lines.push('')
    lines.push('按一個方案確認；要改就按「退回」再寫哪裡要改。')
    rows.push([button('退回', `pr:${ctx.ref}`)])
  } else if (g.kind === 'architecture') {
    lines.push(`🏗️ 架構文件等你核准【#${ctx.ref}】`)
    header(lines, ctx, dept)
    if (g.detail) {
      lines.push('')
      lines.push(cleanText(g.detail))
    }
    if (g.options.length > 0) {
      lines.push('')
      lines.push('方案：')
      g.options.forEach((o, i) => {
        const mark = o.recommended ? '（建議）' : ''
        lines.push(`${i + 1}. ${cleanText(o.title)}${mark}`)
        lines.push(`   ${cleanText(o.summary)}`)
        rows.push([
          button(
            `核准並選 ${i + 1}. ${o.title}${o.recommended ? '（建議）' : ''}`,
            `po:${ctx.ref}:${i}`,
          ),
        ])
      })
    } else {
      rows.push([button('核准', `aa:${ctx.ref}`)])
    }
    lines.push('')
    lines.push(
      '核准後排程規劃師會排功能優先程度、時間軸與工作項目，平台檢查過就直接派工（不用再問你）。要改就按「要求修改」再寫意見。',
    )
    rows.push([button('要求修改', `pr:${ctx.ref}`)])
  } else if (g.kind === 'change') {
    lines.push(`✏️ 需求變更等你決定【#${ctx.ref}】`)
    header(lines, ctx, dept)
    lines.push('')
    lines.push('影響評估：')
    lines.push(cleanText(g.detail ?? '（沒有說明）'))
    lines.push('')
    lines.push('同意就照新版需求重做受影響的部分；不同意就維持原本的需求。')
    rows.push([button('同意', `ca:${ctx.ref}`), button('不同意', `cd:${ctx.ref}`)])
  } else if (g.kind === 'skill') {
    lines.push(`🧩 外來技能等你點頭【#${ctx.ref}】`)
    header(lines, ctx, dept)
    lines.push('')
    lines.push(
      `技能：${cleanText(g.skillId ?? '?')}${g.skillVersion ? `（${cleanText(g.skillVersion)}）` : ''}`,
    )
    if (g.detail) lines.push(cleanText(g.detail))
    lines.push('')
    lines.push('同意就放進全大樓共用技能庫；不同意就不放。來源與授權請到網頁的技能頁看。')
    rows.push([button('同意', `sa:${ctx.ref}`), button('不同意', `sj:${ctx.ref}`)])
  } else {
    lines.push(`✅ 完成報告等你點頭結案【#${ctx.ref}】`)
    header(lines, ctx, dept)
    if (g.detail) {
      lines.push('')
      lines.push(cleanText(g.detail))
    }
    lines.push('')
    lines.push('試用沒問題就按「結案」；有問題按「還不結案」再寫哪裡不對（會開新工作單給開發）。')
    rows.push([button('結案', `ce:${ctx.ref}`), button('還不結案', `cr:${ctx.ref}`)])
  }
  lines.push(link(ctx))
  return { text: lines.join('\n'), keyboard: { inline_keyboard: rows } }
}

/** quota.paused */
export function formatQuotaPaused(pause: QuotaPause, webBaseUrl: string): string {
  const hard = pause.hardLimit ?? []
  const parts = pause.windows
    .filter((w) => !hard.includes(w))
    .map((w) => {
      const win = pause.snapshot[w]
      return `${quotaWindowLabel(w)}剩 ${win ? Math.round(win.remainingPercent) : '?'}%`
    })
  if (hard.length > 0) parts.unshift(`已達上限：${hard.map(quotaWindowLabel).join('、')}`)
  // 暫停中才收到已達上限（原本是 % 暫停）：標成「原因更新」，並寫出原本的原因
  const upgraded = hard.length > 0 && (pause.history?.length ?? 0) > 0
  const first = pause.history?.[0]
  const resets = hard.length > 0 ? quotaResetsText(pause) : null
  const lines = [
    hard.length > 0
      ? upgraded
        ? '⏸ 額度已達上限（暫停原因更新），所有 agent 仍暫停中'
        : '⏸ 額度已達上限，所有 agent 已暫停'
      : '⏸ 額度不足，所有 agent 已暫停',
    `原因：${parts.join('、') || cleanText(pause.reason)}`,
    ...(resets ? [`重置時間：${resets}`] : []),
    ...(upgraded && first ? [`原本的暫停原因：${cleanText(first.reason)}`] : []),
    `被中斷的工作：${pause.interruptedRunIds.length} 件（恢復後用新對話重做）`,
    hard.length > 0
      ? '重置後也不會自動繼續，要你到網頁按「恢復」。'
      : '額度回升後不會自動繼續，要你到網頁按「恢復」。',
    `網頁：${webBaseUrl}/`,
  ]
  return lines.join('\n')
}

/** quota.resumed */
export function formatQuotaResumed(webBaseUrl: string): string {
  return ['▶️ 額度暫停已解除，agent 繼續工作', `網頁：${webBaseUrl}/`].join('\n')
}

export const HELP_TEXT = [
  '像素辦公室 AI 工作平台的通知機器人',
  '',
  '• 部門有問題、規劃書／需求變更／結案要你確認、每日提醒、額度暫停都會發到這裡',
  '• 回答問題：直接「回覆」那則訊息',
  '• 只有一題在等你時，直接打字也會當成那題的回答；有好幾題時會問你是哪一題',
  '• 也可以打「#編號 回答內容」指定回哪一題（例如：#3 給會計用）',
  '• 規劃書、需求變更、結案：按訊息下面的按鈕',
  '',
  '指令：',
  '/list　列出待你處理的事',
  '/help　看這段說明',
].join('\n')

/** 處理完把原訊息改成結果（拿掉按鈕）；超過上限就截掉原文 */
export function withResult(original: string, result: string): string {
  const tail = `\n\n—— ${result}`
  const room = TELEGRAM_TEXT_LIMIT - tail.length
  const body = original.length > room ? `${original.slice(0, Math.max(0, room - 1))}…` : original
  return `${body}${tail}`
}
