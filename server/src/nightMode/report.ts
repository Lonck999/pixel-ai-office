import { formatTaipeiTime } from '@pixel-ai-office/shared'
import type {
  AgentRun,
  FlowCase,
  InboxResponse,
  MorningReport,
  NightEvent,
  NightQueuedNotification,
  NightUsage,
} from '@pixel-ai-office/shared'

/**
 * 晨報（docs/12「晨報」）：09:00 夜間結束時整理晚上做了什麼。
 * 用量是工作紀錄裡 usage 事件的加總（估算，不是帳單）。
 */

export interface MorningReportInput {
  id: string
  night: { start: string; end: string }
  now: Date
  runs: AgentRun[]
  cases: FlowCase[]
  inbox: InboxResponse | null
  events: NightEvent[]
  queued: NightQueuedNotification[]
  companyName: (id: string) => string | null
  webBaseUrl: string
  telegram: MorningReport['telegram']
}

const GATE_LABEL: Record<string, string> = {
  plan: '規劃書確認',
  close: '結案確認',
  change: '需求變更確認',
  skill: '外來技能確認',
}

const RUN_EVENT_LIMIT = 5

const CASE_STATUS_TEXT: Record<string, string> = {
  active: '進行中',
  waiting_plan_approval: '規劃書等你確認',
  waiting_close_approval: '等你點頭結案',
  closed: '已結案',
  cancelled: '已取消',
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

function emptyUsage(): NightUsage {
  return { inputTokens: 0, outputTokens: 0, costUsd: 0 }
}

function addUsage(a: NightUsage, b: AgentRun['usage']): NightUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costUsd: a.costUsd + b.costUsd,
  }
}

export function caseUrl(webBaseUrl: string, companyId: string, caseId: string): string {
  return `${webBaseUrl}/cases?company=${encodeURIComponent(companyId)}&case=${encodeURIComponent(caseId)}`
}

export function buildMorningReport(input: MorningReportInput): MorningReport {
  const from = Date.parse(input.night.start)
  const to = input.now.getTime()
  const inNight = (iso: string | null | undefined): boolean => {
    if (!iso) return false
    const t = Date.parse(iso)
    return t >= from && t <= to
  }
  const name = (id: string) => input.companyName(id) ?? id

  const runs = input.runs.filter((r) => inNight(r.startedAt) || inNight(r.finishedAt))
  const counts = {
    total: runs.length,
    succeeded: runs.filter((r) => r.status === 'succeeded').length,
    failed: runs.filter((r) => r.status === 'failed').length,
    cancelled: runs.filter((r) => r.status === 'cancelled').length,
    waitingUser: runs.filter((r) => r.status === 'waiting_user').length,
    stillRunning: runs.filter((r) => ['running', 'queued', 'paused'].includes(r.status)).length,
  }
  const usage = runs.reduce((u, r) => addUsage(u, r.usage), emptyUsage())

  const companyIds = new Set<string>(runs.map((r) => r.companyId))
  const activeCases = input.cases.filter(
    (c) => inNight(c.closedAt) || c.timeline.some((t) => inNight(t.at)),
  )
  for (const c of activeCases) companyIds.add(c.companyId)

  const companies = [...companyIds].sort().map((companyId) => {
    const cr = runs.filter((r) => r.companyId === companyId)
    return {
      companyId,
      companyName: name(companyId),
      runs: cr.length,
      succeeded: cr.filter((r) => r.status === 'succeeded').length,
      failed: cr.filter((r) => r.status === 'failed').length,
      usage: cr.reduce((u, r) => addUsage(u, r.usage), emptyUsage()),
      cases: activeCases
        .filter((c) => c.companyId === companyId)
        .map((c) => ({
          caseId: c.id,
          title: c.title,
          status: c.status,
          closed: inNight(c.closedAt),
          workItemsDone: c.workItems
            .filter((w) => w.status === 'done' && inNight(w.updatedAt))
            .map((w) => w.title),
          handoffs: c.handoffs.filter((h) => inNight(h.createdAt)).length,
          recent: c.timeline
            .filter((t) => inNight(t.at))
            .slice(-3)
            .map((t) => clip(t.message, 120)),
        })),
    }
  })

  const waiting: MorningReport['waiting'] = []
  for (const q of input.inbox?.questions ?? []) {
    waiting.push({
      kind: 'question',
      id: q.id,
      companyId: q.companyId,
      companyName: q.companyName,
      caseId: q.caseId,
      caseTitle: q.caseTitle,
      text: clip(q.text, 200),
      url: caseUrl(input.webBaseUrl, q.companyId, q.caseId),
    })
  }
  for (const g of input.inbox?.gates ?? []) {
    waiting.push({
      kind: 'gate',
      id: g.id,
      companyId: g.companyId,
      companyName: g.companyName,
      caseId: g.caseId,
      caseTitle: g.caseTitle,
      text: GATE_LABEL[g.kind] ?? g.kind,
      url:
        g.kind === 'skill'
          ? `${input.webBaseUrl}/skills`
          : caseUrl(input.webBaseUrl, g.companyId, g.caseId),
    })
  }

  const errors = runs
    .filter((r) => r.status === 'failed')
    .map((r) => ({
      at: r.finishedAt,
      companyId: r.companyId,
      runId: r.id,
      message: clip(r.error ?? r.summary ?? '失敗（沒有錯誤訊息）', 300),
    }))

  const report: MorningReport = {
    id: input.id,
    night: input.night,
    createdAt: input.now.toISOString(),
    runs: counts,
    usage,
    companies,
    events: input.events,
    waiting,
    queued: input.queued,
    errors,
    text: '',
    telegram: input.telegram,
  }
  report.text = formatMorningReport(report, name)
  return report
}

