import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { HookInput, HookJSONOutput, Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import {
  FORMAT_DETAIL_EXAMPLES,
  claudeJobOptionsSchema,
  departmentsFileSchema,
  parseAgentEventLine,
} from '@pixel-ai-office/shared'
import type { AgentEvent, ClaudeJobOptions, RunnerJob, ToolProfile } from '@pixel-ai-office/shared'
import { buildSdkOptions, describeSdkOptions, runClaude } from '../claude.ts'
import { extractJsonBlocks, parseDeliverableText } from '../deliverable.ts'
import { EventWriter } from '../events.ts'
import { checkBash, checkToolUse, globToRegExp } from '../policy.ts'

const departments = departmentsFileSchema.parse(
  JSON.parse(
    readFileSync(new URL('../../../config/defaults/departments.json', import.meta.url), 'utf8'),
  ),
)
const profile = (id: string): ToolProfile => departments.toolProfiles.find((p) => p.id === id)!

const job: RunnerJob = { v: 1, runId: 'r-1', mode: 'claude', prompt: '做事', cwd: '/workspace' }

function collector() {
  const lines: string[] = []
  const out = new EventWriter((line) => lines.push(line))
  const events = (): AgentEvent[] =>
    lines.map((l) => {
      const p = parseAgentEventLine(l)
      if (!p || !p.ok) throw new Error(`解析失敗：${l}`)
      return p.event
    })
  return { out, events }
}

/** 一份合法的驗證報告交付 */
function verificationDeliverable(over: Record<string, unknown> = {}) {
  return {
    decision: 'pass',
    formatId: 'verification-report',
    done: '逐項測完',
    missing: '沒有',
    notes: '無',
    sections: [],
    rejectReason: null,
    question: null,
    requests: [],
    needsUi: null,
    options: [],
    workItems: [],
    impact: null,
    mismatches: [],
    classification: null,
    details: FORMAT_DETAIL_EXAMPLES['verification-report'],
    ...over,
  }
}
const fence = (obj: unknown) => '```json\n' + JSON.stringify(obj, null, 2) + '\n```'

function resultMsg(text: string): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 2,
    result: text,
    total_cost_usd: 0,
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  } as unknown as SDKMessage
}
const initMsg = {
  type: 'system',
  subtype: 'init',
  session_id: 's-1',
  model: 'm',
} as unknown as SDKMessage

function opts(profileId: string, formatId: string | null, over: Partial<ClaudeJobOptions> = {}) {
  return claudeJobOptionsSchema.parse({
    toolProfile: profile(profileId),
    expectedFormatId: formatId,
    appendSystemPrompt: '部門工作說明',
    ...over,
  })
}

async function runWith(messages: SDKMessage[], o: ClaudeJobOptions) {
  const c = collector()
  let seen: Options | undefined
  await runClaude(job, o, c.out, new AbortController().signal, {
    query: async function* (params) {
      seen = params.options
      for (const m of messages) yield m
    },
  })
  return { events: c.events(), seen }
}

