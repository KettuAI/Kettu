// macOS display wake and display power-state inspection helpers for Remote Desktop.
// Declares local user activity via `/usr/bin/caffeinate -u` (which invokes
// IOPMAssertionDeclareUserActivity, turning on sleeping displays without unlocking the screen)
// and distinguishes online sleeping displays from headless 0-display hosts.

import {
  execFile as nodeExecFile,
  spawn as nodeSpawn,
  type ChildProcess,
  type SpawnOptions,
} from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(nodeExecFile)

const MACOS_CAFFEINATE = '/usr/bin/caffeinate'
const MACOS_SYSTEM_PROFILER = '/usr/sbin/system_profiler'
const MACOS_IOREG = '/usr/sbin/ioreg'

const DEFAULT_WAKE_TIMEOUT_SECONDS = 5
const SYSTEM_PROFILER_TIMEOUT_MS = 3_000
const IOREG_TIMEOUT_MS = 2_000

/** Coarse power state of host displays on macOS when probing or handling 0-display capture errors. */
export type MacDisplayPowerState = 'active' | 'asleep' | 'none' | 'unknown'

export type DisplayWaker = () => Promise<boolean> | boolean

export type DisplayStateInspector = (
  activeDisplayCount?: number,
) => Promise<MacDisplayPowerState> | MacDisplayPowerState

/** Session-scoped assertion preventing idle display sleep while an active viewer streams. */
export interface DisplaySleepBlocker {
  start(): number
  stop(id: number): void
  isStarted?(id: number): boolean
}

export type DisplayWakeSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export type DisplayExecFile = (
  file: string,
  args: readonly string[],
  options: { timeout: number },
) => Promise<{ stdout: string; stderr?: string }>

/**
 * Declares local user activity on macOS so sleeping displays wake up while keeping the screen
 * locked. Resolves once `/usr/bin/caffeinate -u -t <seconds>` has spawned instead of blocking
 * until the assertion timeout expires.
 */
export function wakeMacDisplay(
  options: {
    platform?: NodeJS.Platform
    timeoutSeconds?: number
    spawn?: DisplayWakeSpawn
  } = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') return Promise.resolve(false)
  const seconds =
    typeof options.timeoutSeconds === 'number' &&
    Number.isFinite(options.timeoutSeconds) &&
    options.timeoutSeconds > 0
      ? Math.max(1, Math.min(30, Math.round(options.timeoutSeconds)))
      : DEFAULT_WAKE_TIMEOUT_SECONDS
  const spawnFn = options.spawn ?? nodeSpawn

  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolve(ok)
    }

    let child: ChildProcess
    try {
      child = spawnFn(MACOS_CAFFEINATE, ['-u', '-t', String(seconds)], {
        stdio: 'ignore',
        detached: true,
      })
    } catch {
      finish(false)
      return
    }

    child.once('error', () => finish(false))
    child.once('spawn', () => {
      child.unref()
      finish(true)
    })
  })
}

/**
 * Parses `system_profiler SPDisplaysDataType -json` stdout to count online and explicitly asleep
 * displays across all GPUs. Returns `null` if the payload is missing or malformed.
 */
export function parseSystemProfilerDisplays(
  stdout: string,
): { onlineCount: number; asleepCount: number } | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const root = parsed as Record<string, unknown>
  if (!Array.isArray(root.SPDisplaysDataType)) return null

  let onlineCount = 0
  let asleepCount = 0
  for (const gpu of root.SPDisplaysDataType) {
    if (typeof gpu !== 'object' || gpu === null || Array.isArray(gpu)) continue
    const ndrvs = (gpu as Record<string, unknown>).spdisplays_ndrvs
    if (!Array.isArray(ndrvs)) continue
    for (const entry of ndrvs) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
      const display = entry as Record<string, unknown>
      const online = display.spdisplays_online
      const asleep = display.spdisplays_asleep
      const hasDisplayIdentity =
        display._spdisplays_displayID !== undefined ||
        display.spdisplays_resolution !== undefined ||
        display._spdisplays_pixels !== undefined

      if (asleep === 'spdisplays_yes') {
        asleepCount++
        onlineCount++
      } else if (online === 'spdisplays_yes' || (online === undefined && hasDisplayIdentity)) {
        onlineCount++
      }
    }
  }
  return { onlineCount, asleepCount }
}

