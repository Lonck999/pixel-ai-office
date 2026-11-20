import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentKey, AgentRun, CriticalAlert, PlatformEvent } from '@pixel-ai-office/shared'
import { AgentRunManager } from '../agents/agentRunManager.ts'
import type { RunFailureInfo } from '../agents/agentRunManager.ts'
import { EventBus } from '../agents/eventBus.ts'
import { FakeQuotaProvider } from '../agents/quota.ts'
import { RuntimeStore } from '../agents/runtimeStore.ts'
import type { LaunchSpec, RunnerHandle } from '../agents/runnerLauncher.ts'
import type { NightModeSettings } from '../config.ts'
import { NightModeController } from '../nightMode/controller.ts'
import {
  CriticalAlertMonitor,
  formatCriticalAlert,
  looksLikeContainerDown,
} from '../nightMode/criticalAlerts.ts'
import type { PauseCompanyResult } from '../nightMode/criticalAlerts.ts'
import { buildMorningReport } from '../nightMode/report.ts'
import { FakeDirectory, FakeLauncher, flush } from './fakeAgents.ts'

/**
 * 重大失敗通知（docs/12「重大失敗通知」）：偵測、去重、白天／夜間怎麼送，以及晨報的時區。
 * 假時鐘、假 runner、假 Telegram（只記下送了什麼），不呼叫 Claude、不連 Telegram。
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

const DAY_1400 = '2026-11-20T06:00:00.000Z'
const NIGHT_0100 = '2026-11-20T17:00:00.000Z'
const MIN = 60_000

function fakeRun(id: string, companyId = 'alpha'): AgentRun {
  return {
    id,
    companyId,
    departmentId: 'development',
    agentId: 'developer',
    prompt: 'x',
    mode: 'fake',
    fake: null,
    claude: null,
    workdir: null,
    status: 'failed',
    seq: 1,
    attempt: 1,
    pausedReason: null,
    createdAt: DAY_1400,
    startedAt: DAY_1400,
    finishedAt: DAY_1400,
    outcome: 'failed',
    summary: null,
    question: null,
    error: '失敗',
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    eventCount: 0,
  }
}

const REPORTED: RunFailureInfo = { cause: 'reported', exitCode: 0, detail: '測試沒過' }
const CRASH: RunFailureInfo = { cause: 'crash', exitCode: 1, detail: 'runner 結束了但沒有回報結果' }

describe('CriticalAlertMonitor：偵測、去重、白天／夜間', () => {
  let t: number
  let night: boolean
  let sent: string[]
  let alerts: CriticalAlert[]
  let paused: string[]
  let senderOn: boolean
  let bus: EventBus

  function monitor(mode: 'on' | 'morning' = 'on'): CriticalAlertMonitor {
    return new CriticalAlertMonitor({
      settings: { mode },
      bus,
      isNight: () => night,
      sender: () =>
        senderOn
          ? {
              sendCriticalAlert: async (text: string) => {
                sent.push(text)
                return { ok: true, error: null }
              },
            }
          : null,
      pauseCompany: async (id): Promise<PauseCompanyResult> => {
        if (paused.includes(id)) return 'already'
        paused.push(id)
        return 'paused'
      },
      companyName: (id) => `公司 ${id}`,
      timeZone: 'Asia/Taipei',
      webBaseUrl: 'http://127.0.0.1:5999',
      now: () => new Date(t),
    })
  }

  beforeEach(() => {
    t = Date.parse(DAY_1400)
    night = false
    sent = []
    alerts = []
    paused = []
    senderOn = true
    bus = new EventBus()
    bus.subscribe((m) => {
      if (m.event.type === 'alert.critical') alerts.push(m.event.alert)
    })
  })

  it('看得出容器掛了的錯誤訊息', () => {
    expect(
      looksLikeContainerDown(
        'runner 結束了但沒有回報結果（結束代碼 1）：Error response from daemon: container abc is not running',
      ),
    ).toBe(true)
    expect(looksLikeContainerDown('Error: No such container: pao-company-alpha')).toBe(true)
    expect(looksLikeContainerDown('Cannot connect to the Docker daemon at unix:///x')).toBe(true)
    expect(looksLikeContainerDown('spawn docker ENOENT')).toBe(true)
    expect(looksLikeContainerDown('測試沒過')).toBe(false)
  })

  it('runner 啟動不了 → 容器掛了：馬上通知、暫停那家公司，訊息有原因與平台做了什麼', async () => {
    const m = monitor()
    m.runFailed(fakeRun('r-1'), { cause: 'launch', exitCode: null, detail: '無法啟動 runner：x' })
    await m.idle()
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({
      kind: 'container-down',
      companyId: 'alpha',
      companyName: '公司 alpha',
      runIds: ['r-1'],
      night: false,
      delivery: 'telegram',
    })
    expect(alerts[0]?.action).toContain('已暫停這家公司')
    expect(paused).toEqual(['alpha'])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('🚨 重大失敗：公司容器掛了或連不到（公司 alpha）')
    expect(sent[0]).toContain('原因：')
    expect(sent[0]).toContain('平台處理：已暫停這家公司')
    expect(sent[0]).toContain('時間：11/20 14:00（台灣時間）')
  })

  it('docker exec 回「容器沒在跑」也算容器掛了', async () => {
    const m = monitor()
    m.runFailed(fakeRun('r-1'), {
      cause: 'crash',
      exitCode: 1,
      detail: 'Error response from daemon: container pao-company-alpha is not running',
    })
    await m.idle()
    expect(alerts.map((a) => a.kind)).toEqual(['container-down'])
  })

  it('同一家公司 30 分鐘內連續失敗 3 次 → 一直失敗；3 次都是 runner 沒回報結果 → runner 一直當掉', async () => {
    const m = monitor()
    m.runFailed(fakeRun('r-1'), REPORTED)
    t += 5 * MIN
    m.runFailed(fakeRun('r-2'), CRASH)
    await m.idle()
    expect(alerts).toHaveLength(0)
    t += 5 * MIN
    m.runFailed(fakeRun('r-3'), REPORTED)
    await m.idle()
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({ kind: 'repeated-failures', runIds: ['r-1', 'r-2', 'r-3'] })
    expect(alerts[0]?.reason).toContain('10 分鐘內連續失敗 3 次')
    expect(paused).toEqual(['alpha'])

    // 換一家公司：3 次都是當掉
    m.runFailed(fakeRun('r-4', 'beta'), CRASH)
    m.runFailed(fakeRun('r-5', 'beta'), CRASH)
    m.runFailed(fakeRun('r-6', 'beta'), CRASH)
    await m.idle()
    expect(alerts[1]).toMatchObject({ kind: 'runner-crash-loop', companyId: 'beta' })
  })

  it('中間有成功、或間隔超過 30 分鐘就重新算；不同公司分開算', async () => {
    const m = monitor()
    m.runFailed(fakeRun('r-1'), REPORTED)
    m.runFailed(fakeRun('r-2'), REPORTED)
    m.runSucceeded({ ...fakeRun('r-3'), status: 'succeeded' })
    m.runFailed(fakeRun('r-4'), REPORTED)
    m.runFailed(fakeRun('r-5', 'beta'), REPORTED)
    m.runFailed(fakeRun('r-6'), REPORTED)
    t += 31 * MIN
    m.runFailed(fakeRun('r-7'), REPORTED)
    m.runFailed(fakeRun('r-8'), REPORTED)
    await m.idle()
    expect(alerts).toHaveLength(0)
    m.runFailed(fakeRun('r-9'), REPORTED)
    await m.idle()
    expect(alerts.map((a) => a.runIds)).toEqual([['r-7', 'r-8', 'r-9']])
  })

  it('夜間：同一家公司同一種 60 分鐘最多送一次（其餘照樣記下、網頁看得到）；別家公司、別種照送', async () => {
    night = true
    t = Date.parse(NIGHT_0100)
    const m = monitor()
    const down: RunFailureInfo = { cause: 'launch', exitCode: null, detail: '無法啟動 runner' }
    m.runFailed(fakeRun('r-1'), down)
    t += 20 * MIN
    m.runFailed(fakeRun('r-2'), down)
    m.runFailed(fakeRun('r-3', 'beta'), down)
    m.persistFailed('agent 狀態檔', new Error('ENOSPC: no space left on device'))
    t += 41 * MIN
    m.runFailed(fakeRun('r-4'), down)
    await m.idle()
    expect(alerts.map((a) => [a.companyId, a.kind, a.delivery])).toEqual([
      ['alpha', 'container-down', 'telegram'],
      ['alpha', 'container-down', 'deduped'],
      ['beta', 'container-down', 'telegram'],
      [null, 'persist-failed', 'telegram'],
      ['alpha', 'container-down', 'telegram'],
    ])
    expect(sent).toHaveLength(4)
    expect(sent[0]).toContain('夜間：同一家公司同一種問題 60 分鐘內只通知一次')
    expect(alerts.every((a) => a.night)).toBe(true)
    // 第二次已經暫停過了
    expect(alerts[1]?.action).toContain('本來就已暫停')
    expect(alerts[3]?.action).toContain('平台繼續跑')
  })

  it('白天：馬上送，同一家公司同一種 10 分鐘內只送一次（避免洗版）', async () => {
    const m = monitor()
    const down: RunFailureInfo = { cause: 'launch', exitCode: null, detail: '無法啟動 runner' }
    m.runFailed(fakeRun('r-1'), down)
    t += 5 * MIN
    m.runFailed(fakeRun('r-2'), down)
    t += 6 * MIN
    m.runFailed(fakeRun('r-3'), down)
    await m.idle()
    expect(alerts.map((a) => a.delivery)).toEqual(['telegram', 'deduped', 'telegram'])
    expect(sent).toHaveLength(2)
  })

  it('PAO_CRITICAL_ALERTS=morning：不送 Telegram（只寫晨報、網頁照樣看得到）；Telegram 沒開：telegram-off', async () => {
    night = true
    const m = monitor('morning')
    m.runFailed(fakeRun('r-1'), { cause: 'launch', exitCode: null, detail: 'x' })
    await m.idle()
    expect(alerts[0]?.delivery).toBe('morning-only')
    expect(sent).toHaveLength(0)
    // 偵測與處理照做（暫停公司）
    expect(paused).toEqual(['alpha'])

    senderOn = false
    const m2 = monitor('on')
    m2.runFailed(fakeRun('r-2', 'beta'), { cause: 'launch', exitCode: null, detail: 'x' })
    await m2.idle()
    expect(alerts[1]?.delivery).toBe('telegram-off')
  })

  it('存檔一直失敗：去重時間內只處理一次（記錄通知本身也要存檔，不會無限循環）', async () => {
    const m = monitor()
    for (let i = 0; i < 5; i++) m.persistFailed('夜間模式存檔', new Error('EACCES'))
    await m.idle()
    expect(alerts).toHaveLength(1)
    expect(alerts[0]?.reason).toContain('寫不進夜間模式存檔：EACCES')
  })

  it('Telegram 訊息用設定的時區', () => {
    const text = formatCriticalAlert(
      {
        id: 'al-1',
        at: NIGHT_0100,
        kind: 'persist-failed',
        companyId: null,
        companyName: null,
        reason: '寫不進',
        action: '平台繼續跑',
        runIds: [],
        night: true,
        delivery: 'telegram',
      },
      'Asia/Tokyo',
      'http://x',
    )
    expect(text).toContain('時間：11/21 02:00（Asia/Tokyo 時間）')
    expect(text).toContain('http://x/agents')
  })
})

/* ───────── 跟 agent 執行層、夜間模式接起來 ───────── */

