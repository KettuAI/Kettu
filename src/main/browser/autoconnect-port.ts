// Async discovery and strict validation of Chrome 144+ `DevToolsActivePort` files and installed
// Chromium desktop browsers across macOS, Windows and Linux.

import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { DetectedDesktopBrowser, ExternalDesktopBrowserId } from '@shared/browser'
import { runTool } from '../../agent-host/process-tree'
import { createLogger } from '../log'

export interface AutoConnectEnv {
  platform: NodeJS.Platform
  home: string
  localAppData: string | null
  configHome: string | null
  programFiles: string[]
  /** Only the desktop host opts in to inspecting a local Chrome listener. */
  verifyChromeListener?: () => Promise<boolean>
}

export interface ParsedActivePort {
  port: number
  wsPath: string
  wsUrl: string
}

export interface DiscoveredActivePort extends ParsedActivePort {
  browserId: ExternalDesktopBrowserId
  browserName: string
  portPath: string | null
}

interface ChromiumBrowserSpec {
  id: ExternalDesktopBrowserId
  name: string
  userDataDirs: string[]
  apps: string[]
  supportsAutoConnect: boolean
}

// Only standard DevTools browser WebSocket paths on loopback are accepted.
const SAFE_WS_PATH = /^\/devtools\/browser\/[A-Za-z0-9._-]+$/

/**
 * Parses a Chrome `DevToolsActivePort` file into a strictly validated loopback WebSocket endpoint.
 * Rejects malformed ports, path traversal, query/host tricks and non-browser endpoints.
 */
export function parseDevToolsActivePort(raw: string): ParsedActivePort | null {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length < 2) return null
  const portText = lines[0]!
  if (!/^[0-9]{1,5}$/.test(portText)) return null
  const port = Number(portText)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return null
  const wsPath = lines[1]!
  if (!SAFE_WS_PATH.test(wsPath) || wsPath.includes('..')) return null
  return {
    port,
    wsPath,
    wsUrl: `ws://127.0.0.1:${port}${wsPath}`,
  }
}