function t(iso: string | null): string {
  return formatTaipeiTime(iso) ?? '?'
}

function tokens(u: NightUsage): string {
  const cost = u.costUsd > 0 ? `，估算 US$${u.costUsd.toFixed(2)}` : ''
  return `輸入 ${u.inputTokens.toLocaleString('en-US')}／輸出 ${u.outputTokens.toLocaleString('en-US')} tokens${cost}`
}

/** 晨報全文（Telegram 與網頁共用；時間一律台灣時間） */
export function formatMorningReport(
  r: MorningReport,
  name: (id: string) => string = (id) => id,
): string {
  const lines: string[] = []
  lines.push(`☀️ 晨報：${t(r.night.start)}～${t(r.night.end)}（台灣時間）夜間自動模式`)
  lines.push('')
  lines.push(
    `工作：共 ${r.runs.total} 件（完成 ${r.runs.succeeded}、失敗 ${r.runs.failed}、取消 ${r.runs.cancelled}、等你 ${r.runs.waitingUser}、還沒做完 ${r.runs.stillRunning}）`,
  )
  lines.push(`用量：${tokens(r.usage)}（工作紀錄加總，估算）`)
  if (r.companies.length > 0) {
    lines.push('')
    lines.push('各公司：')
    for (const c of r.companies) {
      lines.push(
        `・${c.companyName}：${c.runs} 件工作（完成 ${c.succeeded}、失敗 ${c.failed}），${tokens(c.usage)}`,
      )
      for (const k of c.cases) {
        const done = k.workItemsDone.length > 0 ? `；做完：${k.workItemsDone.join('、')}` : ''
        lines.push(
          `  - 案件「${clip(k.title, 40)}」${k.closed ? '已結案' : `（${CASE_STATUS_TEXT[k.status] ?? k.status}）`}，晚上的交接單 ${k.handoffs} 份${done}`,
        )
        for (const m of k.recent) lines.push(`    ${m}`)
      }
    }
  } else {
    lines.push('晚上沒有工作。')
  }
  const quotaEvents = r.events.filter((e) => e.kind !== 'night-start' && e.kind !== 'night-end')
  if (quotaEvents.length > 0) {
    lines.push('')
    lines.push('額度暫停／恢復：')
    for (const e of quotaEvents) lines.push(`・${t(e.at)} ${e.text}`)
  }
  if (r.errors.length > 0) {
    lines.push('')
    lines.push(`錯誤（${r.errors.length}）：`)
    for (const e of r.errors.slice(0, RUN_EVENT_LIMIT * 2)) {
      lines.push(`・${t(e.at)} ${name(e.companyId)} ${e.runId}：${e.message}`)
    }
  }
  lines.push('')
  if (r.waiting.length > 0) {
    lines.push(`等你處理（${r.waiting.length}）：`)
    for (const w of r.waiting) {
      const what = w.kind === 'question' ? `問題：${w.text}` : w.text
      lines.push(`・${w.companyName}／${clip(w.caseTitle, 30)}｜${what}`)
      lines.push(`  ${w.url}`)
    }
    lines.push(
      r.telegram.status === 'disabled'
        ? '（到網頁的案件頁回答；Telegram 沒開）'
        : '（每一項接著會各發一則訊息，可以直接按按鈕或回覆）',
    )
  } else {
    lines.push('沒有等你處理的事。')
  }
  if (r.queued.length > 0) {
    lines.push('')
    lines.push(`晚上排著沒送的通知：${r.queued.length} 則`)
  }
  return lines.join('\n')
}
