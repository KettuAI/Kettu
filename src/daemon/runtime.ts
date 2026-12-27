// Linux runtime daemon pointer and CLI target discovery.
//
// Interactive and non-interactive shells often export XDG_DATA_HOME or XDG_STATE_HOME that differ
// from the systemd user manager's environment, while XDG_RUNTIME_DIR (or /run/user/<uid>) is
// shared by both. The daemon publishes its active paths there so any CLI invocation (including
// over SSH) finds the running daemon without creating a split installation.

import { randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { DaemonStatus } from './control'
import { controlSocketPath, DATA_ENV, dataPath, HomeDirectoryError, logFolderPath } from './paths'
import type { ServiceDeps, SystemdServiceInspection } from './service'
import { systemdManagerEnvironment } from './service'

export const RUNTIME_SUBDIR = 'kettu'
export const RUNTIME_RECORD_FILE = 'daemon.json'
const MAX_RECORD_BYTES = 8192

export interface RuntimeDaemonRecord {
  pid: number
  dataPath: string
  controlSocket: string
  logDir: string
  service: boolean
}

export interface RuntimeDirInput {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  uid: number
  /** Base folder for Linux runtime directories (/run/user by default), for tests. */
  runtimeRoot?: string
}

export interface WriteRuntimeRecordInput extends RuntimeDirInput {
  record: RuntimeDaemonRecord
  /** Checks whether a previously recorded daemon on another data folder is still answering. */
  isAlive?: (socketPath: string) => Promise<boolean>
}

export interface ActiveSystemdServiceInfo {
  activeState: string
  subState: string | null
  mainPid: number | null
}

export interface ResolveCliDaemonTargetInput {
  platform: NodeJS.Platform
  home?: string
  env: NodeJS.ProcessEnv
  cwd: string
  uid: number
  /** Base folder for Linux runtime directories (/run/user by default), for tests. */
  runtimeRoot?: string
  /** Probes a control socket and returns live DaemonStatus, or null if nothing listens. */
  probeControl(socketPath: string): Promise<DaemonStatus | null>
  /** Inspects Linux systemd user manager and kettu.service when socket probing misses. */
  inspectService?: () => Promise<SystemdServiceInspection | null>
}

export interface ResolvedDaemonTarget {
  dataPath: string
  controlSocket: string | null
  logDir: string
  /**
   * Live status when probed during resolution, null when probed and not running, or undefined
   * when no socket probe was needed (non-Linux or explicit KETTU_DAEMON_DATA).
   */
  running: DaemonStatus | null | undefined
  /** True when redirected away from the shell's raw XDG paths to match the running/service daemon. */
  redirected: boolean
  /** Populated when no daemon answered on any socket, yet kettu.service is active in systemd. */
  activeSystemdService: ActiveSystemdServiceInfo | null
}

export interface ServiceInstallTargetInput {
  platform: NodeJS.Platform
  home?: string
  env: NodeJS.ProcessEnv
  cwd: string
  service: ServiceDeps
  /** Override for tests; defaults to querying systemctl --user show-environment. */
  getManagerEnv?: () => Promise<NodeJS.ProcessEnv | null>
}

export interface ServiceInstallTarget {
  dataPath: string
  controlSocket: string | null
}

async function isPrivateOwnedDirectory(dir: string, uid: number): Promise<boolean> {
  try {
    const info = await lstat(dir)
    return (
      info.isDirectory() && !info.isSymbolicLink() && info.uid === uid && (info.mode & 0o077) === 0
    )
  } catch {
    return false
  }
}

async function isOwnedDirectory(dir: string, uid: number): Promise<boolean> {
  try {
    const info = await stat(dir)
    return info.isDirectory() && info.uid === uid
  } catch {
    return false
  }
}

/**
 * Returns a verified private runtime directory on Linux (`XDG_RUNTIME_DIR` or `/run/user/<uid>`),
 * owned by `uid` with mode 0700 and no symlink traversal, or null when unavailable.
 */
export async function resolvePrivateRuntimeDir({
  platform,
  env,
  uid,
  runtimeRoot,
}: RuntimeDirInput): Promise<string | null> {
  if (platform !== 'linux' || !Number.isInteger(uid) || uid < 0) return null
  const candidates: string[] = []
  const configured = env.XDG_RUNTIME_DIR?.trim()
  if (configured && path.isAbsolute(configured)) {
    candidates.push(path.resolve(configured))
  }
  const fallback = path.resolve(runtimeRoot ?? '/run/user', String(uid))
  if (!candidates.includes(fallback)) {
    candidates.push(fallback)
  }
  for (const candidate of candidates) {
    if (await isPrivateOwnedDirectory(candidate, uid)) return candidate
  }
  return null
}

function parseRuntimeRecord(raw: string): RuntimeDaemonRecord | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const { pid, dataPath: data, controlSocket, logDir, service } = parsed as Record<string, unknown>
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null
  if (typeof data !== 'string' || !path.isAbsolute(data)) return null
  const expectedSocket = controlSocketPath(data)
  if (typeof controlSocket !== 'string' || !expectedSocket || controlSocket !== expectedSocket) {
    return null
  }
  if (typeof logDir !== 'string' || !path.isAbsolute(logDir)) return null
  if (typeof service !== 'boolean') return null
  return { pid, dataPath: data, controlSocket, logDir, service }
}