export function chromiumBrowserSpecs(env: AutoConnectEnv): ChromiumBrowserSpec[] {
  const { platform, home } = env
  if (platform === 'darwin') {
    const support = join(home, 'Library', 'Application Support')
    const apps = (name: string): string[] => [
      join('/Applications', name),
      join(home, 'Applications', name),
    ]
    return [
      {
        id: 'chrome',
        name: 'Google Chrome',
        userDataDirs: [join(support, 'Google', 'Chrome')],
        apps: apps('Google Chrome.app'),
        supportsAutoConnect: true,
      },
      {
        id: 'chrome-beta',
        name: 'Google Chrome Beta',
        userDataDirs: [join(support, 'Google', 'Chrome Beta')],
        apps: apps('Google Chrome Beta.app'),
        supportsAutoConnect: true,
      },
      {
        id: 'chrome-canary',
        name: 'Google Chrome Canary',
        userDataDirs: [join(support, 'Google', 'Chrome Canary')],
        apps: apps('Google Chrome Canary.app'),
        supportsAutoConnect: true,
      },
      {
        id: 'edge',
        name: 'Microsoft Edge',
        userDataDirs: [join(support, 'Microsoft Edge')],
        apps: apps('Microsoft Edge.app'),
        supportsAutoConnect: true,
      },
      {
        id: 'brave',
        name: 'Brave',
        userDataDirs: [join(support, 'BraveSoftware', 'Brave-Browser')],
        apps: apps('Brave Browser.app'),
        supportsAutoConnect: true,
      },
      {
        id: 'arc',
        name: 'Arc',
        userDataDirs: [join(support, 'Arc', 'User Data')],
        apps: apps('Arc.app'),
        supportsAutoConnect: false,
      },
      {
        id: 'dia',
        name: 'Dia',
        userDataDirs: [join(support, 'Dia', 'User Data')],
        apps: apps('Dia.app'),
        supportsAutoConnect: false,
      },
      {
        id: 'vivaldi',
        name: 'Vivaldi',
        userDataDirs: [join(support, 'Vivaldi')],
        apps: apps('Vivaldi.app'),
        supportsAutoConnect: true,
      },
      {
        id: 'chromium',
        name: 'Chromium',
        userDataDirs: [join(support, 'Chromium')],
        apps: apps('Chromium.app'),
        supportsAutoConnect: true,
      },
      {
        id: 'ego-lite',
        name: 'ego lite',
        userDataDirs: [
          join(support, 'Citro Labs', 'ego lite'),
          join(support, 'Citro Labs', 'ego lite', 'User Data'),
          join(support, 'ego lite'),
        ],
        apps: apps('ego lite.app'),
        supportsAutoConnect: true,
      },
    ]
  }
  if (platform === 'win32') {
    const local = env.localAppData ?? join(home, 'AppData', 'Local')
    const programs = (...parts: string[]): string[] => [
      ...env.programFiles.map((dir) => join(dir, ...parts)),
      join(local, ...parts),
    ]
    return [
      {
        id: 'chrome',
        name: 'Google Chrome',
        userDataDirs: [join(local, 'Google', 'Chrome', 'User Data')],
        apps: programs('Google', 'Chrome', 'Application', 'chrome.exe'),
        supportsAutoConnect: true,
      },
      {
        id: 'edge',
        name: 'Microsoft Edge',
        userDataDirs: [join(local, 'Microsoft', 'Edge', 'User Data')],
        apps: programs('Microsoft', 'Edge', 'Application', 'msedge.exe'),
        supportsAutoConnect: true,
      },
      {
        id: 'brave',
        name: 'Brave',
        userDataDirs: [join(local, 'BraveSoftware', 'Brave-Browser', 'User Data')],
        apps: programs('BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        supportsAutoConnect: true,
      },
      {
        id: 'vivaldi',
        name: 'Vivaldi',
        userDataDirs: [join(local, 'Vivaldi', 'User Data')],
        apps: programs('Vivaldi', 'Application', 'vivaldi.exe'),
        supportsAutoConnect: true,
      },
      {
        id: 'chromium',
        name: 'Chromium',
        userDataDirs: [join(local, 'Chromium', 'User Data')],
        apps: programs('Chromium', 'Application', 'chrome.exe'),
        supportsAutoConnect: true,
      },
      {
        id: 'ego-lite',
        name: 'ego lite',
        userDataDirs: [join(local, 'Citro Labs', 'ego lite', 'User Data')],
        apps: [
          ...programs('Citro Labs', 'ego lite', 'Application', 'ego.exe'),
          join(local, 'Programs', 'ego lite', 'ego.exe'),
        ],
        supportsAutoConnect: true,
      },
    ]
  }
  const config = env.configHome ?? join(home, '.config')
  return [
    {
      id: 'chrome',
      name: 'Google Chrome',
      userDataDirs: [join(config, 'google-chrome')],
      apps: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'],
      supportsAutoConnect: true,
    },
    {
      id: 'chrome-beta',
      name: 'Google Chrome Beta',
      userDataDirs: [join(config, 'google-chrome-beta')],
      apps: ['/usr/bin/google-chrome-beta'],
      supportsAutoConnect: true,
    },
    {
      id: 'edge',
      name: 'Microsoft Edge',
      userDataDirs: [join(config, 'microsoft-edge')],
      apps: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'],
      supportsAutoConnect: true,
    },
    {
      id: 'brave',
      name: 'Brave',
      userDataDirs: [join(config, 'BraveSoftware', 'Brave-Browser')],
      apps: ['/usr/bin/brave-browser', '/usr/bin/brave'],
      supportsAutoConnect: true,
    },
    {
      id: 'vivaldi',
      name: 'Vivaldi',
      userDataDirs: [join(config, 'vivaldi')],
      apps: ['/usr/bin/vivaldi', '/usr/bin/vivaldi-stable'],
      supportsAutoConnect: true,
    },
    {
      id: 'chromium',
      name: 'Chromium',
      userDataDirs: [join(config, 'chromium')],
      apps: ['/usr/bin/chromium', '/usr/bin/chromium-browser'],
      supportsAutoConnect: true,
    },
    {
      id: 'ego-lite',
      name: 'ego lite',
      userDataDirs: [
        join(config, 'ego-lite'),
        join(config, 'ego lite'),
        join(config, 'Citro Labs', 'ego lite'),
      ],
      apps: ['/usr/bin/ego-lite', '/usr/bin/ego', '/opt/ego-lite/ego', '/opt/ego/ego'],
      supportsAutoConnect: true,
    },
  ]
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

async function firstExisting(paths: readonly string[]): Promise<string | null> {
  for (const candidate of paths) {
    if (await pathExists(candidate)) return candidate
  }
  return null
}

async function firstWithDevToolsPort(paths: readonly string[]): Promise<string | null> {
  for (const candidate of paths) {
    if (await pathExists(join(candidate, 'DevToolsActivePort'))) return candidate
  }
  return null
}

/** Scans installed Chromium browsers and checks whether each exposes `DevToolsActivePort`. */
export async function detectDesktopBrowsers(
  env: AutoConnectEnv,
): Promise<DetectedDesktopBrowser[]> {
  const specs = chromiumBrowserSpecs(env)
  const results = await Promise.all(
    specs.map(async (spec): Promise<DetectedDesktopBrowser> => {
      const [appPath, existingDir, portDir] = await Promise.all([
        firstExisting(spec.apps),
        firstExisting(spec.userDataDirs),
        firstWithDevToolsPort(spec.userDataDirs),
      ])
      const userDataDir = portDir ?? existingDir
      const portFound = portDir !== null
      return {
        id: spec.id,
        name: spec.name,
        installed:
          appPath !== null || portFound || (spec.apps.length === 0 && userDataDir !== null),
        userDataDir,
        devToolsActivePortFound: portFound,
        supportsAutoConnect: spec.supportsAutoConnect,
      }
    }),
  )
  return results.filter((browser) => browser.installed || browser.id === 'chrome')
}

export const CHROME_APPROVAL_URL = 'ws://127.0.0.1:9222/devtools/browser'

const log = createLogger('chrome-direct')
const CHROME_REQUIREMENT =
  'anchor apple generic and identifier "com.google.Chrome" and certificate leaf[subject.OU] = "EQHXZ8M8AV"'

/** Resolve exactly one owner of the listener or the server end of this TCP connection. */
export function createChromeSocketVerifier(
  host: Pick<NodeJS.Process, 'platform' | 'getuid'>,
  run: typeof runTool,
): (peer?: number, stopped?: () => boolean) => Promise<boolean> {
  return async (peer, stopped = () => false) => {
    if (host.platform !== 'darwin' || typeof host.getuid !== 'function') return false
    if (peer !== undefined && (!Number.isInteger(peer) || peer < 1 || peer > 65_535)) return false
    const uid = host.getuid()
    if (!Number.isSafeInteger(uid) || uid < 0) return false
    const state = peer === undefined ? 'LISTEN' : 'ESTABLISHED'
    const endpoint = 'n127.0.0.1:9222' + (peer === undefined ? '' : `->127.0.0.1:${peer}`)
    const args = ['-nP', '-a', '-u', String(uid), '-i4TCP:9222', '-Fpn', '-sTCP:' + state]
    for (let attempt = 0; !stopped(); attempt++) {
      let list: string
      try {
        list = await run('/usr/sbin/lsof', args, 1500)
      } catch (error) {
        // lsof exits with 1 when no socket matches its filters.
        if ((error as { code?: unknown })?.code !== 1) {
          log.debug('Could not inspect Chrome sockets', { state })
          return false
        }
        list = ''
      }
      if (stopped()) return false
      const owners = list.split(/(?=^p)/m).filter((row) => row.split('\n').includes(endpoint))
      // The loopback connect event may precede Chrome's accept() by a few ticks.
      if (peer !== undefined && owners.length === 0 && attempt < 2) {
        await delay(75)
        continue
      }
      const pid = owners.length === 1 && /^p([1-9]\d*)\n/.exec(owners[0]!)?.[1]
      if (!pid) {
        log.debug('Could not identify a single Chrome socket owner', { state })
        return false
      }
      try {
        await run('/usr/bin/codesign', ['--verify', '-R=' + CHROME_REQUIREMENT, pid], 1500)
        return !stopped()
      } catch {
        log.debug('Chrome signature verification failed', { state })
        return false
      }
    }
    return false
  }
}

export const chromeOwnsSocket = createChromeSocketVerifier(process, runTool)

/**
 * Finds the first valid `DevToolsActivePort` across installed Chromium user data directories,
 * preferring Google Chrome first.
 */
export async function findActivePort(
  env: AutoConnectEnv,
  preferredBrowser?: ExternalDesktopBrowserId,
): Promise<DiscoveredActivePort | null> {
  const specs = chromiumBrowserSpecs(env)
  const ordered = preferredBrowser
    ? [
        ...specs.filter((spec) => spec.id === preferredBrowser),
        ...specs.filter((spec) => spec.id !== preferredBrowser),
      ]
    : specs

  let chromeDenied = false
  for (const spec of ordered) {
    if (!spec.supportsAutoConnect) continue
    for (const dir of spec.userDataDirs) {
      const portPath = join(dir, 'DevToolsActivePort')
      let raw: string
      try {
        raw = await readFile(portPath, 'utf8')
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (spec.id === 'chrome' && (code === 'EPERM' || code === 'EACCES')) chromeDenied = true
        continue
      }
      const parsed = parseDevToolsActivePort(raw)
      if (!parsed) continue
      return {
        ...parsed,
        browserId: spec.id,
        browserName: spec.name,
        portPath,
      }
    }
  }
  // Chrome's approval-only server accepts this path without a browser GUID.
  if (env.platform === 'darwin' && chromeDenied && (await env.verifyChromeListener?.())) {
    const endpoint = { port: 9222, wsPath: '/devtools/browser', wsUrl: CHROME_APPROVAL_URL }
    return { ...endpoint, browserId: 'chrome', browserName: 'Google Chrome', portPath: null }
  }
  return null
}
