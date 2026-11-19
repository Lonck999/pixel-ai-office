import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentKey, CaseQuestion, InboxResponse, PlatformEvent } from '@pixel-ai-office/shared'
import { AgentRunManager } from '../agents/agentRunManager.ts'
import { EventBus } from '../agents/eventBus.ts'
import { FakeQuotaProvider } from '../agents/quota.ts'
import { RuntimeStore } from '../agents/runtimeStore.ts'
import { ServiceError } from '../companies/companyService.ts'
import type { NightModeSettings } from '../config.ts'
import { NightModeController } from '../nightMode/controller.ts'
import { FakeDirectory, FakeLauncher, flush } from './fakeAgents.ts'

/**
 * 夜間自動模式（docs/12）：假時鐘＋假額度＋假 runner，不呼叫 Claude。
 * 台灣時間 = UTC+8：23:00 台灣 = 15:00Z；09:00 台灣 = 01:00Z
 */

const NIGHT: NightModeSettings = {
  enabled: true,
  start: '23:00',
  end: '09:00',
  timeZone: 'Asia/Taipei',
  tickMs: 60_000,
  devClock: false,
}

/** 台灣時間 11/20 22:59 */
const DAY_2259 = '2026-11-20T14:59:00.000Z'
const NIGHT_2300 = '2026-11-20T15:00:00.000Z'
const NIGHT_END = '2026-11-21T01:00:00.000Z'

let tmp: string
let t: number
const clock = (): Date => new Date(t)
let dir: FakeDirectory
let launcher: FakeLauncher
let quota: FakeQuotaProvider
let bus: EventBus
let events: PlatformEvent[]
let manager: AgentRunManager
let night: NightModeController
let sent: string[]
let inbox: InboxResponse
let n: number

function setTime(iso: string): void {
  t = Date.parse(iso)
}

async function makeAll(): Promise<void> {
  bus = new EventBus()
  events = []
  bus.subscribe((m) => events.push(m.event))
  launcher = new FakeLauncher()
  let ctl: NightModeController | null = null
  manager = new AgentRunManager({
    directory: dir,
    launcher,
    quota,
    store: new RuntimeStore(join(tmp, 'data')),
    bus,
    settings: {
      maxConcurrent: 3,
      quotaPausePercent: 20,
      quotaPollMs: 60_000,
      cancelGraceMs: 200,
      defaultMode: 'fake',
      auth: 'none',
      containerWorkspace: '/workspace',
    },
    now: clock,
    newRunId: () => `r-${++n}`,
    nightRules: () => ctl?.nightRulesActive() ?? false,
  })
  ctl = new NightModeController({
    settings: NIGHT,
    pauseAtPercent: 20,
    manager,
    bus,
    dataDir: join(tmp, 'data'),
    flow: { allCases: () => [], inbox: async () => inbox },
    sender: () => ({
      sendMorningReport: async (text: string) => {
        sent.push(text)
        return { ok: true, error: null }
      },
    }),
    companyName: (id) => `公司 ${id}`,
    webBaseUrl: 'http://127.0.0.1:5999',
    now: clock,
  })
  night = ctl
  await manager.init({ startPolling: false })
  await night.init({ startTimer: false })
}

async function closeAll(): Promise<void> {
  await night.close()
  await manager.close()
}

const KEYS: AgentKey[] = [
  { companyId: 'alpha', departmentId: 'research', agentId: 'requirement-research' },
  { companyId: 'alpha', departmentId: 'research', agentId: 'tech-research' },
  { companyId: 'alpha', departmentId: 'development', agentId: 'developer' },
  { companyId: 'alpha', departmentId: 'verification', agentId: 'verifier' },
]

async function start(i: number): Promise<void> {
  await manager.startRun(KEYS[i] as AgentKey, { prompt: `工作 ${i}` })
  await flush()
}

async function tickAt(iso: string): Promise<void> {
  setTime(iso)
  await night.tick()
  await flush()
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'pao-night-test-'))
  setTime(DAY_2259)
  dir = new FakeDirectory()
  dir.add('alpha')
  quota = new FakeQuotaProvider({}, clock)
  sent = []
  inbox = { questions: [], gates: [] }
  n = 0
  await makeAll()
})

afterEach(async () => {
  await closeAll()
  await rm(tmp, { recursive: true, force: true })
})