describe('PreToolUse hook 的規則（policy.ts）', () => {
  it('glob：** 任意層、* 單層', () => {
    expect(globToRegExp('docs/**').test('docs/a/b.md')).toBe(true)
    expect(globToRegExp('docs/**').test('src/a.ts')).toBe(false)
    expect(globToRegExp('**').test('src/a.ts')).toBe(true)
    expect(globToRegExp('docs/*.md').test('docs/a/b.md')).toBe(false)
  })

  it('文件部門只能寫 docs/ 下；工作目錄外、.. 跳出去都擋', () => {
    const p = profile('documentation')
    expect(
      checkToolUse(p, '/workspace', 'Write', { file_path: '/workspace/docs/交接.md' }).allow,
    ).toBe(true)
    expect(checkToolUse(p, '/workspace', 'Edit', { file_path: 'docs/a.md' }).allow).toBe(true)
    const src = checkToolUse(p, '/workspace', 'Write', { file_path: '/workspace/src/app.ts' })
    expect(src).toMatchObject({ allow: false })
    expect(!src.allow && src.reason).toContain('只能寫：docs/**')
    expect(
      checkToolUse(p, '/workspace', 'Write', { file_path: '/workspace/docs/../src/a.ts' }).allow,
    ).toBe(false)
    expect(checkToolUse(p, '/workspace', 'Write', { file_path: '/etc/passwd' }).allow).toBe(false)
    expect(checkToolUse(p, '/workspace', 'Write', { file_path: '/workspace' }).allow).toBe(false)
  })

  it('Windows 反斜線路徑也照 POSIX 判斷', () => {
    const p = profile('documentation')
    expect(checkToolUse(p, '/workspace', 'Write', { file_path: 'docs\\a.md' }).allow).toBe(true)
    expect(checkToolUse(p, '/workspace', 'Write', { file_path: '..\\x.md' }).allow).toBe(false)
  })

  it('開發可以寫工作目錄內任何地方，但不能寫外面', () => {
    const p = profile('development')
    expect(checkToolUse(p, '/workspace', 'Edit', { file_path: '/workspace/src/a.ts' }).allow).toBe(
      true,
    )
    expect(checkToolUse(p, '/workspace', 'Write', { file_path: '/home/node/x' }).allow).toBe(false)
  })

  it('研究、專案經理、審查不能寫檔；工具清單外的工具也擋', () => {
    for (const id of ['research', 'pm', 'review']) {
      expect(
        checkToolUse(profile(id), '/workspace', 'Write', { file_path: '/workspace/docs/a.md' })
          .allow,
      ).toBe(false)
    }
    expect(checkToolUse(profile('research'), '/workspace', 'Bash', { command: 'ls' }).allow).toBe(
      false,
    )
    expect(checkToolUse(profile('research'), '/workspace', 'WebSearch', { query: 'x' }).allow).toBe(
      true,
    )
  })

  it('驗證只能寫 verification/，不能 Edit 原始碼', () => {
    const p = profile('verification')
    expect(
      checkToolUse(p, '/workspace', 'Write', { file_path: '/workspace/verification/a.js' }).allow,
    ).toBe(true)
    expect(checkToolUse(p, '/workspace', 'Write', { file_path: '/workspace/src/a.ts' }).allow).toBe(
      false,
    )
    expect(
      checkToolUse(p, '/workspace', 'Edit', { file_path: '/workspace/verification/a.js' }).allow,
    ).toBe(false)
    expect(
      checkToolUse(p, '/workspace', 'Bash', {
        command: 'npx playwright screenshot http://127.0.0.1:5173 verification/a.png',
      }).allow,
    ).toBe(true)
    expect(checkToolUse(p, '/workspace', 'Bash', { command: 'git commit -am x' }).allow).toBe(false)
  })

  it('審查的 Bash 白名單：唯讀 git 與 git merge；串接、導向、push 都擋', () => {
    const p = profile('review')
    expect(checkBash(p, 'git diff main...work/wi-1').allow).toBe(true)
    expect(checkBash(p, 'git merge --no-ff work/wi-1').allow).toBe(true)
    expect(checkBash(p, 'git   log --oneline').allow).toBe(true)
    expect(checkBash(p, 'git diff; rm -rf /').allow).toBe(false)
    expect(checkBash(p, 'git log | sh').allow).toBe(false)
    expect(checkBash(p, 'git show HEAD > out.txt').allow).toBe(false)
    expect(checkBash(p, 'git diff $(whoami)').allow).toBe(false)
    expect(checkBash(p, 'git push origin main').allow).toBe(false)
    expect(checkBash(p, 'rm -rf src').allow).toBe(false)
    expect(checkBash(p, 'git diffx').allow).toBe(false)
  })

  it('審查可以切回主線再合併（#70），但只能切到 main／master，不能強制切或開新分支', () => {
    const p = profile('review')
    expect(checkBash(p, 'git switch main').allow).toBe(true)
    expect(checkBash(p, 'git switch master').allow).toBe(true)
    expect(checkBash(p, 'git switch work/wi-1').allow).toBe(false)
    expect(checkBash(p, 'git switch main --discard-changes').allow).toBe(false)
    expect(checkBash(p, 'git switch main -f').allow).toBe(false)
    expect(checkBash(p, 'git switch main -c x').allow).toBe(false)
    expect(checkBash(p, 'git checkout main').allow).toBe(false)
    expect(checkBash(p, 'git checkout main -- weekday.js').allow).toBe(false)
  })

  it('開發不能合併、推送；空白多也擋得到', () => {
    const p = profile('development')
    expect(checkBash(p, 'npm test').allow).toBe(true)
    expect(checkBash(p, 'git commit -m "x"').allow).toBe(true)
    expect(checkBash(p, 'git  merge work/x').allow).toBe(false)
    expect(checkBash(p, 'npm test && git push').allow).toBe(false)
    expect(checkBash(p, 'docker ps').allow).toBe(false)
    expect(checkBash(p, 'cat docker-compose.yml').allow).toBe(true)
    expect(checkBash(p, 'git merge-base main HEAD').allow).toBe(true)
  })

  it('照名稱停程序（pkill、killall）任何部門都擋；kill <PID>、pkill -P <PID> 可以（第二次角色實跑）', () => {
    for (const id of ['development', 'verification']) {
      const p = profile(id)
      for (const cmd of [
        'pkill -f "server/index.js"',
        'pkill -u $(id -u) -f "server/index.js" 2>/dev/null; node verification/wi8.js',
        'npm test; killall node',
        'pkill node',
        'pkill -P 123; killall node',
      ]) {
        const d = checkBash(p, cmd)
        expect(d.allow, cmd).toBe(false)
        if (!d.allow) expect(d.reason).toContain('kill <PID>')
      }
      expect(
        checkBash(p, 'PORT=20001 npm start >/tmp/s.log 2>&1 & P=$!; sleep 1; kill $P').allow,
      ).toBe(true)
      expect(checkBash(p, 'pkill -P 1234').allow).toBe(true)
      expect(checkBash(p, 'pkill -TERM -P 1234; kill 1234').allow).toBe(true)
      expect(checkBash(p, 'grep -rn pkillx tests').allow).toBe(true)
    }
  })

  it('git worktree 只有平台能用（#70 第二次試跑）：任何部門、任何寫法都擋；路徑裡的 .worktrees 不算', () => {
    for (const id of ['development', 'verification', 'review']) {
      const p = profile(id)
      expect(checkBash(p, 'git worktree add .worktrees/x main').allow).toBe(false)
      expect(checkBash(p, 'git worktree remove --force .worktrees/wi-1').allow).toBe(false)
      expect(checkBash(p, 'git -C /workspace worktree prune').allow).toBe(false)
      expect(checkBash(p, 'git -c safe.directory=* worktree list').allow).toBe(false)
    }
    const dev = profile('development')
    expect(checkBash(dev, 'git -C /workspace/.worktrees/wi-1 status').allow).toBe(true)
    expect(checkBash(dev, 'git switch main').allow).toBe(false)
    expect(checkBash(dev, 'git switch -c work/other').allow).toBe(false)
    const review = profile('review')
    expect(checkBash(review, 'git diff main...work/wi-1 -- .worktrees').allow).toBe(true)
    expect(checkBash(review, 'git merge --no-ff work/wi-1 -m "合併：公里轉英里"').allow).toBe(true)
  })

  it('開發在自己的 worktree 裡寫檔：工作目錄是 worktree 時，寫到主線工作樹會被擋', () => {
    const p = profile('development')
    const cwd = '/workspace/.worktrees/wi-1'
    expect(checkToolUse(p, cwd, 'Write', { file_path: 'src/km.js', content: '' }).allow).toBe(true)
    expect(
      checkToolUse(p, cwd, 'Write', { file_path: '/workspace/src/km.js', content: '' }).allow,
    ).toBe(false)
    expect(
      checkToolUse(p, cwd, 'Write', { file_path: '../wi-2/src/km.js', content: '' }).allow,
    ).toBe(false)
  })

  it('所有部門都不能碰登入憑證與環境變數', () => {
    const p = profile('development')
    expect(checkBash(p, 'printenv').allow).toBe(false)
    expect(checkBash(p, 'env').allow).toBe(false)
    expect(checkBash(p, 'echo $CLAUDE_CODE_OAUTH_TOKEN').allow).toBe(false)
    expect(checkBash(p, 'cat ~/.claude/.credentials.json').allow).toBe(false)
    expect(checkBash(p, 'cat /proc/1/environ').allow).toBe(false)
    expect(checkBash(p, 'npm run env-check').allow).toBe(true)
    expect(
      checkToolUse(p, '/workspace', 'Read', { file_path: '/home/node/.claude/.credentials.json' })
        .allow,
    ).toBe(false)
    expect(checkToolUse(p, '/workspace', 'Read', { file_path: '/workspace/.env' }).allow).toBe(
      false,
    )
    // .env.local 這類還是機密；.env.example／.sample／.template 是放假值的範例檔，可以讀（審查要檢查它）
    expect(
      checkToolUse(p, '/workspace', 'Read', { file_path: '/workspace/.env.local' }).allow,
    ).toBe(false)
    for (const name of ['.env.example', '.env.sample', '.env.template']) {
      expect(checkToolUse(p, '/workspace', 'Read', { file_path: `/workspace/${name}` }).allow).toBe(
        true,
      )
    }
    expect(
      checkToolUse(p, '/workspace', 'Grep', { pattern: 'CLAUDE_CODE_OAUTH_TOKEN' }).allow,
    ).toBe(false)
    expect(
      checkToolUse(p, '/workspace', 'Read', { file_path: '/workspace/src/env.ts' }).allow,
    ).toBe(true)
  })

  it('測試工程師做 role 是 test 的工作項目：寫得了測試工具的設定（替現有專案補測試要用），寫不了正式程式', () => {
    // 接手現有專案實跑：專案原本沒有測試工具，測試工程師要加 vitest.config.js 與 package.json 的測試指令，
    // 被「只能寫測試檔」擋下，兩次都做不下去
    const p = profile('testing')
    const cwd = '/workspace/.worktrees/wi-1'
    const write = (file: string) =>
      checkToolUse(p, cwd, 'Write', { file_path: file, content: '' }).allow
    for (const file of [
      'vitest.config.js',
      'vitest.config.mts',
      'vitest.workspace.js',
      'jest.config.cjs',
      'playwright.config.ts',
      'package.json',
      'package-lock.json',
      '.gitignore',
      'tests/setup.js',
      'tests/unit/csv.test.js',
      'src/utils/__tests__/csv.test.js',
      'src/utils/csv.spec.js',
      'verification/report.md',
    ]) {
      expect(write(file), file).toBe(true)
    }
    for (const file of [
      'src/utils/csv.js',
      'src/main.js',
      'vite.config.js',
      'eslint.config.js',
      'index.html',
      'src/package.json',
      '.env',
      'docs/README.md',
    ]) {
      expect(write(file), file).toBe(false)
    }
    // 畫面驗證員照舊只能寫 verification/
    expect(
      checkToolUse(profile('verification'), cwd, 'Write', {
        file_path: 'vitest.config.js',
        content: '',
      }).allow,
    ).toBe(false)
  })
})

