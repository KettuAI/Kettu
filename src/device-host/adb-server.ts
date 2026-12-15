// Keeps adb's background fork-server out of Linux `kettu.service`'s cgroup when `device-host`
// triggers adb for the first time, so systemd service updates do not mistake it for user work.

import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import type { Env } from '../agent-host/find-command'

const DEFAULT_ADB_PORT = 5037
const PORT_PROBE_TIMEOUT_MS = 250
const SYSTEMD_RUN_TIMEOUT_MS = 5_000
const SERVICE_UNIT = 'kettu.service'

/** Parses whether a Linux `/proc/<pid>/cgroup` file places the process inside `unitName`. */
export function isProcessInServiceCgroup(cgroupText: string, unitName = SERVICE_UNIT): boolean {
  for (const rawLine of cgroupText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const firstColon = line.indexOf(':')
    if (firstColon <= 0) continue
    const secondColon = line.indexOf(':', firstColon + 1)
    if (secondColon <= firstColon) continue
    const hierarchyId = line.slice(0, firstColon)
    const controllers = line.slice(firstColon + 1, secondColon)
    if (
      !(hierarchyId === '0' && controllers === '') &&
      !controllers.split(',').includes('name=systemd')
    ) {
      continue
    }
    const segments = line
      .slice(secondColon + 1)
      .trim()
      .split('/')
      .filter(Boolean)
    if (segments.includes(unitName)) return true
  }
  return false
}

/**
 * Resolves the local TCP port adb will connect to, or `null` when `ADB_SERVER_SOCKET` targets a
 * remote host or non-TCP socket (or when the configured port is invalid).
 */
export function resolveLocalAdbPort(env: Env): number | null {
  const socketSpec = env.ADB_SERVER_SOCKET?.trim()
  if (socketSpec) {
    const match = /^tcp:(?:(?:localhost|127\.0\.0\.1):)?(\d+)$/i.exec(socketSpec)
    if (!match) return null
    const port = Number(match[1])
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
  }
  const portEnv = env.ANDROID_ADB_SERVER_PORT?.trim()
  if (portEnv) {
    if (!/^\d+$/.test(portEnv)) return null
    const port = Number(portEnv)
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
  }
  return DEFAULT_ADB_PORT
}

export interface PrepareAdbServerDeps {
  platform?: NodeJS.Platform
  inServiceCgroup?: () => Promise<boolean>
  isPortListening?: (port: number) => Promise<boolean>
  startInUserScope?: (adb: string, env: Env) => Promise<'started' | 'unavailable' | 'failed'>
}

let cachedInServiceCgroup: Promise<boolean> | null = null
let systemdRunUnavailable = false
let inFlightStart: Promise<void> | null = null

function defaultInServiceCgroup(): Promise<boolean> {
  cachedInServiceCgroup ??= readFile('/proc/self/cgroup', 'utf8')
    .then((content) => isProcessInServiceCgroup(content))
    .catch(() => false)
  return cachedInServiceCgroup
}

function defaultIsPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const done = (listening: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(listening)
    }
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.setTimeout(PORT_PROBE_TIMEOUT_MS)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

function defaultStartInUserScope(
  adb: string,
  env: Env,
): Promise<'started' | 'unavailable' | 'failed'> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (outcome: 'started' | 'unavailable' | 'failed'): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(outcome)
    }
    const child = spawn(
      'systemd-run',
      ['--user', '--scope', '--quiet', '--', adb, 'start-server'],
      {
        env: env as NodeJS.ProcessEnv,
        stdio: 'ignore',
        windowsHide: true,
      },
    )
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // Process already exited.
      }
      finish('failed')
    }, SYSTEMD_RUN_TIMEOUT_MS)
    child.once('error', (error: NodeJS.ErrnoException) => {
      finish(error.code === 'ENOENT' ? 'unavailable' : 'failed')
    })
    child.once('exit', (code) => {
      finish(code === 0 ? 'started' : 'failed')
    })
  })
}

/**
 * On Linux inside `kettu.service`, ensures `adb` starts its background server inside an isolated
 * transient systemd user scope rather than inheriting `kettu.service`'s cgroup. Fails open so adb
 * callers proceed normally whenever `systemd-run` or the user bus is unavailable.
 */
export async function prepareAdbServer(
  adb: string,
  env: Env,
  deps?: PrepareAdbServerDeps,
): Promise<void> {
  const platform = deps?.platform ?? process.platform
  if (platform !== 'linux') return

  const useDefaults = !deps
  if (useDefaults && systemdRunUnavailable) return

  const port = resolveLocalAdbPort(env)
  if (port === null) return

  const inService = await (deps?.inServiceCgroup ?? defaultInServiceCgroup)()
  if (!inService) return

  if (await (deps?.isPortListening ?? defaultIsPortListening)(port)) return

  const launch = async (): Promise<void> => {
    const outcome = await (deps?.startInUserScope ?? defaultStartInUserScope)(adb, env)
    if (useDefaults && outcome === 'unavailable') {
      systemdRunUnavailable = true
    }
  }

  if (!useDefaults) {
    await launch()
    return
  }

  if (!inFlightStart) {
    inFlightStart = launch().finally(() => {
      inFlightStart = null
    })
  }
  await inFlightStart
}