/** 可以設定「這家公司的容器掛了」的假 launcher */
class FlakyLauncher extends FakeLauncher {
  down = new Set<string>()

  override launch(spec: LaunchSpec): RunnerHandle {
    if (this.down.has(spec.companyId)) {
      throw new Error(`容器 ${spec.containerName} 沒在跑`)
    }
    return super.launch(spec)
  }
}

describe('夜間：容器掛了 → 馬上通知、暫停公司、寫進晨報的錯誤', () => {
  let tmp: string
  let t: number
  const clock = (): Date => new Date(t)
  let dir: FakeDirectory
  let launcher: FlakyLauncher
  let bus: EventBus
  let events: PlatformEvent[]
  let manager: AgentRunManager
  let night: NightModeController
  let monitor: CriticalAlertMonitor
  let quota: FakeQuotaProvider
  let alertTexts: string[]
  let reports: string[]
  let n: number

  const KEYS: AgentKey[] = [
    { companyId: 'alpha', departmentId: 'development', agentId: 'developer' },
    { companyId: 'alpha', departmentId: 'verification', agentId: 'verifier' },
    { companyId: 'beta', departmentId: 'development', agentId: 'developer' },
  ]

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'pao-alert-test-'))
    t = Date.parse('2026-11-20T14:59:00.000Z')
    dir = new FakeDirectory()
    dir.add('alpha')
    dir.add('beta')
    launcher = new FlakyLauncher()
    quota = new FakeQuotaProvider({}, clock)
    bus = new EventBus()
    events = []
    bus.subscribe((m) => events.push(m.event))
    alertTexts = []
    reports = []
    n = 0
    let ctl: NightModeController | null = null
    let mon: CriticalAlertMonitor | null = null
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
        timeZone: 'Asia/Tokyo',
      },
      now: clock,
      newRunId: () => `r-${++n}`,
      nightRules: () => ctl?.nightRulesActive() ?? false,
      failures: {
        runFailed: (run, info) => mon?.runFailed(run, info),
        runSucceeded: (run) => mon?.runSucceeded(run),
        persistFailed: (what, err) => mon?.persistFailed(what, err),
      },
    })
    const sender = {
      sendMorningReport: async (text: string) => {
        reports.push(text)
        return { ok: true, error: null }
      },
      sendCriticalAlert: async (text: string) => {
        alertTexts.push(text)
        return { ok: true, error: null }
      },
    }
    ctl = new NightModeController({
      settings: { ...NIGHT, timeZone: 'Asia/Tokyo' },
      pauseAtPercent: 20,
      manager,
      bus,
      dataDir: join(tmp, 'data'),
      flow: { allCases: () => [], inbox: async () => ({ questions: [], gates: [] }) },
      sender: () => sender,
      companyName: (id) => `公司 ${id}`,
      webBaseUrl: 'http://127.0.0.1:5999',
      now: clock,
    })
    night = ctl
    mon = new CriticalAlertMonitor({
      bus,
      isNight: () => ctl?.isNightNow() ?? false,
      sender: () => sender,
      pauseCompany: async (id) => {
        const c = dir.companies.get(id)
        if (!c || c.status !== 'active') return 'already'
        c.status = 'paused'
        await manager.pauseCompany(id)
        return 'paused'
      },
      companyName: (id) => `公司 ${id}`,
      timeZone: 'Asia/Tokyo',
      webBaseUrl: 'http://127.0.0.1:5999',
      now: clock,
    })
    monitor = mon
    await manager.init({ startPolling: false })
    await night.init({ startTimer: false })
  })

  afterEach(async () => {
    await night.close()
    await manager.close()
    await rm(tmp, { recursive: true, force: true })
  })

  async function settle(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      await flush()
      await monitor.idle()
      await night.idle()
    }
  }

  it('夜間 alpha 容器掛了：Telegram 馬上一則（不排到晨報）、alpha 暫停、beta 照跑；晨報的錯誤列出重大失敗，時間用 PAO_NIGHT_TZ', async () => {
    // 東京 23:00 = 14:00Z；14:59Z 已經是東京的夜間
    expect(night.status().mode).toBe('night')
    t = Date.parse('2026-11-20T17:00:00.000Z')
    launcher.down.add('alpha')
    await manager.startRun(KEYS[0] as AgentKey, { prompt: '工作 0' })
    await settle()
    await manager.startRun(KEYS[2] as AgentKey, { prompt: '工作 2' })
    await settle()
    // alpha 已暫停：之後派給 alpha 的工作排著，不會一直失敗
    await manager.startRun(KEYS[1] as AgentKey, { prompt: '工作 1' })
    await settle()

    const alerts = events.flatMap((e) => (e.type === 'alert.critical' ? [e.alert] : []))
    expect(alerts.map((a) => [a.companyId, a.kind, a.delivery])).toEqual([
      ['alpha', 'container-down', 'telegram'],
    ])
    expect(manager.getRun('r-1').status).toBe('failed')
    expect(manager.getRun('r-3').status).toBe('queued')
    expect(alertTexts).toHaveLength(1)
    expect(alertTexts[0]).toContain('時間：11/21 02:00（Asia/Tokyo 時間）')
    expect(dir.companies.get('alpha')?.status).toBe('paused')
    // beta 照常跑
    expect(manager.getRun('r-2').status).toBe('running')
    launcher.handle('r-2').finish('ok')
    await settle()
    // 網頁：狀態裡有最近的重大失敗
    expect(night.status().criticalAlerts?.map((a) => a.kind)).toEqual(['container-down'])

    // 09:00（東京）= 00:00Z
    t = Date.parse('2026-11-21T00:00:05.000Z')
    await night.tick()
    await settle()
    const report = night.reports()[0]
    expect(report?.timeZone).toBe('Asia/Tokyo')
    expect(report?.alerts).toHaveLength(1)
    expect(reports).toHaveLength(1)
    const text = reports[0] ?? ''
    expect(text).toContain('☀️ 晨報：11/20 23:00～11/21 09:00（Asia/Tokyo 時間）')
    expect(text).toContain('錯誤（重大失敗 1、失敗的工作 1）：')
    expect(text).toContain('🚨 11/21 02:00 重大失敗｜公司容器掛了或連不到（公司 alpha）')
    expect(text).toContain('平台處理：已暫停這家公司')
    expect(text).toContain('當下已送 Telegram')
    expect(text).not.toContain('台灣時間')
    // 網頁的最近清單還在（24 小時內）
    expect(night.status().criticalAlerts).toHaveLength(1)
  })

  it('換時段、排好自動恢復時發 night_mode.updated（畫面不用等輪詢）；暫停原因與晨報的時間用 PAO_NIGHT_TZ', async () => {
    const updates = () =>
      events
        .flatMap((e) => (e.type === 'night_mode.updated' ? [e] : []))
        .map((e) => `${e.mode}:${e.scheduledResumeAt ?? '-'}`)
    // 一開始（東京夜間）發一次
    expect(updates()).toEqual(['night:-'])
    // 東京 02:00 5 小時額度用完、03:00 重置 → 排在 03:01 自動恢復
    t = Date.parse('2026-11-20T17:00:00.000Z')
    quota.set({ fiveHour: 0, fiveHourResetsAt: '2026-11-20T18:00:00.000Z' })
    await manager.checkQuota()
    await settle()
    await night.tick()
    await settle()
    expect(manager.quotaStatus().paused?.reason).toContain(
      '5 小時額度 11/21 03:00（Asia/Tokyo 時間）重置',
    )
    expect(updates()).toEqual(['night:-', 'night:2026-11-20T18:01:00.000Z'])
    // 自動恢復後排程清掉
    t = Date.parse('2026-11-20T18:01:05.000Z')
    await night.tick()
    await settle()
    expect(updates().at(-1)).toBe('night:-')
    t = Date.parse('2026-11-21T00:00:05.000Z')
    await night.tick()
    await settle()
    expect(updates().at(-1)).toBe('day:-')
    const n0 = updates().length
    await night.tick()
    await settle()
    expect(updates()).toHaveLength(n0)
    const text = night.reports()[0]?.text ?? ''
    expect(text).toContain('排好自動恢復：11/21 03:01（5 小時額度 11/21 03:00 重置，重置後 60 秒）')
    expect(text).not.toContain('台灣時間')
  })
})