describe('交付 JSON 的解析（deliverable.ts）', () => {
  it('找出 ```json 區塊', () => {
    expect(extractJsonBlocks('a\n```json\n{"x":1}\n```\nb\n```JSON\n[]\n```')).toEqual([
      '{"x":1}',
      '[]',
    ])
    expect(extractJsonBlocks('```\n{}\n```')).toEqual([])
  })

  it('合法：通過檢查', () => {
    const r = parseDeliverableText(
      `驗完了。\n${fence(verificationDeliverable())}`,
      'verification-report',
    )
    expect(r.ok).toBe(true)
  })

  it('沒有區塊、JSON 壞掉、欄位不對、格式不對都說清楚', () => {
    expect(parseDeliverableText('做完了', null)).toEqual({
      ok: false,
      reason: expect.stringContaining('沒有 ```json 區塊'),
    })
    expect(parseDeliverableText('```json\n{ decision: pass }\n```', null)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('JSON 解析失敗'),
    })
    const bad = parseDeliverableText(fence(verificationDeliverable({ decision: 'maybe' })), null)
    expect(bad).toMatchObject({ ok: false, reason: expect.stringContaining('decision') })
    const wrong = parseDeliverableText(fence(verificationDeliverable()), 'review-notes')
    expect(wrong).toMatchObject({ ok: false, reason: expect.stringContaining('review-notes') })
  })

  it('details 的規則：有不過的項目不能 pass（不能降低標準）', () => {
    const ex = structuredClone(FORMAT_DETAIL_EXAMPLES['verification-report']) as {
      criteria: Array<{ result: string; reproSteps: string[] }>
    }
    ex.criteria[0]!.result = 'fail'
    ex.criteria[0]!.reproSteps = ['打開首頁']
    const r = parseDeliverableText(fence(verificationDeliverable({ details: ex })), null)
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining('不能降低標準') })
  })

  it('好幾個區塊：用最後一個並提醒', () => {
    const text = `${fence({ draft: true })}\n改好了：\n${fence(verificationDeliverable())}`
    const r = parseDeliverableText(text, 'verification-report')
    expect(r.ok && r.warning).toContain('2 個')
  })
})

