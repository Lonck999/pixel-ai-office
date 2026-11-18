#!/usr/bin/env node
/**
 * 開發用：印出一件「claude 模式」工作內容（RunnerJob JSON，一行），給 runner 的 dry-run 用。
 * 不連網、不需要登入，只讀公司設定資料夾（departments.json 與 prompts/）。
 *
 *   node server/dist/departments/dryRunJob.js <公司設定資料夾> <部門 id> <agent id> \
 *     | docker run --rm -i pixel-ai-office/company-base:dev node /opt/agent-runner/dist/main.js --print-sdk-options
 */
import { runnerJobSchema } from '@pixel-ai-office/shared'
import { loadCompanyConfigDir } from '../configLoader.ts'
import { claudeJobOptionsFor } from './instructions.ts'

async function run(argv: string[]): Promise<void> {
  const [dir, departmentId, agentId] = argv
  if (!dir || !departmentId || !agentId) {
    throw new Error('用法：dryRunJob.js <公司設定資料夾> <部門 id> <agent id>')
  }
  const cfg = await loadCompanyConfigDir(dir)
  const claude = await claudeJobOptionsFor(dir, cfg.departments, departmentId, agentId)
  if (!claude) throw new Error(`找不到部門「${departmentId}」或 agent「${agentId}」`)
  const job = runnerJobSchema.parse({
    v: 1,
    runId: `dry-run-${departmentId}`,
    mode: 'claude',
    prompt: '（dry-run：只印 options，不會執行）',
    cwd: '/workspace',
    claude,
  })
  process.stdout.write(`${JSON.stringify(job)}\n`)
}

run(process.argv.slice(2)).catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
})