const IOPM_BLOCK_RE = /"IOPowerManagement"\s*=\s*\{([^}]*)\}/g
const CURRENT_POWER_RE = /"CurrentPowerState"\s*=\s*(\d+)/
const MAX_POWER_RE = /"MaxPowerState"\s*=\s*(\d+)/

/**
 * Parses `ioreg` output for `IOMobileFramebuffer` (Apple Silicon) or `IODisplayWrangler` (Intel)
 * and reports whether any matched display power domain is currently below its max awake state.
 */
export function parseIoregDisplayPowerState(stdout: string): 'awake' | 'asleep' | null {
  let foundAwake = false
  let foundAsleep = false
  for (const match of stdout.matchAll(IOPM_BLOCK_RE)) {
    const body = match[1] ?? ''
    const currentMatch = CURRENT_POWER_RE.exec(body)
    const maxMatch = MAX_POWER_RE.exec(body)
    if (!currentMatch || !maxMatch) continue
    const current = Number.parseInt(currentMatch[1]!, 10)
    const max = Number.parseInt(maxMatch[1]!, 10)
    if (!Number.isFinite(current) || !Number.isFinite(max) || max <= 0) continue
    if (current < max) foundAsleep = true
    else foundAwake = true
  }
  if (foundAsleep) return 'asleep'
  if (foundAwake) return 'awake'
  return null
}

/**
 * Inspects macOS display state when `rd.probe` / ScreenCaptureKit reports 0 active displays,
 * distinguishing an online display that is asleep (`'asleep'`) from a headless host with no
 * attached physical or virtual displays (`'none'`).
 */
export async function inspectMacDisplayState(
  options: {
    platform?: NodeJS.Platform
    activeDisplayCount?: number
    execFile?: DisplayExecFile
  } = {},
): Promise<MacDisplayPowerState> {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') return 'unknown'
  if (typeof options.activeDisplayCount === 'number' && options.activeDisplayCount > 0) {
    return 'active'
  }

  const execFileFn: DisplayExecFile =
    options.execFile ??
    (async (file, args, opts) => {
      const res = await execFileAsync(file, [...args], {
        timeout: opts.timeout,
        maxBuffer: 2 * 1024 * 1024,
      })
      return { stdout: String(res.stdout), stderr: String(res.stderr) }
    })

  try {
    const { stdout } = await execFileFn(MACOS_SYSTEM_PROFILER, ['SPDisplaysDataType', '-json'], {
      timeout: SYSTEM_PROFILER_TIMEOUT_MS,
    })
    const parsed = parseSystemProfilerDisplays(stdout)
    if (parsed !== null) {
      if (parsed.asleepCount > 0) return 'asleep'
      if (parsed.onlineCount > 0) return 'asleep'
      return 'none'
    }
  } catch {
    // Fall through to lightweight ioreg probe when system_profiler is unavailable.
  }

  for (const args of [
    ['-r', '-w0', '-c', 'IOMobileFramebuffer', '-d', '1'],
    ['-n', 'IODisplayWrangler', '-r'],
  ] as const) {
    try {
      const { stdout } = await execFileFn(MACOS_IOREG, args, { timeout: IOREG_TIMEOUT_MS })
      const power = parseIoregDisplayPowerState(stdout)
      if (power === 'asleep') return 'asleep'
      if (power === 'awake') return 'unknown'
    } catch {
      // Try next fallback.
    }
  }

  return 'unknown'
}
