// Debug mode in the app: decided once at startup from the command line, for this run only. A
// debug run opens the renderer's CDP port and main's and each host's Node.js inspector, all on
// 127.0.0.1, and lists them in the log folder and Settings › Advanced.

import { app, type RelaunchOptions } from 'electron'
import { PAGE_RECOVERY_ARG, withPageRecoveryFlag } from '@shared/page-recovery'
import { isKettuDeepLink } from '@shared/provider-links'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEBUG_ENV,
  DEBUG_OFF,
  DEBUG_PORTS_FILE,
  debugRun,
  type DebugRun,
  type DebugStatus,
} from '@shared/debug'
import {
  blockInspectorSignal,
  createBlockedInspectorLogger,
  DebugPortsFile,
  INSPECT_ENV,
  openInspector,
  removePortsFile,
} from '@shared/log/debug-inspector'
import { broadcast } from './events'
import { createLogger } from './log'
import { OPENED_AT_LOGIN_FLAG } from './login-item'

const log = createLogger('debug')

const switchValue = (name: string): string | null =>
  app.commandLine.hasSwitch(name) ? app.commandLine.getSwitchValue(name) : null

let decided: DebugRun | null = null

/** This run's debug mode, read from the command line the first time it is asked for. */
function run(): DebugRun {
  if (!decided) {
    decided = debugRun(
      {
        debug: switchValue('debug'),
        remoteDebuggingPort: switchValue('remote-debugging-port'),
        remoteDebuggingPipe: app.commandLine.hasSwitch('remote-debugging-pipe'),
        env: process.env[DEBUG_ENV],
      },
      app.isPackaged,
    )
    // Agents and shells get this process's environment; this is not theirs.
    delete process.env[DEBUG_ENV]
  }
  return decided
}

const CDP_FILE = 'DevToolsActivePort'
const CDP_TRIES = 20
const CDP_RETRY_MS = 250

let ports: DebugPortsFile | null = null
const listeners = new Set<(status: DebugStatus) => void>()

export function isDebugRun(): boolean {
  return run().on
}

