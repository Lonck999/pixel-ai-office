import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'

/**
 * 測試用：故意製造狀況（docs/22_故意製造狀況的實跑紀錄.md）。
 *
 * 真的 Claude 跑得太順，有四條路一直走不到：合併衝突、退件 3 次的升級、整體驗收不過、5 小時額度用完。
 * 這個檔案讓試跑的人在「測試環境」故意製造這四種狀況，後面的處理全部是平台原本的流程、真的 agent。
 *
 * - 預設關閉。只有啟動時的環境變數 PAO_TEST_FAULTS 可以開（JSON 字串，或一個 JSON 檔的路徑）；
 *   沒有任何 API、畫面、公司設定可以開或改它。NODE_ENV=production 時設了會啟動失敗（config.ts）
 * - 開著的時候：啟動時印很醒目的警告；每次注入都記在後端紀錄、狀態檔，動到案件的也記在案件時間軸
 *   （type 是 test-fault.*、文字以「【測試注入】」開頭），退件原因、驗收證據、暫停原因、commit 訊息也都標「測試注入」
 * - 沒開的時候：agent 執行層與流程引擎拿到的是 null，所有掛點都是 `this.o.faults?.…`，不會多做任何事
 */

export const TEST_FAULT_MARK = '【測試注入】'

const text = z.string().trim().min(1).max(2000)

