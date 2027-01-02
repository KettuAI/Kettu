// IPC handlers for local-only renderer performance diagnostics.

import { BrowserWindow, type IpcMainEvent } from 'electron'
import { parseRendererPerfBatch, type PerfSends } from '@shared/perf'
import { writePerfRecord } from '@shared/log/process-log'
import { createLogger } from './log'
import { hostMemory, processSizes } from './memory-log'
import type { SafeIpcHandle } from './native-plugins/ipc'
import {
  isMainPerfSampling,
  markLaunchContent,
  perfRecordingState,
  startPerfRecordingSession,
  stopPerfRecordingSession,
} from './perf'
import { isOwnWindow } from './window'

const log = createLogger('ipc')

type PerfIpcOn = (
  channel: keyof PerfSends,
  handler: (event: IpcMainEvent, ...args: unknown[]) => void,
) => void

export function registerPerfIpc(handle: SafeIpcHandle, on: PerfIpcOn): void {
  handle('perf:get-sampling', 0, () => isMainPerfSampling())
  handle('perf:recording', 0, () => perfRecordingState())
  handle('perf:record', 1, (_, on) => {
    if (typeof on !== 'boolean') throw new Error('"perf:record" takes a boolean')
    if (on) return startPerfRecordingSession('local')
    stopPerfRecordingSession('local')
    return null
  })
  on('perf:records', (event, batch) => {
    const { records, rejected } = parseRendererPerfBatch(batch, Date.now())
    const window = BrowserWindow.fromWebContents(event.sender)
    for (const record of records) {
      // The windows of single sessions and tabs come back beside the main one, which the start is about.
      if (record.cat === 'launch' && window && !isOwnWindow(window)) markLaunchContent(record)
      const { cat, at, ...rest } = record
      writePerfRecord(
        'renderer',
        cat,
        {
          ...rest,
          ...(window ? { window: window.id } : {}),
          // What no page can tell of itself.
          ...(cat === 'memory' && { ...processSizes(event.sender), ...hostMemory() }),
        },
        { at },
      )
    }
    if (rejected > 0) log.warn(`Rejected ${rejected} performance record(s) from a window`)
  })
}