async function readRecordFile(file: string, uid: number): Promise<RuntimeDaemonRecord | null> {
  try {
    const info = await lstat(file)
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.uid !== uid ||
      (info.mode & 0o022) !== 0 ||
      info.size > MAX_RECORD_BYTES
    ) {
      return null
    }
    const content = await readFile(file, 'utf8')
    const record = parseRuntimeRecord(content)
    if (!record) return null
    if (!(await isOwnedDirectory(record.dataPath, uid))) return null
    return record
  } catch {
    return null
  }
}

/** Reads and validates the runtime daemon pointer from `$XDG_RUNTIME_DIR/kettu/daemon.json`. */
export async function readRuntimeDaemonRecord(
  input: RuntimeDirInput,
): Promise<RuntimeDaemonRecord | null> {
  const runtimeDir = await resolvePrivateRuntimeDir(input)
  if (!runtimeDir) return null
  const subdir = path.join(runtimeDir, RUNTIME_SUBDIR)
  if (!(await isPrivateOwnedDirectory(subdir, input.uid))) return null
  return readRecordFile(path.join(subdir, RUNTIME_RECORD_FILE), input.uid)
}

/**
 * Publishes the running daemon's active data folder and control socket under `$XDG_RUNTIME_DIR`
 * on Linux when no explicit `KETTU_DAEMON_DATA` override is active. Returns the file path written,
 * or null when skipped or unavailable.
 */