describe('白天規則不變', () => {
  it('白天 5 小時剩 20% 照樣全部暫停，不自動恢復', async () => {
    expect(night.status().mode).toBe('day')
    expect(manager.quotaStatus().nightRules).toBe(false)
    await start(0)
    quota.set({ fiveHour: 20 })
    await manager.checkQuota()
    await flush()
    expect(manager.quotaStatus().paused?.windows).toEqual(['fiveHour'])
    expect(manager.getRun('r-1')).toMatchObject({ status: 'paused', pausedReason: 'quota' })
    await tickAt('2026-11-20T14:59:30.000Z')
    expect(night.status().scheduledResume).toBeNull()
    // 白天：5 小時還在 20% 以下，手動恢復 409
    await expect(manager.resumeAfterQuota('user')).rejects.toMatchObject({
      code: 'QUOTA_STILL_LOW',
    })
  })
})

describe('夜間：5 小時額度沒有 20% 暫停線', () => {
  it('22:59→23:00 換成夜間；5 小時剩 5% 照樣開始工作、不暫停', async () => {
    await tickAt(NIGHT_2300)
    expect(night.status()).toMatchObject({
      mode: 'night',
      currentNight: { start: NIGHT_2300, end: NIGHT_END },
    })
    expect(manager.quotaStatus().nightRules).toBe(true)
    quota.set({ fiveHour: 5 })
    await start(0)
    await manager.checkQuota()
    expect(manager.quotaStatus().paused).toBeNull()
    expect(manager.getRun('r-1').status).toBe('running')
  })

  it('每週額度晚上也照樣 20%：暫停，不自動恢復', async () => {
    await tickAt(NIGHT_2300)
    await start(0)
    quota.set({ weekly: 18, weeklyResetsAt: '2026-11-20T17:00:00.000Z' })
    await manager.checkQuota()
    await night.idle()
    await flush()
    expect(manager.quotaStatus().paused?.windows).toEqual(['weekly'])
    expect(manager.getRun('r-1').status).toBe('paused')
    await tickAt('2026-11-20T15:05:00.000Z')
    const st = night.status()
    expect(st.scheduledResume).toBeNull()
    expect(st.noAutoResume?.reason).toContain('每週額度')
    // 時間過了也不會自己恢復
    await tickAt('2026-11-20T20:00:00.000Z')
    expect(manager.quotaStatus().paused).not.toBeNull()
  })

  it('5 小時額度用完 → 在重置時間＋60 秒自動恢復，接著跑被中斷與排隊的工作', async () => {
    await tickAt(NIGHT_2300)
    await start(0)
    await start(1)
    // 01:00 用完，03:00（台灣）重置
    setTime('2026-11-20T17:00:00.000Z')
    quota.set({ fiveHour: 0, fiveHourResetsAt: '2026-11-20T19:00:00.000Z' })
    await manager.checkQuota()
    await night.idle()
    await flush()
    const pause = manager.quotaStatus().paused
    expect(pause?.windows).toEqual(['fiveHour'])
    expect(pause?.reason).toContain('夜間')
    expect(manager.getRun('r-1').status).toBe('paused')
    expect(night.status().scheduledResume).toMatchObject({
      at: '2026-11-20T19:01:00.000Z',
      basis: 'resetsAt',
      resetsAt: '2026-11-20T19:00:00.000Z',
    })
    // 重置後 30 秒：還沒到
    await tickAt('2026-11-20T19:00:30.000Z')
    expect(manager.quotaStatus().paused).not.toBeNull()
    // 重置後 60 秒：自動恢復
    await tickAt('2026-11-20T19:01:00.000Z')
    expect(manager.quotaStatus().paused).toBeNull()
    expect(night.status().scheduledResume).toBeNull()
    expect(manager.getRun('r-1').status).toBe('running')
    expect(manager.getRun('r-1').attempt).toBe(2)
    expect(manager.getRun('r-2').status).toBe('running')
    expect(events.filter((e) => e.type === 'quota.resumed')).toHaveLength(1)
  })

  it('重置時間在夜間結束（09:00）之後：不自動恢復', async () => {
    await tickAt(NIGHT_2300)
    setTime('2026-11-21T00:30:00.000Z') // 08:30
    quota.set({ fiveHour: 0, fiveHourResetsAt: '2026-11-21T01:00:00.000Z' }) // 09:00 重置
    await manager.checkQuota()
    await night.idle()
    await tickAt('2026-11-21T00:31:00.000Z')
    expect(night.status().scheduledResume).toBeNull()
    expect(night.status().noAutoResume?.reason).toContain('夜間結束之後')
  })

  it('不知道重置時間：15 分鐘後試；還是用完就再等 15 分鐘', async () => {
    await tickAt(NIGHT_2300)
    setTime('2026-11-20T16:00:00.000Z')
    quota.set({ fiveHour: 0 })
    await manager.checkQuota()
    await night.idle()
    expect(night.status().scheduledResume).toMatchObject({
      at: '2026-11-20T16:15:00.000Z',
      basis: 'unknown',
    })
    await tickAt('2026-11-20T16:15:00.000Z')
    expect(manager.quotaStatus().paused).not.toBeNull()
    expect(night.status().scheduledResume).toMatchObject({
      at: '2026-11-20T16:30:00.000Z',
      basis: 'retry',
    })
    quota.set({ fiveHour: 100 })
    await tickAt('2026-11-20T16:30:00.000Z')
    expect(manager.quotaStatus().paused).toBeNull()
  })

  it('白天因 5 小時剩 ≤ 20% 暫停、到了 23:00：夜間規則下額度夠用就自動恢復', async () => {
    await start(0)
    quota.set({ fiveHour: 15 })
    await manager.checkQuota()
    expect(manager.quotaStatus().paused).not.toBeNull()
    await tickAt(NIGHT_2300)
    expect(manager.quotaStatus().paused).toBeNull()
    expect(manager.getRun('r-1').status).toBe('running')
  })
})

