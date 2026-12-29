// Problem reports on the desktop app: the bundles the agent host builds, kept until the user saves,
// submits or drops them, a bundle another host built for this window, the window's screenshot, and
// the recording of steps to reproduce.

import { randomUUID } from 'node:crypto'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { crc32 } from 'node:zlib'
import { app, type BrowserWindow, dialog, type NativeImage } from 'electron'
import type JSZip from 'jszip'
import {
  ensurePrivateFolder,
  PRIVATE_FILE_MODE,
  tightenDir,
  tightenFile,
} from '@shared/log/make-folder'
import { flushLog } from '@shared/log/process-log'
import { bundleForDevice, ReportShelf } from '@shared/log/report-bundle'
import {
  isReportPath,
  RECORDING_MAX_MS,
  REMOTE_REPORT_MAX_BYTES,
  REPORT_MAX_BYTES,
  reportFileKind,
  type PreparedReport,
  type ReportFileInfo,
  type ReportFileView,
  type ReportRequest,
  type ReportSubmitFailure,
  type ReportSubmitResult,
} from '@shared/report'
import type { SettingsFile } from '@shared/settings'
import type { ReportRecording } from '@shared/ipc'
import type { DeviceReport } from '@shared/remote/host-admin'
import type { ReportUpload } from './account/service'
import { copyExportFileAtomic } from './export-write'
import { t } from './i18n'
import { liveContents } from './live-contents'
import { createLogger } from './log'
import { setPerfRecording } from './perf'

const log = createLogger('report')

// What the dialog shows of one text file; saving still takes all of it.
const VIEW_CHARS = 2 * 1024 * 1024
const MAX_FILES = 2_000

/** Uncompressed-size limits enforced when adopting or viewing report archives. */
export const REMOTE_REPORT_MAX_ENTRY_BYTES = 64 * 1024 * 1024
export const REMOTE_REPORT_MAX_TOTAL_BYTES = 128 * 1024 * 1024
export const REPORT_VIEW_IMAGE_MAX_BYTES = 20 * 1024 * 1024

export interface ReportZipLimits {
  maxFiles: number
  maxEntryBytes: number
  maxTotalBytes: number
  maxViewChars: number
  maxViewImageBytes: number
}

const DEFAULT_REPORT_ZIP_LIMITS: ReportZipLimits = {
  maxFiles: MAX_FILES,
  maxEntryBytes: REMOTE_REPORT_MAX_ENTRY_BYTES,
  maxTotalBytes: REMOTE_REPORT_MAX_TOTAL_BYTES,
  maxViewChars: VIEW_CHARS,
  maxViewImageBytes: REPORT_VIEW_IMAGE_MAX_BYTES,
}

// What JSZip read from the central directory for an entry; its typings omit `_data` and
// `internalStream`. For 0-byte entries JSZip replaces the CompressedObject with a Promise,
// leaving both `uncompressedSize` and `crc32` undefined.
interface DeclaredZipEntry {
  _data?: { uncompressedSize?: number; crc32?: number }
  unsafeOriginalName?: string
  internalStream(type: 'uint8array'): JSZip.JSZipStreamHelper<Uint8Array>
}

function declaredUncompressedSize(entry: JSZip.JSZipObject): number | undefined {
  return (entry as unknown as DeclaredZipEntry)._data?.uncompressedSize
}

function declaredCrc32(entry: JSZip.JSZipObject): number | undefined {
  return (entry as unknown as DeclaredZipEntry)._data?.crc32
}

function hasSafeReportPath(entry: JSZip.JSZipObject): boolean {
  const original = (entry as unknown as DeclaredZipEntry).unsafeOriginalName
  return isReportPath(entry.name) && (original === undefined || isReportPath(original))
}

function assertDeclaredEntrySize(entry: JSZip.JSZipObject, maxBytes: number): number | undefined {
  const declared = declaredUncompressedSize(entry)
  if (declared === undefined) return undefined
  if (typeof declared !== 'number' || !Number.isFinite(declared) || declared < 0) {
    throw new ReportError('failed', 'The bundle is not a zip')
  }
  if (declared > maxBytes) {
    throw new ReportError('too_large', 'The report is too large')
  }
  return declared
}

