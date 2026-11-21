import { describe, expect, it } from 'vitest'
import type { CompanyRecord, PlatformEvent } from '@pixel-ai-office/shared'
import { emptyBuildingFeed, reduceBuilding } from '../building/buildingFeed'
import {
  applyCompanyEvent,
  isCompanyEvent,
  mergeFetchedCompanies,
  officeCompanyAfter,
} from '../building/companyEvents'
import type { CompanyEvent, CompanyListState } from '../building/companyEvents'
import { emptyFeed } from '../office/officeFeed'

// 公司改變的即時事件（company.updated／company.archived）：清單、大樓 reducer、辦公室

const T0 = '2026-11-19T00:00:00.000Z'
const T1 = '2026-11-19T01:00:00.000Z'
const T2 = '2026-11-19T02:00:00.000Z'

function company(id: string, over: Partial<CompanyRecord> = {}): CompanyRecord {
  return {
    schemaVersion: 1,
    id,
    name: `公司${id}`,
    floor: 1,
    status: 'active',
    priority: false,
    settings: { requireUserConfirmPlan: true, escalationPolicy: 'reassign-then-ask-user' },
    templateId: 'default',
    createdAt: T0,
    updatedAt: T0,
    container: { name: `pao-company-${id}`, state: 'disabled', lastError: null },
    source: null,
    timeline: [],
    environment: { envs: [], image: null, probe: null, detected: null },
    ...over,
  }
}

const updated = (
  c: CompanyRecord,
  change: 'created' | 'paused' | 'resumed' | 'priority' = 'paused',
): CompanyEvent => ({ type: 'company.updated', change, company: c })
const archived = (c: CompanyRecord): CompanyEvent => ({
  type: 'company.archived',
  company: { ...c, status: 'archived' },
})

describe('applyCompanyEvent（公司清單）', () => {
  const base: CompanyListState = { companies: [company('a'), company('b')], archived: {} }

  it('新公司加在最後；暫停／恢復／改優先換掉那一筆', () => {
    let s = applyCompanyEvent(base, updated(company('c', { updatedAt: T1 }), 'created'))
    expect(s.companies.map((c) => c.id)).toEqual(['a', 'b', 'c'])
    s = applyCompanyEvent(s, updated(company('a', { status: 'paused', updatedAt: T1 })))
    expect(s.companies[0]).toMatchObject({ id: 'a', status: 'paused' })
    s = applyCompanyEvent(s, updated(company('a', { priority: true, updatedAt: T2 }), 'priority'))
    expect(s.companies[0]).toMatchObject({ status: 'active', priority: true })
  })

  it('比現在舊的事件丟掉（亂序、重送）', () => {
    const s1 = applyCompanyEvent(base, updated(company('a', { status: 'paused', updatedAt: T2 })))
    const s2 = applyCompanyEvent(s1, updated(company('a', { updatedAt: T1 }), 'resumed'))
    expect(s2).toBe(s1)
  })

  it('封存：拿掉；晚到的舊事件不會讓它回來，比封存新的（不會發生，但照時間）才算', () => {
    const s1 = applyCompanyEvent(base, archived(company('b', { updatedAt: T1 })))
    expect(s1.companies.map((c) => c.id)).toEqual(['a'])
    expect(s1.archived).toEqual({ b: T1 })
    const s2 = applyCompanyEvent(s1, updated(company('b', { updatedAt: T0 }), 'resumed'))
    expect(s2.companies.map((c) => c.id)).toEqual(['a'])
  })

  it('顯示封存時：換成封存後的資料（不拿掉）', () => {
    const s = applyCompanyEvent(base, archived(company('b', { updatedAt: T1 })), {
      includeArchived: true,
    })
    expect(s.companies.map((c) => `${c.id}:${c.status}`)).toEqual(['a:active', 'b:archived'])
  })

  it('重抓的清單比事件舊：留事件的；抓清單途中被封存的不放回來', () => {
    const current = [company('a', { status: 'paused', updatedAt: T2 }), company('b')]
    const fetched = [company('a', { updatedAt: T1 }), company('b'), company('x', { updatedAt: T0 })]
    const merged = mergeFetchedCompanies(fetched, current, { x: T1 })
    expect(merged.map((c) => `${c.id}:${c.status}`)).toEqual(['a:paused', 'b:active'])
  })

  it('isCompanyEvent 只認公司事件', () => {
    expect(isCompanyEvent(updated(company('a')))).toBe(true)
    expect(isCompanyEvent({ type: 'quota.resumed', at: T0 })).toBe(false)
  })
})

describe('reduceBuilding（公司事件）', () => {
  it('新公司：加一層空的、不再算不認得的公司；封存：拿掉那一層', () => {
    let s = { ...emptyBuildingFeed(), unknownCompanies: ['n'] }
    s = reduceBuilding(s, updated(company('n', { updatedAt: T1 }), 'created'))
    expect(Object.keys(s.floors)).toEqual(['n'])
    expect(s.unknownCompanies).toEqual([])
    s = reduceBuilding(s, archived(company('n', { updatedAt: T2 })))
    expect(s.floors).toEqual({})
  })

  it('已經有的那層保留原本的 agent 狀態（只換公司資料）', () => {
    const floor = { ...emptyFeed('a'), agents: {} }
    const s0 = { ...emptyBuildingFeed(), floors: { a: floor } }
    const s1 = reduceBuilding(s0, updated(company('a', { status: 'paused', updatedAt: T1 })))
    expect(s1.floors.a).toBe(floor)
  })
})

describe('officeCompanyAfter（辦公室畫面）', () => {
  it('只看自己這家公司；暫停、封存馬上反映；舊事件丟掉', () => {
    const cur = company('a', { updatedAt: T1 })
    const other: PlatformEvent = updated(company('b', { updatedAt: T2 }))
    expect(officeCompanyAfter(cur, other, 'a')).toBe(cur)
    const paused = officeCompanyAfter(
      cur,
      updated(company('a', { status: 'paused', updatedAt: T2 })),
      'a',
    )
    expect(paused?.status).toBe('paused')
    expect(
      officeCompanyAfter(paused, updated(company('a', { updatedAt: T0 }), 'resumed'), 'a'),
    ).toBe(paused)
    expect(officeCompanyAfter(paused, archived(company('a', { updatedAt: T2 })), 'a')?.status).toBe(
      'archived',
    )
    expect(officeCompanyAfter(null, { type: 'quota.resumed', at: T0 }, 'a')).toBeNull()
  })
})