describe('手動恢復與 409（依白天／夜間規則）', () => {
  it('夜間：5 小時剩 10% 可以手動恢復（白天不行）；用完（0%）不行；手動恢復會取消排好的自動恢復', async () => {
    await tickAt(NIGHT_2300)
    setTime('2026-11-20T16:00:00.000Z')
    quota.set({ fiveHour: 0, fiveHourResetsAt: '2026-11-20T18:00:00.000Z' })
    await manager.checkQuota()
    await night.idle()
    expect(night.status().scheduledResume).not.toBeNull()
    const err = await manager.resumeAfterQuota('user').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ServiceError)
    expect(err).toMatchObject({ code: 'QUOTA_STILL_LOW' })
    expect((err as Error).message).toContain('5 小時額度已經用完')
    quota.set({ fiveHour: 10 })
    await manager.resumeAfterQuota('user')
    await night.idle()
    expect(manager.quotaStatus().paused).toBeNull()
    expect(night.status().scheduledResume).toBeNull()
  })
})

describe('09:00 夜間結束', () => {
  it('取消還沒到的自動恢復、照白天規則、送一份晨報（只送一次）', async () => {
    await tickAt(NIGHT_2300)
    await start(0)
    launcher.handle('r-1').finish('ok')
    await flush()
    setTime('2026-11-21T00:40:00.000Z') // 08:40 用完，08:59 重置
    quota.set({ fiveHour: 0, fiveHourResetsAt: '2026-11-21T00:59:30.000Z' })
    await manager.checkQuota()
    await night.idle()
    // 重置＋60 秒 = 09:00:30，已經在夜間結束之後 → 不排
    expect(night.status().noAutoResume).not.toBeNull()
    await closeAll()
    // 換一個：08:50 重置 → 排在 08:51
    await rm(join(tmp, 'data'), { recursive: true, force: true })
    setTime(NIGHT_2300)
    quota = new FakeQuotaProvider({}, clock)
    await makeAll()
    await tickAt('2026-11-21T00:30:00.000Z')
    quota.set({ fiveHour: 0, fiveHourResetsAt: '2026-11-21T00:50:00.000Z' })
    await manager.checkQuota()
    await night.idle()
    expect(night.status().scheduledResume?.at).toBe('2026-11-21T00:51:00.000Z')
    // 但假額度到 08:51 還是 0（模擬重置延後）：恢復失敗後排在 09:06 → 過了夜間結束，不排
    quota.set({ fiveHourResetsAt: null })
    await tickAt('2026-11-21T00:51:00.000Z')
    expect(night.status().scheduledResume).toBeNull()
    expect(night.status().noAutoResume).not.toBeNull()
    await tickAt(NIGHT_END)
    expect(night.status().mode).toBe('day')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('晨報')
    const reports = night.reports()
    expect(reports).toHaveLength(1)
    expect(reports[0]?.telegram.status).toBe('sent')
    // 再檢查一次不會再送
    await tickAt('2026-11-21T01:05:00.000Z')
    expect(sent).toHaveLength(1)
  })

  it('09:00 時還排著自動恢復：取消，晨報寫出來', async () => {
    await tickAt(NIGHT_2300)
    setTime('2026-11-21T00:30:00.000Z')
    quota.set({ fiveHour: 0, fiveHourResetsAt: '2026-11-21T00:58:00.000Z' })
    await manager.checkQuota()
    await night.idle()
    expect(night.status().scheduledResume?.at).toBe('2026-11-21T00:59:00.000Z')
    // 時鐘直接跳到 09:00（例如平台在那段時間很忙或剛好沒檢查）
    await tickAt(NIGHT_END)
    expect(night.status().scheduledResume).toBeNull()
    const r = night.reports()[0]
    expect(r?.events.map((e) => e.kind)).toContain('auto-resume-cancelled')
    expect(manager.quotaStatus().paused).not.toBeNull()
  })

  it('09:00 時 5 小時剩 15%：夜間開始的工作先跑完，不開始新工作，跑完才暫停', async () => {
    await tickAt(NIGHT_2300)
    quota.set({ fiveHour: 15 })
    setTime('2026-11-21T00:50:00.000Z')
    await start(0)
    expect(manager.getRun('r-1').status).toBe('running')
    await tickAt(NIGHT_END)
    // 白天規則：剩 15% ≤ 20%，但 r-1 是夜間開始的 → 先不暫停、不中斷
    expect(manager.quotaStatus().paused).toBeNull()
    expect(manager.getRun('r-1').status).toBe('running')
    await start(1)
    expect(manager.getRun('r-2').status).toBe('queued')
    launcher.handle('r-1').finish('ok')
    await flush()
    await manager.checkQuota()
    await flush()
    expect(manager.getRun('r-1').status).toBe('succeeded')
    const pause = manager.quotaStatus().paused
    expect(pause?.windows).toEqual(['fiveHour'])
    expect(pause?.interruptedRunIds).toEqual([])
    expect(manager.getRun('r-2').status).toBe('queued')
  })
})

