import { randomUUID } from 'node:crypto'
import { composeFakeDeliverable, toolKindOf } from '@pixel-ai-office/shared'
import type { FakeScript, RunnerJob } from '@pixel-ai-office/shared'
import type { EventWriter } from './events.ts'
import { clip } from './events.ts'
import { describeFakeAction, performFakeAction } from './fakeActions.ts'

/**
 * 假 agent：照劇本產生跟真的差不多的事件（讀檔、改檔、跑指令、說話、用量），
 * 不連網、不呼叫任何 AI。用來在還沒登入 Claude 時驗證排隊、狀態、畫面。
 */

export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>

export class CancelledError extends Error {
  override name = 'CancelledError'
}

export const realSleep: Sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new CancelledError('已取消'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new CancelledError('已取消'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })

/** 假 agent 會「用」的工具，依序輪流 */
const FAKE_TOOLS: ReadonlyArray<{ tool: string; detail: string; say: string }> = [
  { tool: 'Read', detail: 'docs/需求文件.md', say: '先讀一下需求文件。' },
  { tool: 'Grep', detail: '搜尋「交付格式」', say: '找找看相關的程式在哪裡。' },
  { tool: 'Edit', detail: 'src/app.ts', say: '開始修改程式。' },
  { tool: 'Bash', detail: 'npm test', say: '跑一次測試確認沒壞。' },
  {
    tool: 'Write',
    detail: 'docs/交付說明.md',
    say: '寫交付說明：做了什麼、還缺什麼、要注意什麼。',
  },
  { tool: 'WebSearch', detail: '查官方文件', say: '查一下官方文件。' },
]

export interface FakeRunOptions {
  sleep?: Sleep
  /** 0～1 的亂數（測試可固定） */
  random?: () => number
  now?: () => number
}

export async function runFake(
  job: RunnerJob,
  script: FakeScript,
  out: EventWriter,
  signal: AbortSignal,
  options: FakeRunOptions = {},
): Promise<void> {
  const sleep = options.sleep ?? realSleep
  const random = options.random ?? Math.random
  const now = options.now ?? Date.now
  const started = now()
  const wait = (factor = 1) => {
    const jitter = script.jitter ? 0.7 + random() * 0.6 : 1
    return sleep(Math.round(script.stepMs * factor * jitter), signal)
  }

  out.emit({
    type: 'session.started',
    mode: 'fake',
    sessionId: `fake-${randomUUID()}`,
    model: null,
  })
  let turn = 0
  try {
    await wait(0.3)
    out.emit({ type: 'assistant.text', text: clip(`收到工作：${job.prompt}`, 2000) })
    for (let i = 0; i < script.steps; i++) {
      const step = FAKE_TOOLS[i % FAKE_TOOLS.length]!
      const toolUseId = `fake-tool-${i + 1}`
      out.emit({ type: 'assistant.text', text: step.say })
      const t0 = now()
      out.emit({
        type: 'tool.started',
        toolUseId,
        tool: step.tool,
        kind: toolKindOf(step.tool),
        detail: step.detail,
      })
      await wait()
      // 失敗劇本：最後一步的工具失敗
      const ok = !(script.outcome === 'fail' && i === script.steps - 1)
      out.emit({
        type: 'tool.finished',
        toolUseId,
        tool: step.tool,
        ok,
        durationMs: Math.max(0, now() - t0),
      })
    }
    turn += 1
    // 像真的 Claude Code 一次工作的用量（#69 用量頁用）：系統提示與工作說明大多走快取，
    // 每次工具來回多一些輸入與輸出；只是看起來合理的數字，不是真的用量
    const jitterTokens = (n: number) => Math.round(n * (0.85 + random() * 0.3))
    out.emit({
      type: 'usage',
      inputTokens: jitterTokens(1800 + 900 * script.steps),
      outputTokens: jitterTokens(400 + 350 * script.steps),
      cacheReadTokens: jitterTokens(12_000 + 6_000 * script.steps),
      cacheCreationTokens: jitterTokens(4_000),
      // 假 agent 不花錢（費用由平台依價格表估算）
      costUsd: 0,
    })
    out.emit({ type: 'turn.finished', turn })

    // #95：劇本要求真的在工作目錄做的事（寫檔、commit、合併）
    if (script.actions && script.actions.length > 0) {
      for (const [i, action] of script.actions.entries()) {
        const toolUseId = `fake-action-${i + 1}`
        const tool = action.kind === 'write' ? 'Write' : 'Bash'
        const t0 = now()
        out.emit({
          type: 'tool.started',
          toolUseId,
          tool,
          kind: toolKindOf(tool),
          detail: clip(describeFakeAction(action), 300),
        })
        const err = await performFakeAction(job.cwd, action)
        if (err)
          out.emit({
            type: 'assistant.text',
            text: clip(`（假 agent 的動作沒有成功：${err}）`, 500),
          })
        out.emit({
          type: 'tool.finished',
          toolUseId,
          tool,
          ok: err === null,
          durationMs: Math.max(0, now() - t0),
        })
      }
    }

    // 流程引擎派的工作：照部門的交付格式交出一份結構化交付（#64）
    const deliverable = script.result ? composeFakeDeliverable(script.result) : null
    if (deliverable) out.emit({ type: 'deliverable', deliverable })
    const outcome = deliverable?.decision === 'question' ? 'needs-user-input' : script.outcome
    const question = deliverable?.question ?? script.question

    const durationMs = Math.max(0, now() - started)
    if (outcome === 'needs-user-input') {
      out.emit({ type: 'waiting.user', question })
      out.emit({
        type: 'session.finished',
        outcome: 'ok',
        summary: '需要使用者回答才能繼續，先結束這次工作。',
        durationMs,
      })
    } else if (outcome === 'fail') {
      out.emit({ type: 'error', message: '假 agent：測試沒過（劇本設定為失敗）', fatal: true })
      out.emit({
        type: 'session.finished',
        outcome: 'failed',
        summary: '做到一半失敗：測試沒過。',
        durationMs,
      })
    } else {
      out.emit({
        type: 'session.finished',
        outcome: 'ok',
        summary: `完成（假 agent，用了 ${script.steps} 次工具）。`,
        durationMs,
      })
    }
  } catch (err) {
    if (!(err instanceof CancelledError)) throw err
    out.emit({
      type: 'session.finished',
      outcome: 'cancelled',
      summary: '工作被取消。',
      durationMs: Math.max(0, now() - started),
    })
  }
}
