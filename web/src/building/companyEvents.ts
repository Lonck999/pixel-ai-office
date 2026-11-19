import type { CompanyRecord, PlatformEvent } from '@pixel-ai-office/shared'

/**
 * 公司改變的即時事件（company.updated／company.archived）。
 * 後端每次開公司、暫停、恢復、改優先、封存都會發（不管是哪個分頁、API 或其他入口改的），
 * 大樓總覽、公司清單、辦公室畫面收到就直接換掉那一筆，不用等重連。
 */
export type CompanyEvent = Extract<PlatformEvent, { type: 'company.updated' | 'company.archived' }>

export const COMPANY_EVENT_TYPES = ['company.updated', 'company.archived'] as const satisfies Array<
  PlatformEvent['type']
>

export function isCompanyEvent(e: PlatformEvent): e is CompanyEvent {
  return e.type === 'company.updated' || e.type === 'company.archived'
}

export interface CompanyListState {
  companies: CompanyRecord[]
  /** 已封存的公司 id → 封存時的 updatedAt（晚到的 company.updated 不會讓它回來） */
  archived: Record<string, string>
}

function isOlder(a: CompanyRecord, than: string): boolean {
  return Date.parse(a.updatedAt) < Date.parse(than)
}

/**
 * 套用一個公司事件到公司清單（純函式）。
 * - 比清單裡那一筆舊的事件丟掉（事件順序亂掉、重送）
 * - company.archived：不顯示封存時拿掉；顯示封存時換成封存後的資料
 * - 新的公司（別的分頁剛開的）加在最後面
 */
export function applyCompanyEvent(
  state: CompanyListState,
  e: CompanyEvent,
  options: { includeArchived?: boolean } = {},
): CompanyListState {
  const c = e.company
  const idx = state.companies.findIndex((x) => x.id === c.id)
  const prev = idx >= 0 ? state.companies[idx] : undefined
  if (prev && isOlder(c, prev.updatedAt)) return state
  const tomb = state.archived[c.id]
  if (e.type === 'company.archived' || c.status === 'archived') {
    const archived = { ...state.archived, [c.id]: c.updatedAt }
    if (options.includeArchived) {
      const companies =
        idx >= 0 ? state.companies.map((x, i) => (i === idx ? c : x)) : [...state.companies, c]
      return { companies, archived }
    }
    return { companies: state.companies.filter((x) => x.id !== c.id), archived }
  }
  // 封存之後才到的舊事件不會讓公司回來
  if (tomb && isOlder(c, tomb)) return state
  const companies =
    idx >= 0 ? state.companies.map((x, i) => (i === idx ? c : x)) : [...state.companies, c]
  return { companies, archived: state.archived }
}

/**
 * 重抓的公司清單跟已收到的事件合併：同一家公司，事件比清單新就留事件的（抓清單途中收到的變化不會被蓋掉）。
 */
export function mergeFetchedCompanies(
  fetched: CompanyRecord[],
  current: CompanyRecord[],
  archived: Record<string, string> = {},
): CompanyRecord[] {
  const byId = new Map(current.map((c) => [c.id, c]))
  return (
    fetched
      // 抓清單途中被封存的公司（清單裡那一筆比封存事件舊）不放回來
      .filter((f) => {
        const tomb = archived[f.id]
        return !tomb || f.status === 'archived' || !isOlder(f, tomb)
      })
      .map((f) => {
        const cur = byId.get(f.id)
        return cur && Date.parse(cur.updatedAt) > Date.parse(f.updatedAt) ? cur : f
      })
  )
}

/** 辦公室畫面：只看自己這家公司；舊的事件丟掉。回傳新的公司資料（沒變回傳原本的） */
export function officeCompanyAfter(
  current: CompanyRecord | null,
  e: PlatformEvent,
  companyId: string,
): CompanyRecord | null {
  if (!isCompanyEvent(e) || e.company.id !== companyId) return current
  if (current && isOlder(e.company, current.updatedAt)) return current
  return e.company
}
