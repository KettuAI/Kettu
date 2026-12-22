// Captures an area of the screen with macOS's own picker, for the composer. The picture goes to a
// file of Kettu's own, never to the clipboard or the desktop, and is gone once it was read.

import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { AreaCaptureResult } from '@shared/area-capture'
import { createLogger } from './log'

const log = createLogger('area-capture')

const SCREENCAPTURE = '/usr/sbin/screencapture'

export interface AreaCaptureDeps {
  platform: NodeJS.Platform
  /** The folder each capture gets a private folder of its own in. */
  tempDir: string
  mayRecordScreen(): boolean
  /** A capture ended with something to say; one the user cancelled is never reported. */
  onResult(): void
  /** Runs the picker, which writes `file` unless it was cancelled; resolves to its error output. */
  run?(file: string, signal: AbortSignal): Promise<string>
}

/** `-i` is the picker of the system's own shortcut: drag an area, Space for a window, Esc to cancel. */
function runScreencapture(file: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(SCREENCAPTURE, ['-i', '-t', 'png', file], { signal }, (error, _stdout, stderr) => {
      // A cancelled picker may exit with a code of its own; only one that never ran is an error.
      if (error && typeof error.code !== 'number') reject(error)
      else resolve(stderr)
    })
  })
}

export class AreaCapture {
  private running: AbortController | null = null
  private readonly results: AreaCaptureResult[] = []

  constructor(private readonly deps: AreaCaptureDeps) {}

  /** Opens the picker, unless one is open already. */
  async start(): Promise<void> {
    if (this.deps.platform !== 'darwin' || this.running) return
    const running = new AbortController()
    this.running = running
    try {
      // Without the permission the picker would show only the desktop picture, and macOS would ask
      // for it again at every press.
      const result: AreaCaptureResult | null = this.deps.mayRecordScreen()
        ? await this.capture(running.signal)
        : { kind: 'no-permission' }
      if (!result || running.signal.aborted) return
      this.results.push(result)
      this.deps.onResult()
    } finally {
      this.running = null
    }
  }

  /** The oldest result the page has not had yet. */
  take(): AreaCaptureResult | null {
    return this.results.shift() ?? null
  }

  dispose(): void {
    this.running?.abort()
  }

  private async capture(signal: AbortSignal): Promise<AreaCaptureResult | null> {
    let folder: string | null = null
    try {
      folder = await mkdtemp(join(this.deps.tempDir, 'kettu-capture-'))
      if (signal.aborted) return null
      const file = join(folder, 'area.png')
      const problem = await (this.deps.run ?? runScreencapture)(file, signal)
      const png = await readFile(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (png && png.byteLength > 0) return { kind: 'captured', png: new Uint8Array(png) }
      // Esc leaves no file and says nothing; a capture that failed names the reason.
      if (!/could not create image/i.test(problem)) return null
      log.warn(`The system could not capture the area: ${problem.trim()}`)
      return { kind: 'failed' }
    } catch (error) {
      if (signal.aborted) return null
      log.warn(`Could not capture an area of the screen: ${String(error)}`)
      return { kind: 'failed' }
    } finally {
      if (folder) {
        await rm(folder, { recursive: true, force: true }).catch((error: unknown) =>
          log.warn(`Could not remove a capture's folder: ${String(error)}`),
        )
      }
    }
  }
}