/** Streams an entry without buffering it, checking size cap and CRC32. */
function measureEntryUncompressedSize(entry: JSZip.JSZipObject, maxBytes: number): Promise<number> {
  assertDeclaredEntrySize(entry, maxBytes)
  const expectedCrc = declaredCrc32(entry)
  return new Promise((resolve, reject) => {
    let size = 0
    let crc = 0
    let settled = false
    const stream = (entry as unknown as DeclaredZipEntry).internalStream('uint8array')
    const stop = (error: Error): void => {
      settled = true
      stream.pause()
      reject(error)
    }
    stream.on('data', (chunk) => {
      if (settled) return
      size += chunk.byteLength
      if (size > maxBytes) {
        stop(new ReportError('too_large', 'The report is too large'))
        return
      }
      crc = crc32(chunk, crc)
    })
    stream.on('error', () => {
      if (!settled) stop(new ReportError('failed', 'The bundle is not a zip'))
    })
    stream.on('end', () => {
      if (settled) return
      const validCrc =
        typeof expectedCrc === 'number'
          ? expectedCrc >>> 0 === crc >>> 0
          : expectedCrc === undefined && size === 0
      if (!validCrc) {
        stop(new ReportError('failed', 'The bundle is not a zip'))
        return
      }
      settled = true
      resolve(size)
    })
    stream.resume()
  })
}

/** Inflates an entry into memory only up to `maxBytes`, aborting early if exceeded. */
function inflateEntryBounded(entry: JSZip.JSZipObject, maxBytes: number): Promise<Buffer> {
  assertDeclaredEntrySize(entry, maxBytes)
  const expectedCrc = declaredCrc32(entry)
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = []
    let size = 0
    let crc = 0
    let settled = false
    const stream = (entry as unknown as DeclaredZipEntry).internalStream('uint8array')
    const stop = (error: Error): void => {
      settled = true
      chunks.length = 0
      stream.pause()
      reject(error)
    }
    stream.on('data', (chunk) => {
      if (settled) return
      size += chunk.byteLength
      if (size > maxBytes) {
        stop(new ReportError('too_large', 'The file is too large to view'))
        return
      }
      crc = crc32(chunk, crc)
      chunks.push(chunk)
    })
    stream.on('error', () => {
      if (!settled) stop(new ReportError('failed', 'The bundle is not a zip'))
    })
    stream.on('end', () => {
      if (settled) return
      const validCrc =
        typeof expectedCrc === 'number'
          ? expectedCrc >>> 0 === crc >>> 0
          : expectedCrc === undefined && size === 0
      if (!validCrc) {
        stop(new ReportError('failed', 'The bundle is not a zip'))
        return
      }
      settled = true
      resolve(Buffer.concat(chunks, size))
    })
    stream.resume()
  })
}

/**
 * Streams a text entry and stops inflating as soon as `maxChars` UTF-16 code units are exceeded,
 * while also rejecting entries whose declared or read size exceeds `maxEntryBytes`.
 */
function readTextPreviewBounded(
  entry: JSZip.JSZipObject,
  maxChars: number,
  maxEntryBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  assertDeclaredEntrySize(entry, maxEntryBytes)
  const maxPreviewBytes = Math.min(maxEntryBytes, maxChars * 3 + 4)
  return new Promise((resolve, reject) => {
    const decoder = new TextDecoder('utf-8')
    const parts: string[] = []
    let totalChars = 0
    let inflatedBytes = 0
    let settled = false
    const stream = (entry as unknown as DeclaredZipEntry).internalStream('uint8array')
    const finish = (result: { text: string; truncated: boolean }): void => {
      settled = true
      stream.pause()
      resolve(result)
    }
    const fail = (error: Error): void => {
      settled = true
      parts.length = 0
      stream.pause()
      reject(error)
    }
    stream.on('data', (chunk) => {
      if (settled || chunk.byteLength === 0) return
      if (totalChars >= maxChars) {
        finish({ text: parts.join(''), truncated: true })
        return
      }
      inflatedBytes += chunk.byteLength
      if (inflatedBytes > maxEntryBytes) {
        fail(new ReportError('too_large', 'The file is too large to view'))
        return
      }
      const decoded = decoder.decode(chunk, { stream: true })
      if (totalChars + decoded.length > maxChars) {
        parts.push(decoded.slice(0, maxChars - totalChars))
        finish({ text: parts.join(''), truncated: true })
        return
      }
      if (decoded.length > 0) {
        parts.push(decoded)
        totalChars += decoded.length
      }
      if (inflatedBytes > maxPreviewBytes) {
        const tail = decoder.decode()
        if (tail.length > 0) parts.push(tail.slice(0, Math.max(0, maxChars - totalChars)))
        finish({ text: parts.join(''), truncated: true })
      }
    })
    stream.on('error', () => {
      if (!settled) fail(new ReportError('failed', 'The bundle is not a zip'))
    })
    stream.on('end', () => {
      if (settled) return
      const tail = decoder.decode()
      if (totalChars + tail.length > maxChars) {
        parts.push(tail.slice(0, maxChars - totalChars))
        finish({ text: parts.join(''), truncated: true })
        return
      }
      if (tail.length > 0) parts.push(tail)
      finish({ text: parts.join(''), truncated: false })
    })
    stream.resume()
  })
}

