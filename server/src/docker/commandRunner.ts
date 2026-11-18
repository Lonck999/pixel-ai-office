import { execFile } from 'node:child_process'

export interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * 執行外部指令的介面。DockerManager 只透過它呼叫 docker，
 * 測試時換成假的 runner，不需要真的 Docker。
 */
export type CommandRunner = (command: string, args: readonly string[]) => Promise<CommandResult>

/** 真的執行指令（不經過 shell，參數不會被解讀，避免指令注入） */
export const execFileRunner: CommandRunner = (command, args) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { windowsHide: true, maxBuffer: 10 * 1024 * 1024, timeout: 120_000 },
      (error, stdout, stderr) => {
        let code = 0
        if (error) {
          const c = (error as NodeJS.ErrnoException & { code?: unknown }).code
          code = typeof c === 'number' ? c : 127
          if (typeof c === 'string' && !stderr) stderr = `${c}: ${error.message}`
        }
        resolve({ code, stdout: String(stdout), stderr: String(stderr) })
      },
    )
  })
