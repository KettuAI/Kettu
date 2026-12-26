// One-line startup/exit messages printed by `kettu run` and in-place size capping for macOS
// launchd's `service-output.log`.

import fs from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { PRIVATE_FILE_MODE } from '@shared/log/make-folder'
import { LOG_LIMITS, redactLogText } from '@shared/log/process-log'
import { listenText, type DirectListen } from '@shared/remote/listen'
import { orderedEnabledOwnRelays, type SettingsFile } from '@shared/settings'

/** How often a long-running macOS daemon checks `service-output.log` for size capping. */
export const SERVICE_OUTPUT_TRIM_INTERVAL_MS = 30 * 60 * 1000

export interface DaemonStartupSummary {
  version: string
  pid: number
  dataPath: string
  controlSocket: string
  directPort: number | null
  directEnabled: boolean
  directListen: DirectListen | null
}

/** Builds the startup summary from daemon options and active remote settings. */
export function buildDaemonStartupSummary(input: {
  version: string
  pid: number
  dataPath: string
  controlSocket: string
  remote: SettingsFile['remote']
  signedIn: boolean
  accessKeys: Readonly<Record<string, string>>
}): DaemonStartupSummary {
  const hasOwnRelay = orderedEnabledOwnRelays(input.remote).some((entry) =>
    Boolean(input.accessKeys[entry.id]),
  )
  const relayUsed = (input.remote.relay && input.signedIn) || hasOwnRelay
  return {
    version: input.version,
    pid: input.pid,
    dataPath: input.dataPath,
    controlSocket: input.controlSocket,
    directPort: input.remote.direct.port,
    directEnabled: relayUsed ? input.remote.direct.enabled : true,
    directListen: input.remote.direct.listen ?? null,
  }
}

/** Formats the one-line startup summary printed by `kettu run`, using the process log redactor. */
export function formatDaemonStartLine(
  summary: DaemonStartupSummary,
  redact: (text: string) => string = redactLogText,
): string {
  let listen: string
  if (!summary.directEnabled || summary.directPort === null) {
    listen = 'direct off'
  } else if (summary.directListen !== null && summary.directListen.length === 0) {
    listen = 'direct off (no listen addresses)'
  } else if (summary.directListen === null) {
    listen = `*:${summary.directPort}`
  } else {
    listen = summary.directListen
      .map((entry) => {
        if ('address' in entry) {
          const host = entry.address.includes(':') ? `[${entry.address}]` : entry.address
          return `${host}:${summary.directPort}`
        }
        return `${listenText(entry)}:${summary.directPort}`
      })
      .join(', ')
  }
  return redact(
    `Kettu daemon ${summary.version} listening on ${listen} (control: ${summary.controlSocket}), data in ${summary.dataPath}\n`,
  )
}

/** Formats the one-line exit summary printed by `kettu run`, using the process log redactor. */
export function formatDaemonStopLine(
  reason: string,
  redact: (text: string) => string = redactLogText,
): string {
  return redact(`Kettu daemon stopped (${reason})\n`)
}

export interface TrimServiceOutputLogOptions {
  /** Size threshold above which the file is truncated in place. Defaults to `LOG_LIMITS.serviceOutputBytes`. */
  maxBytes?: number
  /** Trailing bytes retained when trimming. Defaults to half of `maxBytes`. */
  keepBytes?: number
}

function trimLeadingPartialLine(tail: Buffer): Buffer {
  const nl = tail.indexOf(0x0a)
  if (nl >= 0 && nl + 1 < tail.length) return tail.subarray(nl + 1)
  // Avoid starting in the middle of a multi-byte UTF-8 sequence when no earlier newline exists.
  let start = 0
  while (start < tail.length && start < 3 && (tail[start]! & 0xc0) === 0x80) {
    start++
  }
  return start > 0 ? tail.subarray(start) : tail
}

/**
 * Truncates macOS launchd's `service-output.log` in place when it exceeds `maxBytes`, keeping the
 * most recent tail while preserving the inode that launchd keeps open. Never renames, deletes, or
 * follows symlinks.
 */
export async function trimServiceOutputLog(
  filePath: string,
  options?: TrimServiceOutputLogOptions,
): Promise<boolean> {
  const maxBytes = options?.maxBytes ?? LOG_LIMITS.serviceOutputBytes
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return false
  const keepBytes = Math.min(maxBytes, Math.max(0, Math.floor(options?.keepBytes ?? maxBytes / 2)))
  try {
    const pre = await lstat(filePath)
    if (pre.isSymbolicLink() || !pre.isFile() || pre.size <= maxBytes) return false
    const flags = fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0)
    const handle = await open(filePath, flags)
    try {
      const info = await handle.stat()
      if (process.platform !== 'win32' && (info.mode & 0o777) !== PRIVATE_FILE_MODE) {
        await handle.chmod(PRIVATE_FILE_MODE).catch(() => undefined)
      }
      if (!info.isFile() || info.size <= maxBytes) return false
      if (keepBytes === 0) {
        await handle.truncate(0)
        return true
      }
      const readLen = Math.min(keepBytes, info.size)
      const startOffset = info.size - readLen
      const buf = Buffer.allocUnsafe(readLen)
      let totalRead = 0
      while (totalRead < readLen) {
        const { bytesRead } = await handle.read(
          buf,
          totalRead,
          readLen - totalRead,
          startOffset + totalRead,
        )
        if (bytesRead <= 0) break
        totalRead += bytesRead
      }
      const kept = trimLeadingPartialLine(totalRead === readLen ? buf : buf.subarray(0, totalRead))
      let written = 0
      while (written < kept.length) {
        const { bytesWritten } = await handle.write(kept, written, kept.length - written, written)
        if (bytesWritten <= 0) break
        written += bytesWritten
      }
      await handle.truncate(written)
      return true
    } finally {
      await handle.close().catch(() => undefined)
    }
  } catch {
    return false
  }
}
