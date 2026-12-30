// Problem reports in the web client: its host builds the bundle with its own logs, and the page
// keeps it to show and to hand the browser as a download.

import type { KettuApi, ReportPrepareResult } from '@shared/ipc'
import { randomId } from '@shared/random-id'
import type { DiagnosticsStatus, RecordedSpan } from '@shared/remote/host-admin'
import {
  rangeBounds,
  reportSubmitResult,
  type ReportFileInfo,
  type ReportFileView,
} from '@shared/report'
import { downloadFile } from './media'
import { webPerfLinesInRange } from './perf-buffer'
import type { AdminCall } from './themes'

const VIEW_CHARS = 2 * 1024 * 1024

interface Kept {
  bytes: Uint8Array<ArrayBuffer>
  files: ReportFileInfo[]
  zip: import('jszip') | null
  /** The bundle as the host keeps it, which the host submits. */
  ref: string
}

export interface WebReportOptions {
  /** Reads the host's current diagnostics state when the host supports it. */
  diagnosticsStatus?: () => Promise<DiagnosticsStatus | null>
  /** Subscribes to live diagnostics state updates from the host. */
  onDiagnosticsChanged?: (listener: (status: DiagnosticsStatus) => void) => () => void
  /** Applies an updated diagnostics snapshot returned by a start/stop RPC. */
  onDiagnosticsUpdate?: (status: DiagnosticsStatus) => Promise<void> | void
  /** Opens the report dialog for the span a stopped recording covered. */
  onRecorded?: (span: RecordedSpan) => void
}

export function webReports(admin: AdminCall, options?: WebReportOptions): KettuApi['report'] {
  const kept = new Map<string, Kept>()
  const zipOf = async (entry: Kept): Promise<import('jszip')> => {
    if (entry.zip) return entry.zip
    const { default: JSZip } = await import('jszip')
    entry.zip = await JSZip.loadAsync(entry.bytes)
    return entry.zip
  }
  return {
    // The page cannot capture itself; the dialog offers no screenshot here.
    capture: async () => {},
    prepare: async (request): Promise<ReportPrepareResult> => {
      const answer = await admin('host.report', { request })
      if (!answer.ok) return { ok: false, reason: answer.reason }
      const id = randomId()
      let bytes = Uint8Array.from(atob(answer.zip), (char) => char.charCodeAt(0))
      let files = answer.files
      let size = answer.size
      let loadedZip: import('jszip') | null = null
      const { from, to } = rangeBounds(request.range, Date.now())
      const webPerfLines = webPerfLinesInRange(from, to)
      if (webPerfLines.length > 0) {
        try {
          const { default: JSZip } = await import('jszip')
          const zip = await JSZip.loadAsync(bytes)
          const content = `${webPerfLines.join('\n')}\n`
          const webPath = 'logs/perf-web.log'
          zip.file(webPath, content)
          const updated = await zip.generateAsync({
            type: 'uint8array',
            compression: 'DEFLATE',
            compressionOptions: { level: 6 },
          })
          bytes = new Uint8Array(updated)
          loadedZip = zip
          size = bytes.byteLength
          files = [
            ...files.filter((f) => f.path !== webPath),
            { path: webPath, size: new TextEncoder().encode(content).byteLength, kind: 'text' },
          ]
        } catch {
          // Keep the host's original bundle if local zip augmentation fails.
        }
      }
      kept.set(id, {
        bytes,
        files,
        zip: loadedZip,
        ref: answer.ref,
      })
      return { ok: true, report: { id, files, size } }
    },
    adopt: async () => ({ ok: false, reason: 'failed' }),
    view: async (id, path): Promise<ReportFileView> => {
      const entry = kept.get(id)
      const info = entry?.files.find((file) => file.path === path)
      if (!entry || !info) throw new Error('This report is no longer prepared')
      if (info.kind === 'binary') return { kind: 'binary' }
      const file = (await zipOf(entry)).file(path)
      if (!file) throw new Error('The bundle has no such file')
      if (info.kind === 'image') {
        return { kind: 'image', dataUrl: `data:image/png;base64,${await file.async('base64')}` }
      }
      const text = await file.async('string')
      return { kind: 'text', text: text.slice(0, VIEW_CHARS), truncated: text.length > VIEW_CHARS }
    },
    save: async (id) => {
      const entry = kept.get(id)
      if (!entry) throw new Error('This report is no longer prepared')
      const name = `kettu-report-${new Date().toISOString().slice(0, 10)}.zip`
      downloadFile(new Blob([entry.bytes], { type: 'application/zip' }), name)
      return name
    },
    discard: async (id) => void kept.delete(id),
    submit: async (id) => {
      const entry = kept.get(id)
      if (!entry) return { ok: false, reason: 'failed' }
      return reportSubmitResult(await admin('host.submitReport', { ref: entry.ref }))
    },
    // Recording steps lives on desktop hosts; unexpected-quit notices stay on the desktop app.
    recording: async () => (await options?.diagnosticsStatus?.())?.recording ?? null,
    record: async (on) => {
      if (on) {
        const status = await admin('diagnostics.startRecording')
        await options?.onDiagnosticsUpdate?.(status)
        return status.recording
      }
      const result = await admin('diagnostics.stopRecording')
      await options?.onDiagnosticsUpdate?.(result.status)
      if (result.span) options?.onRecorded?.(result.span)
      return null
    },
    onRecording: (listener) =>
      options?.onDiagnosticsChanged?.((status) => listener(status.recording)) ?? (() => {}),
    crashNotice: async () => null,
    dismissCrashNotice: async () => {},
  }
}