export class ReportError extends Error {
  constructor(
    readonly code: 'too_large' | 'failed' | 'not_found',
    message: string,
  ) {
    super(message)
  }
}

export interface ReportDeps {
  /** The agent host's bundle, which it writes under the folder's parent. */
  build(params: {
    request: ReportRequest
    parent: Record<string, unknown>
    settings: SettingsFile | null
    crashDir: string | null
    screenshot: string | null
  }): Promise<
    | { ok: true; file: string; files: ReportFileInfo[]; size: number }
    | { ok: false; reason: 'too_large' | 'failed'; message: string }
  >
  parent(): Record<string, unknown>
  settings(): SettingsFile
  /** Turns detailed records on until `until`, or off with null. */
  setVerbose(until: number | null): void
  verboseUntil(): number | null
  onRecording(recording: ReportRecording | null): void
  /** A recording ended: the dialog opens with its span. */
  onRecorded(span: { from: number; to: number }): void
  /** Submits with this computer's sign-in; null for its id once it is. */
  submit(
    upload: ReportUpload,
  ): Promise<{ ok: true; id: string } | { ok: false; reason: ReportSubmitFailure }>
  /** This app's version and system, as a bug report names them. */
  about(): Promise<{ version: string; system: string }>
}

export class Reports {
  private readonly shelf: ReportShelf
  /** The zips read to show their files, by the shelf's ids. */
  private readonly zips = new Map<string, JSZip>()
  private readonly shots = new Map<number, NativeImage>()
  private recording:
    | (ReportRecording & {
        verboseBefore: number | null
        source: 'local' | 'remote'
      })
    | null = null
  private recordingTimer: NodeJS.Timeout | null = null

  private readonly limits: ReportZipLimits

  constructor(
    private readonly deps: ReportDeps,
    readonly folder = path.join(app.getPath('userData'), 'reports'),
    limits?: Partial<ReportZipLimits>,
  ) {
    this.limits = { ...DEFAULT_REPORT_ZIP_LIMITS, ...limits }
    this.shelf = new ReportShelf(folder, (id) => this.zips.delete(id))
  }

  /** Bundles a run before left behind, which nobody can save any more. */
  async clearFolder(): Promise<void> {
    await tightenDir(this.folder)
    const names = await readdir(this.folder).catch(() => [] as string[])
    await Promise.all(
      names.map((name) => rm(path.join(this.folder, name), { force: true }).catch(() => {})),
    )
  }

  /**
   * The window as it looks now, before the dialog covers it; kept for its next bundle, and encoded
   * only then so the dialog opens without waiting for it.
   */
  async capture(window: BrowserWindow): Promise<void> {
    const image = await liveContents(window)?.capturePage()
    if (!image) return
    this.shots.set(window.id, image)
    window.once('closed', () => this.shots.delete(window.id))
  }

  /** This computer's bundle, built by its agent host. */
  async prepare(window: BrowserWindow | null, request: ReportRequest): Promise<PreparedReport> {
    const built = await this.build(request, window)
    return this.keep(built.file, built.files, built.size, request)
  }

  /** The bundle for a device of the owner's: the zip itself, kept here for it to submit. */
  async forDevice(request: ReportRequest): Promise<DeviceReport> {
    await flushLog()
    const built = await this.deps.build({
      request: { ...request, extras: request.extras.filter((extra) => extra !== 'screenshot') },
      parent: this.deps.parent(),
      settings: this.deps.settings(),
      crashDir: app.getPath('crashDumps'),
      screenshot: null,
    })
    if (!built.ok) log.warn(`No problem report for a device: ${built.message}`)
    return bundleForDevice(built, request, this.shelf)
  }