describe('AgentRunManager 回報給重大失敗偵測', () => {
  it('啟動失敗＝launch、runner 沒回報就結束＝crash、回報失敗＝reported、成功、存檔失敗', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'pao-alert-mgr-'))
    const seen: string[] = []
    class BrokenStore extends RuntimeStore {
      broken = false
      override save(state: Parameters<RuntimeStore['save']>[0]): Promise<void> {
        if (this.broken) return Promise.reject(new Error('EACCES: permission denied'))
        return super.save(state)
      }
    }
    const store = new BrokenStore(join(tmp, 'data'))
    const dir = new FakeDirectory()
    dir.add('alpha')
    const launcher = new FlakyLauncher()
    let n = 0
    const manager = new AgentRunManager({
      directory: dir,
      launcher,
      quota: new FakeQuotaProvider({}),
      store,
      bus: new EventBus(),
      settings: {
        maxConcurrent: 3,
        quotaPausePercent: 20,
        quotaPollMs: 60_000,
        cancelGraceMs: 200,
        defaultMode: 'fake',
        auth: 'none',
        containerWorkspace: '/workspace',
      },
      newRunId: () => `r-${++n}`,
      failures: {
        runFailed: (run, info) => seen.push(`${run.id}:${info.cause}:${info.detail}`),
        runSucceeded: (run) => seen.push(`${run.id}:ok`),
        persistFailed: (what, err) => seen.push(`persist:${what}:${String(err)}`),
      },
    })
    try {
      await manager.init({ startPolling: false })
      const key = (agentId: string, departmentId = 'development'): AgentKey => ({
        companyId: 'alpha',
        departmentId,
        agentId,
      })
      await manager.startRun(key('developer'), { prompt: 'a' })
      await flush()
      launcher.handle('r-1').finish('ok')
      await flush()
      await manager.startRun(key('verifier', 'verification'), { prompt: 'b' })
      await flush()
      launcher.handle('r-2').finish('failed')
      await flush()
      await manager.startRun(key('developer'), { prompt: 'c' })
      await flush()
      launcher.handle('r-3').stderr('Error response from daemon: container x is not running\n')
      launcher.handle('r-3').exit(1)
      await flush()
      launcher.down.add('alpha')
      await manager.startRun(key('verifier', 'verification'), { prompt: 'd' })
      await flush()
      store.broken = true
      await manager.startRun(key('developer'), { prompt: 'e' })
      await flush()
      await manager.flushWrites()
      expect(seen[0]).toBe('r-1:ok')
      expect(seen[1]).toBe('r-2:reported:結果 failed')
      expect(seen[2]).toMatch(/^r-3:crash:runner 結束了但沒有回報結果.*is not running/)
      expect(seen[3]).toMatch(/^r-4:launch:無法啟動 runner：容器 pao-company-alpha 沒在跑/)
      expect(seen.some((s) => s.startsWith('persist:agent 狀態檔') && s.includes('EACCES'))).toBe(
        true,
      )
    } finally {
      store.broken = false
      await manager.close()
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('晨報時區（PAO_NIGHT_TZ）', () => {
  it('晨報全文的時間用設定的時區；舊的晨報（沒有時區）當成台灣時間', () => {
    const base = {
      id: 'mr-1',
      night: { start: '2026-11-20T15:00:00.000Z', end: '2026-11-21T01:00:00.000Z' },
      now: new Date('2026-11-21T01:00:00.000Z'),
      runs: [],
      cases: [],
      inbox: null,
      events: [
        {
          at: '2026-11-20T19:01:00.000Z',
          kind: 'auto-resumed' as const,
          text: '夜間自動恢復',
        },
      ],
      queued: [],
      companyName: () => null,
      webBaseUrl: 'http://x',
      telegram: { status: 'disabled' as const, error: null },
    }
    const utc = buildMorningReport({ ...base, timeZone: 'UTC' })
    expect(utc.timeZone).toBe('UTC')
    expect(utc.text).toContain('☀️ 晨報：11/20 15:00～11/21 01:00（UTC 時間）')
    expect(utc.text).toContain('・11/20 19:01 夜間自動恢復')
    const ny = buildMorningReport({ ...base, timeZone: 'America/New_York' })
    expect(ny.text).toContain('☀️ 晨報：11/20 10:00～11/20 20:00（America/New_York 時間）')
    const tw = buildMorningReport(base)
    expect(tw.timeZone).toBe('Asia/Taipei')
    expect(tw.text).toContain('☀️ 晨報：11/20 23:00～11/21 09:00（台灣時間）')
  })
})