describe('runClaude 用假的 SDK query()（不連網、不登入）', () => {
  it('合法交付 → deliverable 事件；options 照部門的工具權限', async () => {
    const { events, seen } = await runWith(
      [initMsg, resultMsg(`驗證完成。\n${fence(verificationDeliverable())}`)],
      opts('verification', 'verification-report'),
    )
    const types = events.map((e) => e.type)
    expect(types).toEqual([
      'session.started',
      'usage',
      'turn.finished',
      'deliverable',
      'session.finished',
    ])
    const d = events.find((e) => e.type === 'deliverable')
    expect(d?.type === 'deliverable' && d.deliverable.formatId).toBe('verification-report')
    // 摘要用交付的 done，不是整段回覆＋JSON（實測發現）
    expect(events.at(-1)).toMatchObject({
      type: 'session.finished',
      outcome: 'ok',
      summary: d?.type === 'deliverable' ? d.deliverable.done : 'x',
    })
    const fin = events.at(-1)
    expect(fin?.type === 'session.finished' ? fin.summary : '').not.toContain('```')
    expect(seen?.tools).toEqual(['Read', 'Glob', 'Grep', 'Bash', 'Write'])
    expect(seen?.permissionMode).toBe('dontAsk')
    expect(seen?.disallowedTools).toEqual(
      expect.arrayContaining(['Agent', 'AskUserQuestion', 'Edit']),
    )
    expect(seen?.allowDangerouslySkipPermissions).toBeUndefined()
    expect(seen?.persistSession).toBe(false)
    expect(seen?.settingSources).toEqual([])
  })

  it('沒有 JSON → error 事件（非致命）＋沒有 deliverable，流程引擎走「沒有交出規定格式」', async () => {
    const { events } = await runWith(
      [initMsg, resultMsg('做完了')],
      opts('verification', 'verification-report'),
    )
    expect(events.some((e) => e.type === 'deliverable')).toBe(false)
    const err = events.find((e) => e.type === 'error')
    expect(err).toMatchObject({ fatal: false, message: expect.stringContaining('沒有有效的交付') })
    expect(events.at(-1)).toMatchObject({
      type: 'session.finished',
      outcome: 'ok',
      summary: expect.stringContaining('沒有有效的交付'),
    })
  })

  it('交付交出之後又多回一段沒有 JSON 的話（背景指令後來才結束）→ 用前面那一份交付，不當成沒交', async () => {
    // 接手現有專案實跑：測試工程師交出驗證報告後，11 分鐘後背景指令結束、他又回了一句「結論不變」，
    // 平台只看最後一段 → 「沒有 ```json 區塊」→ 整件重做
    const { events } = await runWith(
      [
        initMsg,
        resultMsg(`驗證完成。\n${fence(verificationDeliverable())}`),
        resultMsg('那個背景指令已經結束，結論不變，沿用上面的交付。'),
      ],
      opts('verification', 'verification-report'),
    )
    const d = events.find((e) => e.type === 'deliverable')
    expect(d?.type === 'deliverable' && d.deliverable.decision).toBe('pass')
    expect(events.some((e) => e.type === 'error')).toBe(false)
    expect(events.find((e) => e.type === 'notice')).toMatchObject({
      message: expect.stringContaining('前面交出的那一份'),
    })
    expect(events.at(-1)).toMatchObject({ type: 'session.finished', outcome: 'ok' })
  })

  it('交出結果後對話一直不結束（背景指令永遠不會停）→ 等一下就收工，交付照收、不算失敗', async () => {
    // 看板 #102 實跑：優化工程師留了 `until … do sleep 3; done` 的背景指令，result 之後 Claude Code
    // 一直等它，那件工作卡了 21 分鐘
    const c = collector()
    await runClaude(
      job,
      opts('verification', 'verification-report'),
      c.out,
      new AbortController().signal,
      {
        resultGraceMs: 20,
        query: async function* (params) {
          yield initMsg
          yield resultMsg(`驗證完成。\n${fence(verificationDeliverable())}`)
          // 背景指令永遠不會結束：連中斷都不理（最壞的情況）
          void params
          await new Promise<void>(() => undefined)
        },
      },
    )
    const events = c.events()
    const d = events.find((e) => e.type === 'deliverable')
    expect(d?.type === 'deliverable' && d.deliverable.decision).toBe('pass')
    expect(events.some((e) => e.type === 'error')).toBe(false)
    expect(events.find((e) => e.type === 'notice')).toMatchObject({
      message: expect.stringContaining('平台直接收工'),
    })
    expect(events.at(-1)).toMatchObject({ type: 'session.finished', outcome: 'ok' })
  })

  it('JSON 不合格式 → error，沒有 deliverable', async () => {
    const { events } = await runWith(
      [initMsg, resultMsg(fence(verificationDeliverable({ details: { criteria: [] } })))],
      opts('verification', 'verification-report'),
    )
    expect(events.some((e) => e.type === 'deliverable')).toBe(false)
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      message: expect.stringContaining('交付格式不對'),
    })
  })

  it('好幾個區塊 → notice＋用最後一個', async () => {
    const { events } = await runWith(
      [initMsg, resultMsg(`${fence({ a: 1 })}\n${fence(verificationDeliverable())}`)],
      opts('verification', 'verification-report'),
    )
    expect(events.find((e) => e.type === 'notice')).toMatchObject({
      message: expect.stringContaining('最後一個'),
    })
    expect(events.some((e) => e.type === 'deliverable')).toBe(true)
  })

  it('result 沒有文字時，用最後一則 assistant 文字找交付', async () => {
    const assistant = {
      type: 'assistant',
      message: { content: [{ type: 'text', text: fence(verificationDeliverable()) }] },
    } as unknown as SDKMessage
    const errorResult = { ...(resultMsg('') as object), result: undefined } as unknown as SDKMessage
    const { events } = await runWith(
      [initMsg, assistant, errorResult],
      opts('verification', 'verification-report'),
    )
    expect(events.map((e) => e.type)).toContain('deliverable')
    expect(events.some((e) => e.type === 'error')).toBe(false)
  })

  it('decision=question → deliverable＋waiting.user', async () => {
    const d = verificationDeliverable({
      decision: 'question',
      question: '要測哪個瀏覽器？',
      details: null,
    })
    const { events } = await runWith(
      [initMsg, resultMsg(fence(d))],
      opts('verification', 'verification-report'),
    )
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(['deliverable', 'waiting.user', 'session.finished']),
    )
  })

  it('沒有工具權限設定 → 不呼叫 SDK、直接失敗', async () => {
    let called = false
    const c = collector()
    await runClaude(job, claudeJobOptionsSchema.parse({}), c.out, new AbortController().signal, {
      query: async function* () {
        called = true
        yield initMsg
      },
    })
    expect(called).toBe(false)
    expect(c.events().at(-1)).toMatchObject({ type: 'session.finished', outcome: 'failed' })
  })

  it('PreToolUse hook 擋下越界的寫檔（deny＋notice），允許的照常記錄', async () => {
    const decisions: HookJSONOutput[] = []
    const c = collector()
    await runClaude(
      job,
      opts('documentation', 'handover-doc'),
      c.out,
      new AbortController().signal,
      {
        query: async function* (params) {
          const pre = params.options?.hooks?.PreToolUse?.[0]?.hooks[0]
          const call = async (tool: string, input: unknown, id: string) =>
            pre!(
              {
                hook_event_name: 'PreToolUse',
                tool_name: tool,
                tool_input: input,
                tool_use_id: id,
              } as unknown as HookInput,
              id,
              { signal: new AbortController().signal },
            )
          decisions.push(
            await call('Write', { file_path: '/workspace/src/a.ts', content: 'x' }, 't1'),
          )
          decisions.push(
            await call('Write', { file_path: '/workspace/docs/a.md', content: 'x' }, 't2'),
          )
          yield initMsg
          yield resultMsg('做完')
        },
      },
    )
    expect(decisions[0]).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    expect(decisions[1]).toEqual({})
    const ev = c.events()
    expect(ev.find((e) => e.type === 'notice')).toMatchObject({
      message: expect.stringContaining('擋下 Write'),
    })
    expect(
      ev
        .filter((e) => e.type === 'tool.started')
        .map((e) => e.type === 'tool.started' && e.toolUseId),
    ).toEqual(['t2'])
  })
})

describe('SDK options（dry-run，不連網）', () => {
  it('只有可以找使用者的部門看得到 AskUserQuestion', () => {
    const pm = buildSdkOptions(job, opts('pm', 'work-order', { canContactUser: true }))
    expect(pm.tools).toContain('AskUserQuestion')
    expect(pm.disallowedTools).not.toContain('AskUserQuestion')
    const research = buildSdkOptions(job, opts('research', 'research-report'))
    expect(research.tools).toEqual(['WebSearch', 'WebFetch', 'Read'])
    expect(research.disallowedTools).toContain('AskUserQuestion')
  })

  it('describeSdkOptions 不含環境變數與函式', () => {
    const d = describeSdkOptions(job, opts('review', 'review-notes'))
    const text = JSON.stringify(d)
    expect(text).not.toContain('PATH')
    expect(d.allowedTools).toContain('Bash(git merge *)')
    expect(d.hookPolicy).toMatchObject({ bash: { policy: 'allowlist' } })
  })
})