  /** A bundle another host built, checked and kept like this computer's. */
  async adopt(zip: unknown): Promise<PreparedReport> {
    if (typeof zip !== 'string' || zip.length > (REMOTE_REPORT_MAX_BYTES * 4) / 3 + 4) {
      throw new ReportError('failed', 'The bundle is not one a host sends')
    }
    const bytes = Buffer.from(zip, 'base64')
    if (bytes.byteLength > REMOTE_REPORT_MAX_BYTES) {
      throw new ReportError('too_large', 'The report is too large')
    }
    let parsed: JSZip
    try {
      const { default: JSZip } = await import('jszip')
      parsed = await JSZip.loadAsync(bytes, { checkCRC32: false })
    } catch {
      throw new ReportError('failed', 'The bundle is not a zip')
    }
    const allEntries = Object.values(parsed.files)
    if (allEntries.length > this.limits.maxFiles) {
      throw new ReportError('failed', 'The bundle holds files a report does not')
    }
    const entries = allEntries.filter((entry) => !entry.dir)
    if (!entries.every(hasSafeReportPath)) {
      throw new ReportError('failed', 'The bundle holds files a report does not')
    }
    let declaredTotal = 0
    for (const entry of entries) {
      const declared = assertDeclaredEntrySize(entry, this.limits.maxEntryBytes)
      if (declared !== undefined) {
        declaredTotal += declared
        if (declaredTotal > this.limits.maxTotalBytes) {
          throw new ReportError('too_large', 'The report is too large')
        }
      }
    }
    const files: ReportFileInfo[] = []
    let totalUncompressed = 0
    for (const entry of entries) {
      const remaining = this.limits.maxTotalBytes - totalUncompressed
      const entryCap = Math.min(this.limits.maxEntryBytes, remaining)
      // Stream-inflate without buffering the entry, enforcing per-entry and cumulative caps.
      const size = await measureEntryUncompressedSize(entry, entryCap)
      totalUncompressed += size
      files.push({ path: entry.name, size, kind: reportFileKind(entry.name) })
    }
    await ensurePrivateFolder(this.folder)
    const file = path.join(this.folder, `${randomUUID()}.zip`)
    await writeFile(file, bytes, { mode: PRIVATE_FILE_MODE })
    await tightenFile(file)
    const prepared = this.keep(file, files, bytes.byteLength, null)
    this.zips.set(prepared.id, parsed)
    return prepared
  }

  async view(id: unknown, filePath: unknown): Promise<ReportFileView> {
    const kept = this.shelf.get(id)
    if (!kept) throw new ReportError('not_found', t('report.gone'))
    const info = kept.files.find((file) => file.path === filePath)
    if (!info) throw new ReportError('not_found', t('report.noFile'))
    let zip = this.zips.get(id as string)
    if (!zip) {
      const raw = await readFile(kept.file)
      if (raw.byteLength > REPORT_MAX_BYTES) {
        throw new ReportError('too_large', 'The report is too large')
      }
      const { default: JSZip } = await import('jszip')
      zip = await JSZip.loadAsync(raw, { checkCRC32: false })
      if (this.shelf.get(id)) this.zips.set(id as string, zip)
    }
    const entry = zip.file(info.path)
    if (!entry) throw new ReportError('not_found', t('report.noFile'))
    if (info.kind === 'binary') return { kind: 'binary' }
    if (info.kind === 'image') {
      const data = await inflateEntryBounded(entry, this.limits.maxViewImageBytes)
      return { kind: 'image', dataUrl: `data:image/png;base64,${data.toString('base64')}` }
    }
    const preview = await readTextPreviewBounded(
      entry,
      this.limits.maxViewChars,
      this.limits.maxEntryBytes,
    )
    return {
      kind: 'text',
      text: preview.text,
      truncated: preview.truncated,
    }
  }

  /** Asks where to save the zip, warning that a public issue lets anyone download it. */
  async save(window: BrowserWindow | null, id: unknown): Promise<string | null> {
    const kept = this.shelf.get(id)
    if (!kept) throw new ReportError('not_found', t('report.gone'))
    const options: Electron.SaveDialogOptions = {
      title: t('dialogs.saveReport'),
      message: t('dialogs.saveReportWarning'),
      defaultPath: path.join(app.getPath('downloads'), `kettu-report-${stamp(new Date())}.zip`),
      filters: [{ name: 'Zip', extensions: ['zip'] }],
    }
    const result = window
      ? await dialog.showSaveDialog(window, options)
      : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return null
    await copyExportFileAtomic(kept.file, result.filePath, { mode: PRIVATE_FILE_MODE })
    log.info('Saved a problem report', { files: kept.files.length, size: kept.size })
    return result.filePath
  }