export const testFaultsConfigSchema = z
  .object({
    /** (A) 合併衝突：這個工作項目審查前，平台先在 main 上改同一段（一個標明是注入的 commit） */
    conflict: z
      .object({
        /** 工作項目的 id（例如 wi-2），或標題裡的一段文字 */
        workItem: text,
        /** 要改哪個檔案（不寫 = 平台從這個工作分支改過的程式檔裡挑第一個） */
        file: text.optional(),
        /** main 那邊加的那一行（不寫 = 一行標明是注入的註解） */
        line: text.optional(),
      })
      .strict()
      .optional(),
    /** (B) 強制退件：這個工作項目接下來 count 次「通過」的驗證結果都當成退件（agent 照樣真的跑） */
    rejects: z
      .object({
        workItem: text,
        count: z.number().int().min(1).max(10),
        reason: text,
        /** 哪個部門交的通過要改成退件（預設驗證；不能是負責合併的部門：它交通過時已經合併了） */
        departmentId: text.optional(),
      })
      .strict()
      .optional(),
    /** (C) 整體驗收：第 1 輪第一份報告的一項驗收條件改成不過 */
    acceptance: z
      .object({
        /** 哪一項（不寫或找不到 = 報告裡的第一項） */
        criterionId: text.optional(),
        reason: text,
        /** 交給哪個角色修（不寫 = 報告原本寫的，或這個案件第一個可以修的角色） */
        fixRole: text.optional(),
        fixHint: text.optional(),
      })
      .strict()
      .optional(),
    /** (D) 額度：第 afterRuns 件（含）之後的第一件工作開始 delaySec 秒後，注入一筆 5 小時額度 rejected */
    quota: z
      .object({
        afterRuns: z.number().int().min(1).max(10_000),
        /** 重置時間 = 注入當下 + 幾分鐘 */
        resetInMinutes: z.number().min(0.1).max(600),
        /** 只在這個部門的工作上觸發（不寫 = 任何部門） */
        departmentId: text.optional(),
        /** 工作開始後幾秒注入（預設 20：讓它真的做到一半被中斷） */
        delaySec: z.number().min(0).max(3600).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
export type TestFaultsConfig = z.infer<typeof testFaultsConfigSchema>

const stateSchema = z.object({
  schemaVersion: z.literal(1),
  conflict: z.record(
    z.string(),
    z.object({ at: z.string(), commit: z.string(), file: z.string() }),
  ),
  rejects: z.record(z.string(), z.number().int().min(0)),
  acceptance: z.object({ at: z.string(), criterionId: z.string() }).nullable(),
  quota: z.object({ at: z.string(), runId: z.string(), resetsAt: z.number() }).nullable(),
  log: z.array(z.object({ at: z.string(), kind: z.string(), detail: z.string() })),
})
type TestFaultsState = z.infer<typeof stateSchema>

const emptyState = (): TestFaultsState => ({
  schemaVersion: 1,
  conflict: {},
  rejects: {},
  acceptance: null,
  quota: null,
  log: [],
})

export type TestFaultsSource = { kind: 'inline'; json: string } | { kind: 'file'; path: string }

export interface TestFaultsOptions {
  source: TestFaultsSource
  /** 記「哪些已經注入過」的檔案（平台重新啟動後不會重複注入）；不給 = 只記在記憶體 */
  stateFile?: string | null
  now?: () => Date
  log?: (level: 'warn' | 'error', message: string) => void
}

/** PAO_TEST_FAULTS 的值：`{` 開頭當 JSON，其他當檔案路徑 */
export function testFaultsSourceOf(value: string): TestFaultsSource {
  const v = value.trim()
  return v.startsWith('{') ? { kind: 'inline', json: v } : { kind: 'file', path: v }
}

export function testFaultsStateFile(dataDir: string): string {
  return join(dataDir, 'agent-runtime', 'test-faults-state.json')
}

/** 工作項目對不對得上設定寫的 workItem：id 一樣，或標題裡有這段文字（不分大小寫） */
export function matchesWorkItem(want: string, item: { id: string; title: string }): boolean {
  const w = want.trim().toLowerCase()
  return w !== '' && (item.id.toLowerCase() === w || item.title.toLowerCase().includes(w))
}

export class TestFaults {
  private readonly o: Required<Pick<TestFaultsOptions, 'source'>> & TestFaultsOptions
  private readonly now: () => Date
  private state: TestFaultsState = emptyState()
  private lastConfigError = ''

  constructor(options: TestFaultsOptions) {
    this.o = options
    this.now = options.now ?? (() => new Date())
    this.loadState()
  }

  /** 啟動時用：照環境變數建立；沒設（或空的）就是 null = 完全關閉 */
  static fromEnvValue(
    value: string | null | undefined,
    options: Omit<TestFaultsOptions, 'source'>,
  ): TestFaults | null {
    if (!value || value.trim() === '') return null
    return new TestFaults({ ...options, source: testFaultsSourceOf(value) })
  }

  /**
   * 現在的設定。檔案每次都重讀（試跑的人可以在案件跑到一半、看到工作項目與驗收條件後再補上要注入的對象）；
   * 讀不到或格式不對 = 這次什麼都不注入（同一個錯誤只警告一次）
   */
  config(): TestFaultsConfig {
    let raw: string
    try {
      raw =
        this.o.source.kind === 'inline'
          ? this.o.source.json
          : readFileSync(this.o.source.path, 'utf8')
    } catch (err) {
      this.configError(`讀不到 PAO_TEST_FAULTS 的檔案：${String(err)}`)
      return {}
    }
    let json: unknown
    try {
      json = JSON.parse(raw.replace(/^\uFEFF/, ''))
    } catch (err) {
      this.configError(`PAO_TEST_FAULTS 不是合法的 JSON：${String(err)}`)
      return {}
    }
    const parsed = testFaultsConfigSchema.safeParse(json)
    if (!parsed.success) {
      this.configError(
        `PAO_TEST_FAULTS 格式不對：${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('；')}`,
      )
      return {}
    }
    this.lastConfigError = ''
    return parsed.data
  }

  private configError(message: string): void {
    if (message === this.lastConfigError) return
    this.lastConfigError = message
    this.o.log?.('error', `${TEST_FAULT_MARK}${message}（這次不注入）`)
  }

  /** 啟動時印的說明：開了哪幾種 */
  describe(): string {
    const c = this.config()
    const parts = [
      c.conflict ? `合併衝突（工作項目 ${c.conflict.workItem}）` : '',
      c.rejects ? `強制退件 ${c.rejects.count} 次（工作項目 ${c.rejects.workItem}）` : '',
      c.acceptance ? `整體驗收一項改成不過（${c.acceptance.criterionId ?? '第一項'}）` : '',
      c.quota
        ? `第 ${c.quota.afterRuns} 件工作之後注入 5 小時額度已達上限（${c.quota.resetInMinutes} 分鐘後重置）`
        : '',
    ].filter((x) => x !== '')
    const src =
      this.o.source.kind === 'file' ? `檔案 ${this.o.source.path}（每次重讀）` : '環境變數裡的 JSON'
    return `來源：${src}；${parts.length > 0 ? parts.join('、') : '目前沒有設定任何注入'}`
  }

  /* ───────── (A) 合併衝突 ───────── */

  /** 這個工作項目現在要不要注入衝突（每個工作項目只注入一次） */
  conflictFor(item: { id: string; title: string }): { file?: string; line: string } | null {
    const f = this.config().conflict
    if (!f || !matchesWorkItem(f.workItem, item) || this.state.conflict[item.id]) return null
    return {
      ...(f.file ? { file: f.file } : {}),
      line:
        f.line ??
        `${TEST_FAULT_MARK}main 這邊故意加的一行（PAO_TEST_FAULTS），解衝突時兩邊都要保留`,
    }
  }

  markConflict(item: { id: string }, commit: string, file: string): void {
    this.state.conflict[item.id] = { at: this.now().toISOString(), commit, file }
    this.record('conflict', `${item.id}：main 多了注入的 commit ${commit.slice(0, 7)}（${file}）`)
  }

  /* ───────── (B) 強制退件 ───────── */

  /** 這個部門對這個工作項目交的「通過」要不要改成退件；要的話回退件原因並記一次 */
  takeReject(
    item: { id: string; title: string },
    departmentId: string,
  ): { reason: string; n: number; of: number } | null {
    const f = this.config().rejects
    if (!f || !matchesWorkItem(f.workItem, item)) return null
    if ((f.departmentId ?? 'verification') !== departmentId) return null
    const used = this.state.rejects[item.id] ?? 0
    if (used >= f.count) return null
    this.state.rejects[item.id] = used + 1
    this.record('reject', `${item.id}：第 ${used + 1}/${f.count} 次強制退件`)
    return { reason: f.reason, n: used + 1, of: f.count }
  }

  /* ───────── (C) 整體驗收 ───────── */

  /** 第 1 輪的第一份報告：要不要把一項改成不過（整個平台只做一次） */
  takeAcceptance(
    round: number,
    criterionIds: readonly string[],
  ): {
    criterionId: string
    reason: string
    fixRole: string | null
    fixHint: string | null
  } | null {
    const f = this.config().acceptance
    if (!f || this.state.acceptance || round !== 1 || criterionIds.length === 0) return null
    const criterionId =
      f.criterionId && criterionIds.includes(f.criterionId) ? f.criterionId : criterionIds[0]!
    this.state.acceptance = { at: this.now().toISOString(), criterionId }
    this.record('acceptance', `整體驗收第 1 輪：${criterionId} 改成不過`)
    return {
      criterionId,
      reason: f.reason,
      fixRole: f.fixRole ?? null,
      fixHint: f.fixHint ?? null,
    }
  }

  /* ───────── (D) 5 小時額度 ───────── */

  /** 這件工作開始時要不要排一次額度注入（totalRuns = 平台到現在一共有幾件工作，含這一件） */
  quotaTrigger(
    totalRuns: number,
    departmentId: string,
  ): { resetInMinutes: number; delaySec: number } | null {
    const f = this.config().quota
    if (!f || this.state.quota || totalRuns < f.afterRuns) return null
    if (f.departmentId && f.departmentId !== departmentId) return null
    return { resetInMinutes: f.resetInMinutes, delaySec: f.delaySec ?? 20 }
  }

  markQuota(runId: string, resetsAtUnix: number): void {
    this.state.quota = { at: this.now().toISOString(), runId, resetsAt: resetsAtUnix }
    this.record(
      'quota',
      `工作 ${runId} 跑到一半注入 5 小時額度 rejected，重置時間 ${new Date(resetsAtUnix * 1000).toISOString()}`,
    )
  }

  /** 注入的 5 小時額度用完還沒到重置時間：回重置時間（Unix 秒），否則 null */
  quotaHoldUntil(): number | null {
    const q = this.state.quota
    return q && q.resetsAt * 1000 > this.now().getTime() ? q.resetsAt : null
  }

  /** 最近一次注入的額度（給暫停原因判斷這個暫停是不是注入造成的） */
  injectedQuota(): { at: string; runId: string; resetsAt: number } | null {
    return this.state.quota
  }

  /* ───────── 紀錄 ───────── */

  /** 到現在注入過什麼（舊到新） */
  history(): Array<{ at: string; kind: string; detail: string }> {
    return [...this.state.log]
  }

  private record(kind: string, detail: string): void {
    this.state.log.push({ at: this.now().toISOString(), kind, detail: detail.slice(0, 1000) })
    if (this.state.log.length > 500) this.state.log.splice(0, this.state.log.length - 500)
    this.o.log?.('warn', `${TEST_FAULT_MARK}${detail}`)
    this.saveState()
  }

  private loadState(): void {
    if (!this.o.stateFile) return
    try {
      const parsed = stateSchema.safeParse(JSON.parse(readFileSync(this.o.stateFile, 'utf8')))
      if (parsed.success) this.state = parsed.data
    } catch {
      /* 沒有檔案：從頭開始 */
    }
  }

  private saveState(): void {
    if (!this.o.stateFile) return
    try {
      mkdirSync(dirname(this.o.stateFile), { recursive: true })
      writeFileSync(this.o.stateFile, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8')
    } catch (err) {
      this.o.log?.('error', `${TEST_FAULT_MARK}狀態檔寫不進去：${String(err)}`)
    }
  }
}