/** Subscribes to changes in this run's debug mode status (CDP port and host inspectors). */
export function onDebugChanged(listener: (status: DebugStatus) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** What a second instance tells the running one, through the single-instance lock. */
export function lockData(): { debug: boolean } {
  return { debug: run().on }
}

/** Whether a second instance was started to debug. */
export function asksForDebug(data: unknown): boolean {
  return typeof data === 'object' && data !== null && (data as { debug?: unknown }).debug === true
}

/**
 * Opens what a debug run has, once this process holds the single-instance lock and before the
 * app is ready, when Chromium still reads its switches; in a normal run, removes a stale list.
 */
export function startDebugMode(logsFolder: string): void {
  const file = join(logsFolder, DEBUG_PORTS_FILE)
  const debug = run()
  delete process.env[INSPECT_ENV]
  blockInspectorSignal({
    onSignal: debug.on ? undefined : createBlockedInspectorLogger((message) => log.warn(message)),
  })
  if (!debug.on) {
    void removePortsFile(file)
    return
  }
  if (debug.problem) log.warn(`${debug.problem}; using a free port`)
  if (debug.cdp !== null) app.commandLine.appendSwitch('remote-debugging-port', String(debug.cdp))
  ports = new DebugPortsFile(file, {
    cdp: true,
    changed: (status) => {
      broadcast('debug:changed', status)
      for (const listener of listeners) listener(status)
    },
  })
  log.warn('Debug mode: debugging ports without authentication are open on 127.0.0.1')
  try {
    ports.setInspector('main', openInspector())
  } catch (error) {
    log.error('Could not open the inspector', error)
  }
  void app.whenReady().then(readCdpPort)
}

export function debugStatus(): DebugStatus {
  return ports?.status() ?? DEBUG_OFF
}

/** The environment that makes a forked host open its inspector in a debug run. */
export function hostInspectEnv(): Record<string, string> {
  return run().on ? { [INSPECT_ENV]: '1' } : {}
}

/** A host's inspector, or null once the host is gone. */
export function hostInspector(name: string, url: string | null): void {
  ports?.setInspector(name, url)
}

// One-shot flags that belong only to the initial launch (login start, safe theme, installer, macOS PSN).
const ONE_SHOT_FLAGS = /^(--(?:updated|safe-theme|safe-mode|squirrel-[a-z-]+)(=|$)|-psn_)/i

// Persistent switches that take a following argument when written as `--flag value` instead of
// `--flag=value`. Keeping them paired avoids stripping their value while still dropping one-shot
// positional file paths after boolean flags.
const VALUE_SWITCHES: ReadonlySet<string> = new Set([
  '--auth-negotiate-delegate-allowlist',
  '--auth-server-allowlist',
  '--autoplay-policy',
  '--blink-settings',
  '--crash-dumps-dir',
  '--disable-blink-features',
  '--disable-features',
  '--disk-cache-dir',
  '--dns-over-https-templates',
  '--enable-blink-features',
  '--enable-features',
  '--explicitly-allowed-ports',
  '--force-color-profile',
  '--force-device-scale-factor',
  '--gtk-version',
  '--host-resolver-rules',
  '--host-rules',
  '--ignore-certificate-errors-spki-list',
  '--inspect',
  '--inspect-brk',
  '--inspect-port',
  '--js-flags',
  '--lang',
  '--log-file',
  '--log-level',
  '--log-net-log',
  '--net-log-capture-mode',
  '--ozone-platform',
  '--ozone-platform-hint',
  '--password-store',
  '--proxy-bypass-list',
  '--proxy-pac-url',
  '--proxy-server',
  '--remote-allow-origins',
  '--remote-debugging-address',
  '--remote-debugging-port',
  '--ssl-key-log-file',
  '--trace-startup-file',
  '--unsafely-treat-insecure-origin-as-secure',
  '--use-angle',
  '--use-gl',
  '--use-vulkan',
  '--user-agent',
  '--user-data-dir',
  '--v',
  '--vmodule',
  '--window-position',
  '--window-size',
])

/**
 * The arguments to start the next run with: this run's persistent switches, with debugging in or
 * out and one-shot launch arguments (opened files, deep links, login-start/recovery/safe-mode
 * flags) stripped without duplicating existing flags. A development run has no `--debug`, so it
 * passes the request in the environment, which `app.relaunch` keeps.
 */
export function prepareRelaunch(
  debug: boolean,
  options?: { pageRecovery?: boolean },
): RelaunchOptions {
  // A development run keeps its own debugging port.
  const debugSwitches = app.isPackaged
    ? /^--(debug|remote-debugging-port|remote-debugging-pipe)(=|$)/
    : /^--debug(=|$)/
  const argv = process.argv.slice(1)
  const baseArgs: string[] = []
  const seenFlags = new Set<string>()
  let keptDevEntry = app.isPackaged
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    // Anything at or after `--` is positional one-shot input (such as opened file paths).
    if (arg === '--') break
    if (isKettuDeepLink(arg)) continue
    if (!arg.startsWith('-')) {
      // Unpackaged runs carry the Electron entry script (e.g. `out/main/index.js` or `.`) as the
      // first positional argument; drop any subsequent one-shot file or folder arguments.
      if (!keptDevEntry) {
        baseArgs.push(arg)
        keptDevEntry = true
      }
      continue
    }
    const takesValue = !arg.includes('=') && VALUE_SWITCHES.has(arg.toLowerCase())
    const next = takesValue ? argv[i + 1] : undefined
    const pairValue =
      next !== undefined && !next.startsWith('-') && !isKettuDeepLink(next) ? next : undefined
    const isPageRecovery = arg === PAGE_RECOVERY_ARG || arg.startsWith(`${PAGE_RECOVERY_ARG}=`)
    if (
      arg === OPENED_AT_LOGIN_FLAG ||
      isPageRecovery ||
      ONE_SHOT_FLAGS.test(arg) ||
      debugSwitches.test(arg)
    ) {
      if (pairValue !== undefined) i++
      continue
    }
    if (pairValue !== undefined) {
      i++
      const key = `${arg}\0${pairValue}`
      if (seenFlags.has(key)) continue
      seenFlags.add(key)
      baseArgs.push(arg, pairValue)
      continue
    }
    if (seenFlags.has(arg)) continue
    seenFlags.add(arg)
    baseArgs.push(arg)
  }
  if (app.isPackaged) {
    if (debug) baseArgs.push('--debug')
  } else if (debug) {
    process.env[DEBUG_ENV] = '1'
  } else {
    delete process.env[DEBUG_ENV]
  }
  const args = options?.pageRecovery ? withPageRecoveryFlag(baseArgs) : baseArgs
  const appImage =
    app.isPackaged && process.platform === 'linux' ? process.env['APPIMAGE'] : undefined
  // An AppImage exits and unmounts its temporary FUSE path, so relaunch must target the AppImage file.
  if (appImage && appImage.trim().length > 0) {
    return { execPath: appImage, args }
  }
  return { args }
}

/** Chromium writes the port it picked into the data folder once its DevTools server listens. */
async function readCdpPort(): Promise<void> {
  if (!app.commandLine.hasSwitch('remote-debugging-port')) {
    ports?.setCdp('pipe')
    return
  }
  const file = join(app.getPath('userData'), CDP_FILE)
  // A file older than this run is a past run's.
  const started = Date.now() - process.uptime() * 1000 - 1000
  for (let attempt = 0; attempt < CDP_TRIES; attempt++) {
    const info = await stat(file).catch(() => null)
    if (info && info.mtimeMs >= started) {
      const port = Number((await readFile(file, 'utf8').catch(() => '')).split('\n')[0])
      if (Number.isInteger(port) && port > 0) {
        ports?.setCdp(port)
        log.info(`DevTools listening on 127.0.0.1:${port}`)
        return
      }
    }
    await new Promise((resolve) => setTimeout(resolve, CDP_RETRY_MS))
  }
  ports?.setCdp('failed')
  log.warn('Chromium did not say which port DevTools listens on; the port may be taken')
}
