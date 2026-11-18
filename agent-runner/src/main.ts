#!/usr/bin/env node
// agent-runner 進入點（說明見 index.ts）
import { main } from './index.ts'

main().catch((err: unknown) => {
  process.stderr.write(
    `[agent-runner] ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  )
  process.exitCode = 1
})