export async function writeRuntimeDaemonRecord(
  input: WriteRuntimeRecordInput,
): Promise<string | null> {
  if (input.platform !== 'linux') return null
  if (input.env[DATA_ENV]?.trim()) return null
  const runtimeDir = await resolvePrivateRuntimeDir(input)
  if (!runtimeDir) return null
  const subdir = path.join(runtimeDir, RUNTIME_SUBDIR)
  await mkdir(subdir, { recursive: true, mode: 0o700 })
  await chmod(subdir, 0o700).catch(() => undefined)
  if (!(await isPrivateOwnedDirectory(subdir, input.uid))) return null

  const file = path.join(subdir, RUNTIME_RECORD_FILE)
  const existing = await readRecordFile(file, input.uid)
  if (
    existing &&
    path.resolve(existing.dataPath) !== path.resolve(input.record.dataPath) &&
    input.isAlive &&
    (await input.isAlive(existing.controlSocket).catch(() => false))
  ) {
    // Another live daemon on a different data folder already owns the shared pointer.
    return null
  }

  const temp = path.join(subdir, `.daemon.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(temp, `${JSON.stringify(input.record)}\n`, { mode: 0o600 })
    await chmod(temp, 0o600)
    await rename(temp, file)
    return file
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

/** Removes the runtime daemon pointer only when it still identifies this daemon instance. */
export async function clearRuntimeDaemonRecord(
  filePath: string,
  expected: { pid: number; controlSocket: string },
): Promise<void> {
  try {
    const info = await lstat(filePath)
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_RECORD_BYTES) return
    const record = parseRuntimeRecord(await readFile(filePath, 'utf8'))
    if (!record) return
    if (record.pid !== expected.pid || record.controlSocket !== expected.controlSocket) return
    await rm(filePath, { force: true })
  } catch {
    // Best-effort cleanup on shutdown.
  }
}

function isActiveSystemdState(state: string | null): boolean {
  return state === 'active' || state === 'activating' || state === 'reloading'
}

/**
 * Resolves the data folder, control socket, and log folder a CLI command should target.
 *
 * Outside Linux or when `KETTU_DAEMON_DATA` is explicitly set, uses the caller's environment
 * verbatim. On Linux without `KETTU_DAEMON_DATA`, tries the shell's socket first and falls back to
 * `$XDG_RUNTIME_DIR/kettu/daemon.json`, the standard XDG default (`~/.local/share/kettu`), and the
 * systemd user manager's environment / `kettu.service` unit configuration.
 */
export async function resolveCliDaemonTarget(
  input: ResolveCliDaemonTargetInput,
): Promise<ResolvedDaemonTarget> {
  const shellData = dataPath({
    platform: input.platform,
    home: input.home,
    env: input.env,
    cwd: input.cwd,
  })
  const shellSocket = controlSocketPath(shellData)
  const shellLogDir = logFolderPath({
    platform: input.platform,
    home: input.home,
    env: input.env,
    cwd: input.cwd,
  })

  if (input.platform !== 'linux' || input.env[DATA_ENV]?.trim()) {
    return {
      dataPath: shellData,
      controlSocket: shellSocket,
      logDir: shellLogDir,
      running: undefined,
      redirected: false,
      activeSystemdService: null,
    }
  }

  const probedSockets = new Set<string>()
  const probe = async (socket: string | null): Promise<DaemonStatus | null> => {
    if (!socket || probedSockets.has(socket)) return null
    probedSockets.add(socket)
    return input.probeControl(socket)
  }

  // Fast path: daemon is already answering in the shell's own data folder.
  const shellStatus = await probe(shellSocket)
  if (shellStatus) {
    let resolvedLogDir = shellLogDir
    // Even when data folders match, XDG_STATE_HOME can still differ between shell and service.
    const runtimeRecord = await readRuntimeDaemonRecord({
      platform: input.platform,
      env: input.env,
      uid: input.uid,
      runtimeRoot: input.runtimeRoot,
    })
    if (
      runtimeRecord &&
      runtimeRecord.pid === shellStatus.pid &&
      runtimeRecord.controlSocket === shellSocket
    ) {
      resolvedLogDir = runtimeRecord.logDir
    }
    return {
      dataPath: shellStatus.dataPath || shellData,
      controlSocket: shellSocket,
      logDir: resolvedLogDir,
      running: shellStatus,
      redirected: resolvedLogDir !== shellLogDir,
      activeSystemdService: null,
    }
  }

  // Discovery 1: shared runtime pointer published by the running daemon under XDG_RUNTIME_DIR.
  const runtimeRecord = await readRuntimeDaemonRecord({
    platform: input.platform,
    env: input.env,
    uid: input.uid,
    runtimeRoot: input.runtimeRoot,
  })
  if (runtimeRecord) {
    const runtimeStatus = await probe(runtimeRecord.controlSocket)
    if (runtimeStatus) {
      return {
        dataPath: runtimeStatus.dataPath || runtimeRecord.dataPath,
        controlSocket: runtimeRecord.controlSocket,
        logDir: runtimeRecord.logDir,
        running: runtimeStatus,
        redirected: true,
        activeSystemdService: null,
      }
    }
  }

  // Discovery 2: standard Linux default (~/.local/share/kettu), covering older daemons that predate
  // runtime pointer publishing when the shell sets a custom XDG_DATA_HOME.
  if (input.home) {
    const defaultData = dataPath({
      platform: 'linux',
      home: input.home,
      env: {},
      cwd: '/',
    })
    const defaultSocket = controlSocketPath(defaultData)
    const defaultLogDir = logFolderPath({
      platform: 'linux',
      home: input.home,
      env: {},
      cwd: '/',
    })
    const defaultStatus = await probe(defaultSocket)
    if (defaultStatus) {
      return {
        dataPath: defaultStatus.dataPath || defaultData,
        controlSocket: defaultSocket,
        logDir: defaultLogDir,
        running: defaultStatus,
        redirected: true,
        activeSystemdService: null,
      }
    }
  }

  // Discovery 3: systemd user manager environment and kettu.service unit configuration.
  const inspection = input.inspectService ? await input.inspectService().catch(() => null) : null
  if (inspection) {
    const candidates: Array<{ dataPath: string; controlSocket: string | null; logDir: string }> = []
    const pushCandidate = (env: NodeJS.ProcessEnv): void => {
      try {
        const candData = dataPath({ platform: 'linux', home: input.home, env, cwd: '/' })
        const candSocket = controlSocketPath(candData)
        const candLogDir = logFolderPath({ platform: 'linux', home: input.home, env, cwd: '/' })
        if (!candidates.some((entry) => entry.dataPath === candData)) {
          candidates.push({ dataPath: candData, controlSocket: candSocket, logDir: candLogDir })
        }
      } catch (error) {
        if (error instanceof HomeDirectoryError) return
        throw error
      }
    }

    const hasUnitPathEnv =
      Boolean(inspection.unitEnv[DATA_ENV]?.trim()) ||
      Boolean(inspection.unitEnv.XDG_DATA_HOME?.trim()) ||
      Boolean(inspection.unitEnv.XDG_STATE_HOME?.trim())
    if (hasUnitPathEnv) {
      pushCandidate({ ...(inspection.managerEnv ?? {}), ...inspection.unitEnv })
    }
    if (inspection.managerEnv !== null) {
      pushCandidate(inspection.managerEnv)
    }

    for (const candidate of candidates) {
      const status = await probe(candidate.controlSocket)
      if (status) {
        return {
          dataPath: status.dataPath || candidate.dataPath,
          controlSocket: candidate.controlSocket,
          logDir: candidate.logDir,
          running: status,
          redirected: true,
          activeSystemdService: null,
        }
      }
    }

    const activeSystemdService: ActiveSystemdServiceInfo | null = isActiveSystemdState(
      inspection.activeState,
    )
      ? {
          activeState: inspection.activeState!,
          subState: inspection.subState,
          mainPid: inspection.mainPid,
        }
      : null

    // When kettu.service is installed (even if stopped or currently unreachable), offline commands
    // such as restart, logs, login, status, and update should target the service's own data folder.
    const serviceTarget = inspection.installed ? candidates[0] : undefined
    if (
      serviceTarget &&
      (serviceTarget.dataPath !== shellData || serviceTarget.logDir !== shellLogDir)
    ) {
      return {
        dataPath: serviceTarget.dataPath,
        controlSocket: serviceTarget.controlSocket,
        logDir: serviceTarget.logDir,
        running: null,
        redirected: true,
        activeSystemdService,
      }
    }

    return {
      dataPath: shellData,
      controlSocket: shellSocket,
      logDir: shellLogDir,
      running: null,
      redirected: false,
      activeSystemdService,
    }
  }

  return {
    dataPath: shellData,
    controlSocket: shellSocket,
    logDir: shellLogDir,
    running: null,
    redirected: false,
    activeSystemdService: null,
  }
}

/**
 * Resolves the data folder that `kettu service install` should prepare and wait on.
 *
 * On Linux without an explicit `KETTU_DAEMON_DATA`, systemd starts `kettu.service` with the user
 * manager's environment rather than the invoking shell's `XDG_DATA_HOME`, so we derive the target
 * from `systemctl --user show-environment` when available.
 */
export async function resolveServiceInstallTarget(
  input: ServiceInstallTargetInput,
): Promise<ServiceInstallTarget> {
  if (input.platform === 'linux' && !input.env[DATA_ENV]?.trim()) {
    const managerEnv = input.getManagerEnv
      ? await input.getManagerEnv().catch(() => null)
      : await systemdManagerEnvironment(input.service).catch(() => null)
    if (managerEnv !== null) {
      const targetData = dataPath({
        platform: 'linux',
        home: input.home,
        env: managerEnv,
        cwd: '/',
      })
      return {
        dataPath: targetData,
        controlSocket: controlSocketPath(targetData),
      }
    }
  }
  const fallbackData = dataPath({
    platform: input.platform,
    home: input.home,
    env: input.env,
    cwd: input.cwd,
  })
  return {
    dataPath: fallbackData,
    controlSocket: controlSocketPath(fallbackData),
  }
}
