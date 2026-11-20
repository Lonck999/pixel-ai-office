import type { CaseGate, CaseQuestion, CompanyRecord } from '@pixel-ai-office/shared'
import type { BuildingFeedState } from './buildingFeed'
import { allQuestions } from './buildingFeed'

/**
 * 「待你處理」清單：所有公司還沒回答的問題與還沒確認的關卡，集中在一起。
 * 回答的地方在案件頁（/cases?company=&case=，#64／#66 已支援直接打開那個案件）。
 */
export interface InboxItem {
  kind: 'question' | 'gate'
  id: string
  companyId: string
  companyName: string
  caseId: string
  caseTitle: string
  /** 清單上顯示的一句話 */
  title: string
  /** 補充（誰問的、問題內容） */
  detail: string
  createdAt: string
  /** 去哪裡回答 */
  href: string
  priority: boolean
}

const GATE_TITLE: Record<string, string> = {
  plan: '確認規劃書（選方案）',
  close: '確認結案',
  change: '確認需求變更',
  // #69：外來技能等你點頭才放進共用技能庫（在技能庫頁同意／不同意）
  skill: '外來技能確認',
}

/** 關卡的標題；不認得的種類（之後新增的）只寫「等你確認」，不會被當成結案或規劃確認 */
export function gateTitle(kind: string): string {
  return GATE_TITLE[kind] ?? '等你確認'
}

/** 關卡去哪裡處理：外來技能到技能庫頁，其他到案件頁 */
export function gateHref(g: Pick<CaseGate, 'kind' | 'companyId' | 'caseId'>): string {
  if (g.kind === 'skill') return '/skills'
  return answerHref(g.companyId, g.caseId)
}

function gateDetail(g: CaseGate): string {
  if (g.kind === 'skill') {
    const name = [g.skillId, g.skillVersion ? `v${g.skillVersion}` : null].filter(Boolean).join(' ')
    return name ? `技能「${name}」等你點頭才放進共用技能庫` : '外來技能等你點頭才放進共用技能庫'
  }
  return g.detail ?? (g.options.length ? `${g.options.length} 個方案` : '')
}

const QUESTION_TITLE: Record<CaseQuestion['kind'], string> = {
  agent: '回答問題',
  'escalation-reject': '退件太多次，要你決定',
  'escalation-stuck': '卡太久，要你決定',
  failure: '工作失敗，要不要重做',
  mismatch: '文件與實際對不上，要你判斷',
  acceptance: '整體驗收沒過太多次，要你決定',
}

export function answerHref(companyId: string, caseId: string): string {
  return `/cases?company=${encodeURIComponent(companyId)}&case=${encodeURIComponent(caseId)}`
}

/**
 * 依「等最久的在前面」排序；優先公司的排在同一時間的一般公司前面。
 * 封存或不在公司清單裡的公司（companies 有給時）不列出。
 */
export function aggregateInbox(
  state: BuildingFeedState,
  companies: CompanyRecord[] | null,
): InboxItem[] {
  const byId = new Map((companies ?? []).map((c) => [c.id, c]))
  const visible = (id: string): boolean => {
    if (!companies) return true
    const c = byId.get(id)
    return !!c && c.status !== 'archived'
  }
  const caseTitle = (caseId: string): string => state.cases[caseId]?.title ?? caseId
  const items: InboxItem[] = []
  for (const q of allQuestions(state)) {
    if (q.status !== 'open' || !visible(q.companyId)) continue
    const who = q.via
      ? `${q.askedBy.departmentId}（由 ${q.via.departmentId} 轉）`
      : q.askedBy.departmentId
    items.push({
      kind: 'question',
      id: q.id,
      companyId: q.companyId,
      companyName: byId.get(q.companyId)?.name ?? q.companyId,
      caseId: q.caseId,
      caseTitle: caseTitle(q.caseId),
      title: QUESTION_TITLE[q.kind] ?? '回答問題',
      detail: `${who}：${q.text}`,
      createdAt: q.createdAt,
      href: answerHref(q.companyId, q.caseId),
      priority: byId.get(q.companyId)?.priority ?? false,
    })
  }
  for (const g of Object.values(state.gates)) {
    if (g.status !== 'open' || !visible(g.companyId)) continue
    items.push({
      kind: 'gate',
      id: g.id,
      companyId: g.companyId,
      companyName: byId.get(g.companyId)?.name ?? g.companyId,
      caseId: g.caseId,
      caseTitle: caseTitle(g.caseId),
      title: gateTitle(g.kind),
      detail: gateDetail(g),
      createdAt: g.createdAt,
      href: gateHref(g),
      priority: byId.get(g.companyId)?.priority ?? false,
    })
  }
  return items.sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) ||
      Number(b.priority) - Number(a.priority) ||
      a.id.localeCompare(b.id),
  )
}

/** 「等了多久」：剛剛／x 分鐘／x 小時／x 天 */
export function waitedText(createdAt: string, now: number = Date.now()): string {
  const min = Math.max(0, Math.floor((now - Date.parse(createdAt)) / 60_000))
  if (min < 1) return '剛剛'
  if (min < 60) return `${min} 分鐘`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} 小時`
  return `${Math.floor(h / 24)} 天`
}
