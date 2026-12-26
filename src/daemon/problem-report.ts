// Problem reports on the daemon: its own part of the bundle, which its agent host builds, or which
// the daemon builds from the log files alone while that host is down or the daemon is not running.

import { readFile, rm, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { tightenDir } from '@shared/log/make-folder'
import { flushLog, logFolder, redactLogText } from '@shared/log/process-log'
import { writeReport } from '@shared/log/report-bundle'
import type { ReportBuildResult, ReportRequest, ReportSubmitResult } from '@shared/report'
import type { SettingsFile } from '@shared/settings'
import type { HostName, HostStatus } from './control'
import { inspectSettingsFile } from '../main/settings'
import { nodeSystemNameForRun } from '../main/system-name'
import type { Hosts } from './hosts'
import type { DaemonSignIn } from './sign-in'

export interface ReportSettingsStatus {
  status: 'corrupt' | 'invalid' | 'unreadable' | 'newer-version'
  usingDefaults: boolean
  partialDefaults?: boolean
  note: string
}

export interface InspectedReportSettings {
  settings: SettingsFile
  status: ReportSettingsStatus | null
  /** Human-readable stderr warning without raw file contents or paths, or null when valid. */
  warning: string | null
}

const WHOLE_FILE_INVALID_PROBLEMS = new Set([
  'The file is not a JSON object',
  '"version" is missing or invalid',
])

const UNREADABLE_SETTINGS_STATUS: ReportSettingsStatus = {
  status: 'unreadable',
  usingDefaults: true,
  note: 'settings.json could not be read; settings.json in this report holds default settings, not the file on disk.',
}

/**
 * Inspects `settings.json` for a problem report without modifying the file on disk and without
 * embedding raw file contents, parser snippets, or paths in the report or stderr warning.
 */
export async function inspectReportSettings(dataPath: string): Promise<InspectedReportSettings> {
  const inspected = await inspectSettingsFile(dataPath)
  if (inspected.kind === 'ok' || inspected.kind === 'missing') {
    return { settings: inspected.settings, status: null, warning: null }
  }
  if (inspected.kind === 'corrupt') {
    return {
      settings: { ...inspected.settings, unread: true },
      status: {
        status: 'corrupt',
        usingDefaults: true,
        note: 'settings.json could not be parsed as JSON; settings.json in this report holds default settings, not the unreadable file on disk.',
      },
      warning:
        'settings.json could not be read (invalid JSON); the report holds default settings instead',
    }
  }
  if (inspected.kind === 'failed') {
    return {
      settings: { ...inspected.settings, unread: true },
      status: UNREADABLE_SETTINGS_STATUS,
      warning: 'settings.json could not be read; the report holds default settings instead',
    }
  }
  if (inspected.kind === 'invalid') {
    const wholeFile = inspected.problems.some((problem) => WHOLE_FILE_INVALID_PROBLEMS.has(problem))
    if (wholeFile) {
      return {
        settings: { ...inspected.settings, unread: true },
        status: {
          status: 'invalid',
          usingDefaults: true,
          note: 'settings.json is not a valid settings file; settings.json in this report holds default settings, not the unreadable file on disk.',
        },
        warning: 'settings.json is invalid; the report holds default settings instead',
      }
    }
    return {
      settings: inspected.settings,
      status: {
        status: 'invalid',
        usingDefaults: false,
        partialDefaults: true,
        note: 'settings.json had invalid entries; those entries in this report were replaced with default values.',
      },
      warning:
        'settings.json had invalid entries; those entries in the report were replaced with defaults',
    }
  }
  return {
    settings: inspected.settings,
    status: {
      status: 'newer-version',
      usingDefaults: false,
      ...(inspected.problems.length > 0 ? { partialDefaults: true } : {}),
      note: 'settings.json comes from a newer version of Kettu; unrecognized entries in this report may use default values.',
    },
    warning:
      'settings.json comes from a newer version of Kettu; some settings in the report may be defaults',
  }
}

/** Where bundles wait for the CLI or a device to take them. */
export function reportsFolder(dataPath: string): string {
  return path.join(dataPath, 'reports')
}

/** The daemon's own facts: versions, the system and its hosts' state. */
export function daemonPart(
  version: string,
  hosts: Record<HostName | 'remote', HostStatus> | null,
  settingsStatus?: ReportSettingsStatus | null,
): Record<string, unknown> {
  return {
    daemon: { version, running: hosts !== null },
    versions: { node: process.versions.node, v8: process.versions.v8 },
    platform: process.platform,
    arch: process.arch,
    osVersion: os.release(),
    environment: { PATH: process.env.PATH ?? null, SHELL: process.env.SHELL ?? null },
    hosts,
    ...(settingsStatus ? { settingsStatus } : {}),
  }
}

/** Builds the bundle from the log files alone, into `dir`. */
export function logsOnlyReport(
  request: ReportRequest,
  parent: Record<string, unknown>,
  settings: SettingsFile | null,
  logDir: string | null,
  dir: string,
): Promise<ReportBuildResult> {
  return writeReport(
    {
      request,
      now: Date.now(),
      parent,
      settings,
      host: null,
      logDir,
      crashDir: null,
      screenshot: null,
      redact: redactLogText,
    },
    dir,
  )
}

/** The running daemon's bundle, built by the agent host while it runs. */
export async function daemonReport(
  hosts: Pick<Hosts, 'status' | 'agentReady' | 'report'>,
  options: { version: string; dataPath: string; settings: SettingsFile },
  request: ReportRequest,
): Promise<ReportBuildResult> {
  // No window to capture.
  const asked = { ...request, extras: request.extras.filter((extra) => extra !== 'screenshot') }
  const parent = daemonPart(
    options.version,
    hosts.status(),
    options.settings.unread ? UNREADABLE_SETTINGS_STATUS : null,
  )
  await flushLog()
  if (hosts.agentReady()) {
    return hosts.report({
      request: asked,
      parent,
      settings: options.settings,
      crashDir: null,
      screenshot: null,
    })
  }
  return logsOnlyReport(
    asked,
    parent,
    options.settings,
    logFolder(),
    reportsFolder(options.dataPath),
  )
}

/** Bundles a run before left behind, which nobody takes any more. */
export async function clearReports(dataPath: string): Promise<void> {
  const dir = reportsFolder(dataPath)
  await tightenDir(dir)
  const names = await readdir(dir).catch(() => [] as string[])
  await Promise.all(names.map((name) => rm(path.join(dir, name), { force: true }).catch(() => {})))
}

/** Submits a built bundle, as it was reviewed, with the daemon's sign-in. */
export async function submitBundle(
  file: string,
  description: string,
  version: string,
  signIn: Pick<DaemonSignIn, 'submitReport'>,
): Promise<ReportSubmitResult> {
  const [bytes, system] = await Promise.all([readFile(file), nodeSystemNameForRun()])
  const result = await signIn.submitReport({
    bundle: new Uint8Array(bytes),
    description,
    version,
    platform: system,
  })
  return result.ok ? { ...result, version, system } : result
}

/**
 * Submits a built bundle from a one-shot CLI invocation, flushing any rotated refresh token
 * retained in memory before notifying a running daemon to reload `account.json` and exiting.
 */
export async function submitCliBundle(options: {
  file: string
  description: string
  version: string
  signIn: Pick<DaemonSignIn, 'submitReport' | 'flush'>
  notifyDaemon: () => Promise<unknown>
  warn: (message: string) => void
  flushTimeoutMs?: number
}): Promise<ReportSubmitResult> {
  try {
    return await submitBundle(options.file, options.description, options.version, options.signIn)
  } finally {
    const flushed = await Promise.resolve()
      .then(() => options.signIn.flush(options.flushTimeoutMs))
      .catch(() => false)
    if (!flushed) {
      options.warn(
        'Could not save the refreshed sign-in token before exiting; if the next command signs out, run kettu login again',
      )
    }
    // Submitting from the CLI may have rotated or cleared the stored refresh token; notify a
    // running daemon after flushing so it reloads the newest token instead of reusing the
    // superseded one.
    await options.notifyDaemon().catch(() => null)
  }
}