describe('晚上的通知排著，晨報一起送', () => {
  it('問題排著不送，晨報列出等你處理的事與連結', async () => {
    await tickAt(NIGHT_2300)
    expect(night.deferNotifications()).toBe(true)
    const q = {
      id: 'q-1',
      caseId: 'case-1',
      companyId: 'alpha',
      kind: 'requirement',
      askedBy: { departmentId: 'research', agentId: null },
      via: null,
      text: '這個功能給誰用？',
      status: 'open',
      answer: null,
      stepId: null,
      workItemId: null,
      note: null,
      choices: [],
      choice: null,
      createdAt: '2026-11-20T16:00:00.000Z',
      answeredAt: null,
      lastReminderAt: null,
      reminderCount: 0,
    } as unknown as CaseQuestion
    setTime('2026-11-20T16:00:00.000Z')
    bus.publish({ type: 'question.opened', question: q })
    inbox = { questions: [{ ...q, companyName: '公司 alpha', caseTitle: '記帳' }], gates: [] }
    expect(night.status().queuedCount).toBe(1)
    await start(0)
    launcher.handle('r-1').finish('failed')
    await flush()
    await tickAt(NIGHT_END)
    expect(night.deferNotifications()).toBe(false)
    const r = night.reports()[0]
    expect(r?.queued.map((x) => x.kind)).toEqual(['question'])
    expect(r?.waiting).toEqual([
      expect.objectContaining({
        kind: 'question',
        id: 'q-1',
        url: 'http://127.0.0.1:5999/cases?company=alpha&case=case-1',
      }),
    ])
    expect(r?.runs).toMatchObject({ total: 1, failed: 1 })
    expect(r?.errors).toHaveLength(1)
    expect(r?.text).toContain('這個功能給誰用？')
    expect(r?.text).toContain('等你處理（1）')
    expect(night.status().queuedCount).toBe(0)
  })
})

describe('重新啟動', () => {
  it('排好的自動恢復存檔，重開後照樣在那個時間恢復', async () => {
    await tickAt(NIGHT_2300)
    await start(0)
    setTime('2026-11-20T17:00:00.000Z')
    quota.set({ fiveHour: 0, fiveHourResetsAt: '2026-11-20T19:00:00.000Z' })
    await manager.checkQuota()
    await night.idle()
    expect(night.status().scheduledResume?.at).toBe('2026-11-20T19:01:00.000Z')
    const saved = JSON.parse(await readFile(night.file, 'utf8')) as {
      scheduledResume: { at: string }
    }
    expect(saved.scheduledResume.at).toBe('2026-11-20T19:01:00.000Z')
    await closeAll()
    // 重開（同一個資料目錄、同一個假額度）
    setTime('2026-11-20T18:00:00.000Z')
    await makeAll()
    expect(night.status().scheduledResume?.at).toBe('2026-11-20T19:01:00.000Z')
    expect(manager.quotaStatus().paused).not.toBeNull()
    await tickAt('2026-11-20T19:01:00.000Z')
    expect(manager.quotaStatus().paused).toBeNull()
    expect(manager.getRun('r-1').status).toBe('running')
  })

  it('平台在 09:00 關著，之後重開：補送晨報（一次）', async () => {
    await tickAt(NIGHT_2300)
    await closeAll()
    setTime('2026-11-21T02:00:00.000Z') // 10:00
    await makeAll()
    expect(night.reports()).toHaveLength(1)
    expect(sent).toHaveLength(1)
    await closeAll()
    await makeAll()
    expect(sent).toHaveLength(1)
  })
})
