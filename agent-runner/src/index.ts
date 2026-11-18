#!/usr/bin/env node
/**
 * agent-runner：在公司容器裡執行「一件工作」。
 *
 * 平台用 `docker exec -i <容器> node /opt/agent-runner/dist/index.js --run-id <id>` 啟動它：
 * - stdin 第一行：工作內容（RunnerJob JSON；工作內容不放在指令參數，避免出現在程序清單）
 * - stdin 之後每行：控制訊息，目前只有 {"type":"cancel"}；stdin 關閉也當成取消
 *   （手動測試可加 --no-cancel-on-eof）
 * - stdout：每行一個事件（NDJSON，格式見 shared/src/schemas/agentEvent.ts）
 * - stderr：給人看的紀錄（平台存進工作紀錄，不解析）
 *
 * 每次執行都是全新的對話，不接續之前的對話、不共用歷史。
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import {
  claudeJobOptionsSchema,
  fakeScriptSchema,
  runnerControlSchema,
  runnerJobSchema,
} from '@pixel-ai-office/shared'
import type { RunnerJob } from '@pixel-ai-office/shared'
import { describeSdkOptions, runClaude } from './claude.ts'
import { EventWriter, clip } from './events.ts'
import { runFake } from './fake.ts'

function log(message: string): void {
  process.stderr.write(`[agent-runner] ${message}\n`)
}

/** 容器裡有沒有任何 Claude 登入方式（只檢查存在與否，不讀內容） */
export function hasClaudeAuth(env: NodeJS.ProcessEnv, home: string): boolean {
  if (env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY) return true
  return existsSync(join(home, '.claude', '.credentials.json'))
}

export async function runJob(job: RunnerJob, out: EventWriter, signal: AbortSignal): Promise<void> {
  if (job.mode === 'fake') {
    await runFake(job, fakeScriptSchema.parse(job.fake ?? {}), out, signal)
    return
  }
  if (!hasClaudeAuth(process.env, homedir())) {
    out.emit({
      type: 'error',
      message: '容器裡沒有 Claude 登入（auth=none）；目前只能用 fake 模式',
      fatal: true,
    })
    out.emit({
      type: 'session.finished',
      outcome: 'failed',
      summary: '沒有登入，無法執行。',
      durationMs: 0,
    })
    return
  }
  await runClaude(job, claudeJobOptionsSchema.parse(job.claude ?? {}), out, signal)
}

/**
 * dry-run：`node main.js --print-sdk-options < job.json`
 * 讀一份 claude 模式的工作內容，印出會傳給 SDK 的 options（不呼叫 SDK、不連網、不需要登入）
 */
export async function printSdkOptions(
  input: NodeJS.ReadableStream = process.stdin,
): Promise<string> {
  let text = ''
  for await (const chunk of input) text += String(chunk)
  const job = runnerJobSchema.parse(JSON.parse(text.trim().split('\n')[0] ?? ''))
  return `${JSON.stringify(describeSdkOptions(job, claudeJobOptionsSchema.parse(job.claude ?? {})), null, 2)}\n`
}

/** runner 主程式：讀 stdin、跑工作、寫事件；工作結束後自己關掉 stdin 並結束 */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  if (argv.includes('--print-sdk-options')) {
    process.stdout.write(await printSdkOptions())
    return
  }
  // 手動測試用：`echo <job> | node main.js --no-cancel-on-eof`（平台啟動時不加，斷線就取消）
  const cancelOnEof = !argv.includes('--no-cancel-on-eof')
  const out = new EventWriter((line) => process.stdout.write(line))
  const controller = new AbortController()
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let job: RunnerJob | null = null
  let resolveDone: () => void = () => {}
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })

  const fail = (message: string) => {
    if (out.finished) return
    out.emit({ type: 'error', message: clip(message, 4000), fatal: true })
    out.emit({
      type: 'session.finished',
      outcome: 'failed',
      summary: '無法開始工作。',
      durationMs: 0,
    })
  }

  rl.on('line', (line) => {
    if (line.trim() === '') return
    if (job === null) {
      let data: unknown
      try {
        data = JSON.parse(line)
      } catch {
        fail('stdin 第一行不是 JSON')
        resolveDone()
        return
      }
      const parsed = runnerJobSchema.safeParse(data)
      if (!parsed.success) {
        fail(
          `工作內容格式不對：${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('；')}`,
        )
        resolveDone()
        return
      }
      job = parsed.data
      log(`開始 run=${job.runId} mode=${job.mode}`)
      runJob(job, out, controller.signal)
        .catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)))
        .finally(resolveDone)
      return
    }
    let ctl: unknown
    try {
      ctl = JSON.parse(line)
    } catch {
      log('忽略看不懂的控制訊息')
      return
    }
    if (runnerControlSchema.safeParse(ctl).success) {
      log('收到取消')
      controller.abort()
    }
  })
  rl.on('close', () => {
    // 平台那端斷線（stdin 關閉）：不要留著繼續花額度，當成取消
    if (job === null) {
      fail('stdin 關閉了，沒有收到工作內容')
      resolveDone()
    } else if (!out.finished && cancelOnEof) {
      controller.abort()
    }
  })

  await done
  rl.close()
  process.stdin.destroy()
  log('結束')
}
