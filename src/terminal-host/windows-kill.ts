// Windows ConPTY teardown helpers: terminates the shell's full process tree via taskkill before
// releasing the ConPTY handle, and disables node-pty's broken conpty_console_list_agent fork.

import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { type Environment, readEnv } from './shell'
import type { PtyProcess } from './terminals'

const TASKKILL_TIMEOUT_MS = 5000

type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: { timeout: number; windowsHide: boolean },
  callback: (error: Error | null) => void,
) => void

interface WindowsPtyAgentLike {
  _getConsoleProcessList?: () => Promise<number[]>
}

interface WindowsPtyLike extends PtyProcess {
  _agent?: WindowsPtyAgentLike
}

/**
 * Disables node-pty's ConPTY `_getConsoleProcessList` helper on Windows.
 *
 * node-pty's `WindowsPtyAgent.kill()` forks `conpty_console_list_agent.js` without `windowsHide`
 * and immediately closes the pseudo-console on the next line, causing `AttachConsole failed`
 * crashes, a 5-second timeout, and leaked descendant processes. TerminalManager terminates the
 * Windows process tree with `taskkill /T /F` directly before calling `pty.kill()`, so returning an
 * empty list keeps ConPTY and worker cleanup intact without spawning the crashing helper.
 */
export function disableWindowsConsoleListKill<T extends PtyProcess>(pty: T): T {
  const agent = (pty as WindowsPtyLike)._agent
  if (agent && typeof agent._getConsoleProcessList === 'function') {
    agent._getConsoleProcessList = () => Promise.resolve([])
  }
  return pty
}

/**
 * Terminates a Windows shell PID and all of its descendant processes using `taskkill /T /F` with
 * `windowsHide: true`. Invalid PIDs and already-exited processes resolve cleanly.
 */
export function killWindowsProcessTree(
  pid: number,
  env: Environment = process.env,
  timeoutMs = TASKKILL_TIMEOUT_MS,
  runExecFile: ExecFileRunner = execFile,
): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve()
  const systemRoot =
    readEnv(env, 'SystemRoot', 'win32') ?? readEnv(env, 'windir', 'win32') ?? 'C:\\Windows'
  const taskkill = win32.join(systemRoot, 'System32', 'taskkill.exe')
  return new Promise((resolve) => {
    runExecFile(
      taskkill,
      ['/PID', String(pid), '/T', '/F'],
      { timeout: timeoutMs, windowsHide: true },
      () => resolve(),
    )
  })
}
