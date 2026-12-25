import { join } from 'node:path'
import { app } from 'electron'
import { loadProcessControl, markedForMemory, PROCESS_CONTROL_FILE } from '@shared/process-control'

let problem: string | null = null

/** Where the addon is; null off macOS, which has none. */
export function processControlPath(): string | null {
  if (process.platform !== 'darwin') return null
  return app.isPackaged
    ? join(process.resourcesPath, 'process-control', PROCESS_CONTROL_FILE)
    : join(app.getAppPath(), 'out', 'process-control', PROCESS_CONTROL_FILE)
}

/**
 * Keeps macOS from suspending this process when memory runs out. It marks an app's main process for
 * that, and a suspended one cannot resume itself, while the hosts and every session depend on it.
 */
export function stayRunningWithoutMemory(): void {
  const file = processControlPath()
  if (!file) return
  try {
    const control = loadProcessControl(file)
    const failed = control.setNoControl()
    const flags = control.flags(process.pid)
    if (failed !== 0) problem = `errno ${failed}`
    else if (flags !== null && markedForMemory(flags)) problem = `flags 0x${flags.toString(16)}`
  } catch (error) {
    problem = error instanceof Error ? error.message.split('\n')[0]! : String(error)
  }
}

/** Why macOS may still suspend this process; null when it does not, or off macOS. */
export function memorySuspensionProblem(): string | null {
  return problem
}