  discard(id: unknown): void {
    this.shelf.drop(id)
  }

  /**
   * Submits a bundle this computer built, as the user reviewed it, with this computer's sign-in.
   * One another host built is that host's to submit.
   */
  async submit(id: unknown): Promise<ReportSubmitResult> {
    const kept = this.shelf.get(id)
    if (!kept?.request) return { ok: false, reason: 'failed' }
    const [bytes, about] = await Promise.all([readFile(kept.file), this.deps.about()])
    const result = await this.deps.submit({
      bundle: new Uint8Array(bytes),
      description: kept.request.description,
      version: about.version,
      platform: about.system,
    })
    if (!result.ok) return result
    log.info('Submitted a problem report', { id: result.id, size: kept.size })
    return { ok: true, id: result.id, ...about }
  }

  recordingState(): ReportRecording | null {
    if (!this.recording) return null
    const { startedAt, endsAt } = this.recording
    return { startedAt, endsAt }
  }

  /**
   * Starts recording steps to reproduce: detailed records on, the start marked in the log, and an
   * end at most 30 minutes on, when the dialog opens with the span.
   */
  startRecording(source: 'local' | 'remote' = 'local'): ReportRecording {
    if (this.recording) return this.recordingState()!
    const startedAt = Date.now()
    const verboseBefore = this.deps.verboseUntil()
    const endsAt = startedAt + RECORDING_MAX_MS
    if (verboseBefore === null || verboseBefore < endsAt) this.deps.setVerbose(endsAt)
    this.recording = { startedAt, endsAt, verboseBefore, source }
    setPerfRecording(true)
    log.info('Recording steps to reproduce: started', { source })
    this.recordingTimer = setTimeout(() => {
      this.stopRecording('timeout')
    }, RECORDING_MAX_MS)
    this.recordingTimer.unref()
    this.deps.onRecording(this.recordingState())
    return this.recordingState()!
  }

  /**
   * Ends the recording, puts detailed records back as they were, and returns the recorded span.
   * Opens the local report dialog when stopped locally, or when a locally started recording times
   * out; remote callers open the report dialog on their own device with the returned span.
   */
  stopRecording(
    source: 'local' | 'remote' | 'timeout' = 'local',
  ): { from: number; to: number } | null {
    const recording = this.recording
    if (!recording) return null
    if (this.recordingTimer) clearTimeout(this.recordingTimer)
    this.recordingTimer = null
    this.recording = null
    setPerfRecording(false)
    const now = Date.now()
    log.info('Recording steps to reproduce: stopped', { source })
    const before = recording.verboseBefore
    this.deps.setVerbose(before !== null && before > now ? before : null)
    this.deps.onRecording(null)
    const span = { from: recording.startedAt, to: now }
    if (source === 'local' || (source === 'timeout' && recording.source === 'local')) {
      this.deps.onRecorded(span)
    }
    return span
  }

  private async build(request: ReportRequest, window: BrowserWindow | null) {
    await flushLog()
    const result = await this.deps.build({
      request,
      parent: this.deps.parent(),
      settings: this.deps.settings(),
      crashDir: app.getPath('crashDumps'),
      screenshot:
        window && request.extras.includes('screenshot')
          ? (this.shots.get(window.id)?.toPNG().toString('base64') ?? null)
          : null,
    })
    if (!result.ok) {
      log.warn(`No problem report: ${result.message}`)
      throw new ReportError(result.reason, result.message)
    }
    // The host writes nowhere else; anything outside the folder is refused, not read.
    if (path.dirname(path.resolve(result.file)) !== path.resolve(this.folder)) {
      throw new ReportError('failed', 'The host put the bundle somewhere else')
    }
    if (result.size > REPORT_MAX_BYTES) {
      await rm(result.file, { force: true }).catch(() => {})
      throw new ReportError('too_large', 'The report is too large')
    }
    return result
  }

  private keep(
    file: string,
    files: ReportFileInfo[],
    size: number,
    request: ReportRequest | null,
  ): PreparedReport {
    const id = this.shelf.put({ file, files, size, request })
    if (id === null) throw new ReportError('failed', 'The bundle is somewhere else')
    return { id, files, size }
  }
}

function stamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}
