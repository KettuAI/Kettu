// The Node.js side of debug mode: a process's inspector, which hosts open when their parent asks,
// and the ports file a debug run keeps in its log folder.

import inspector from 'node:inspector'
import { rmSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { DEBUG_HOST, type DebugStatus } from '../debug'
import { ensurePrivateFolder, PRIVATE_FILE_MODE, tightenFile } from './make-folder'
import { writeLog } from './process-log'

/** Set by a parent in a debug run, so the host it forks opens its inspector. */
export const INSPECT_ENV = 'KETTU_INSPECT'

export interface InspectorSignalTarget {
  on(signal: 'SIGUSR1', listener: () => void): unknown
  off(signal: 'SIGUSR1', listener: () => void): unknown
}

const blockedInspectorTargets = new WeakMap<
  InspectorSignalTarget,
  { listener: () => void; onSignal: (() => void) | undefined }
>()

/** Returns a callback that logs at most once when SIGUSR1 is suppressed outside `--debug`. */
export function createBlockedInspectorLogger(
  log: (message: string) => void = (message) => writeLog('warn', 'debug', message),
): () => void {
  let logged = false
  return () => {
    if (logged) return
    logged = true
    log('Ignoring SIGUSR1: Node.js inspector is only enabled with --debug')
  }
}

/**
 * Installs a POSIX SIGUSR1 listener so Node.js's built-in signal handler cannot open an
 * unauthenticated inspector on 127.0.0.1:9229 outside an explicit `--debug` run. Idempotent per
 * target; passing `onSignal` updates the notification callback without stacking listeners.
 */
export function blockInspectorSignal(
  options: {
    target?: InspectorSignalTarget
    platform?: NodeJS.Platform
    onSignal?: (() => void) | undefined
  } = {},
): () => void {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') return () => {}
  const target = options.target ?? process
  const existing = blockedInspectorTargets.get(target)
  if (existing) {
    if ('onSignal' in options) existing.onSignal = options.onSignal
    return () => {
      if (blockedInspectorTargets.get(target) !== existing) return
      target.off('SIGUSR1', existing.listener)
      blockedInspectorTargets.delete(target)
    }
  }
  const entry: { listener: () => void; onSignal: (() => void) | undefined } = {
    onSignal: options.onSignal,
    listener: () => {
      entry.onSignal?.()
    },
  }
  blockedInspectorTargets.set(target, entry)
  target.on('SIGUSR1', entry.listener)
  return () => {
    if (blockedInspectorTargets.get(target) !== entry) return
    target.off('SIGUSR1', entry.listener)
    blockedInspectorTargets.delete(target)
  }
}

/** A host tells its parent where its inspector listens. */
export interface InspectorMessage {
  type: 'debug:inspector'
  url: string
}

export function isInspectorMessage(message: unknown): message is InspectorMessage {
  if (typeof message !== 'object' || message === null) return false
  const { type, url } = message as Record<string, unknown>
  return type === 'debug:inspector' && typeof url === 'string'
}

/**
 * Opens this process's Node.js inspector on 127.0.0.1, at a port the system picks, and returns
 * its `ws://` address. It works with Electron's `--inspect` fuse off, which only stops the flags.
 */
export function openInspector(): string {
  inspector.open(0, DEBUG_HOST, false)
  const url = inspector.url()
  if (!url) throw new Error('The inspector did not open')
  return url
}

/** In a forked host: blocks SIGUSR1 inspector activation, and opens the inspector when asked. */
export function startHostInspector(): void {
  const asked = process.env[INSPECT_ENV] === '1'
  // Agents and shells get this process's environment; this is not theirs.
  delete process.env[INSPECT_ENV]
  blockInspectorSignal({ onSignal: asked ? undefined : createBlockedInspectorLogger() })
  if (!asked) return
  let url: string
  try {
    url = openInspector()
  } catch (error) {
    writeLog('error', 'debug', `Could not open the inspector: ${(error as Error).message}`)
    return
  }
  writeLog('info', 'debug', `Inspector listening on ${url}`)
  const message: InspectorMessage = { type: 'debug:inspector', url }
  const port = (process as { parentPort?: { postMessage(message: unknown): void } }).parentPort
  if (port) port.postMessage(message)
  else if (process.send) process.send(message)
}

/**
 * A debug run's ports, written to `file` whenever one changes and removed when the run ends, so
 * the file never names a port that no longer listens; without a file they are only kept here.
 */
export class DebugPortsFile {
  private readonly inspectors = new Map<string, string>()
  private cdp: DebugStatus['cdp'] = null
  private writing: Promise<void> = Promise.resolve()

  constructor(
    private readonly file: string | null,
    private readonly options: { cdp: boolean; changed?(status: DebugStatus): void },
  ) {
    if (file === null) return
    // Synchronous at exit only: nothing runs after it.
    process.once('exit', () => {
      try {
        rmSync(file, { force: true })
      } catch {
        // A file left behind is removed by the next run.
      }
    })
  }

  status(): DebugStatus {
    return {
      on: true,
      cdp: this.cdp,
      inspectors: [...this.inspectors].map(([name, url]) => ({ name, url })),
      file: this.file,
    }
  }

  setCdp(cdp: DebugStatus['cdp']): void {
    this.cdp = cdp
    this.save()
  }

  /** A process's inspector, or null once the process is gone. */
  setInspector(name: string, url: string | null): void {
    if (url === null) this.inspectors.delete(name)
    else this.inspectors.set(name, url)
    this.save()
  }

  private save(): void {
    const status = this.status()
    this.options.changed?.(status)
    const file = this.file
    if (file === null) return
    const contents = {
      // Scripts connect to a port, so anything else is none.
      ...(this.options.cdp ? { cdp: typeof status.cdp === 'number' ? status.cdp : null } : {}),
      inspectors: Object.fromEntries(this.inspectors),
    }
    this.writing = this.writing
      // The log folder is made with the first record written, which may come after this.
      .then(() => ensurePrivateFolder(dirname(file)))
      .then(() =>
        writeFile(file, `${JSON.stringify(contents, null, 2)}\n`, { mode: PRIVATE_FILE_MODE }),
      )
      .then(() => tightenFile(file))
      .catch((error: unknown) => {
        writeLog('warn', 'debug', `Could not write the ports file: ${(error as Error).message}`)
      })
  }
}

/** Removes a ports file a debug run left, as a run that ended without its exit handler does. */
export async function removePortsFile(file: string): Promise<void> {
  await rm(file, { force: true }).catch(() => undefined)
}
