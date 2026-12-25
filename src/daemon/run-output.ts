// One-line startup and exit messages printed by `kettu run`, masked with the process log redactor.

import { redactLogText } from '@shared/log/process-log'
import { listenText, type DirectListen } from '@shared/remote/listen'
import { orderedEnabledOwnRelays, type SettingsFile } from '@shared/settings'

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
