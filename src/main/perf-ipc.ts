// IPC handlers for local-only renderer performance diagnostics.

import { BrowserWindow, type IpcMainEvent } from 'electron'
import { parseRendererPerfBatch, type PerfSends } from '@shared/perf'
import { writePerfRecord } from '@shared/log/process-log'
import { createLogger } from './log'
import type { SafeIpcHandle } from './native-plugins/ipc'
import { isMainPerfSampling } from './perf'

const log = createLogger('ipc')

type PerfIpcOn = (
  channel: keyof PerfSends,
  handler: (event: IpcMainEvent, ...args: unknown[]) => void,
) => void

export function registerPerfIpc(handle: SafeIpcHandle, on: PerfIpcOn): void {
  handle('perf:get-sampling', 0, () => isMainPerfSampling())
  on('perf:records', (event, batch) => {
    const { records, rejected } = parseRendererPerfBatch(batch, Date.now())
    const windowId = BrowserWindow.fromWebContents(event.sender)?.id ?? null
    for (const record of records) {
      const { cat, at, ...rest } = record
      writePerfRecord(
        'renderer',
        cat,
        { ...rest, ...(windowId !== null ? { window: windowId } : {}) },
        { at },
      )
    }
    if (rejected > 0) log.warn(`Rejected ${rejected} performance record(s) from a window`)
  })
}
