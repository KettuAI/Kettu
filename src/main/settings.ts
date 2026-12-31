import { createHash, randomInt } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { sameComputerAppId } from '@shared/computer-use'
import {
  FIGMA_LOCAL_MCP_URL,
  FIGMA_MCP_ID,
  FIGMA_REMOTE_MCP_URL,
  type MarketServer,
} from '@shared/marketplace'
import type {
  AddedAgent,
  OwnRelayConfig,
  OwnRelaySettings,
  RelayRoutingMode,
  SettingsFile,
} from '@shared/settings'
import type { DirectListen } from '@shared/remote/listen'
import { LEGACY_DEFAULT_STARTED_LIMITS } from '@shared/started-sessions'
import { HARNESS_IDS, isHarnessId, type AgentId, type HarnessId } from '@shared/thread'
import { isRetiredHarness } from '@shared/agents'
import type { Platform } from '@shared/platform'
import { newMoves, type ProjectFolderMove } from '@shared/project-move'
import { marketplaceAfter } from '../agent-host/project-move/settings'
import { parseSessionsFile, parseRoutinesFile } from '../agent-host/storage'
import { withFileLock } from './atomic-write'
import {
  JsonFileWriter,
  quarantineFile,
  readJsonFile,
  stripUtf8Bom,
  writeFileAtomic,
  type JsonFileFlushOptions,
} from './json-file'
import { createLogger } from './log'
import { noteUnread } from './unread-files'
import {
  directListenFile,
  directListenPath,
  readDirectListen,
  saysWhereToListen,
} from './direct-listen-file'
import {
  changedSections,
  mergeSettings,
  parseSettingsFile,
  SettingsError,
  SETTINGS_VERSION,
  type SettingsSection,
  validateSettingsPatch,
  withAddedAgent,
  withFirstStart,
  withUsedAgent,
  withAgentBinary,
  withAgentColor,
  withAgentSharedConfig,
  withDirectPort,
  withMovedAgent,
  withoutAgent,
  withRenamedAgent,
  withAllowedComputerApp,
  withInboxDir,
  withShellPath,
  withOwnRelay,
  withAddedOwnRelay,
  withUpdatedOwnRelay,
  withoutOwnRelay,
  withRelayOrder,
  withRelayMode,
} from './settings-schema'

const log = createLogger('settings')

/** A port from the dynamic range, which no service registers, for direct connections. */
function randomDirectPort(): number {
  return randomInt(49152, 65536)
}

interface SettingsDiskFingerprint {
  exists: boolean
  mtimeMs: number
  size: number
  hash: string
}

const MISSING_DISK_FINGERPRINT: SettingsDiskFingerprint = {
  exists: false,
  mtimeMs: 0,
  size: 0,
  hash: '',
}

type SettingsDiskRead =
  | { kind: 'missing'; fingerprint: SettingsDiskFingerprint }
  | { kind: 'ok'; value: unknown; fingerprint: SettingsDiskFingerprint }
  | { kind: 'unreadable'; reason: string; fingerprint: SettingsDiskFingerprint }
  | { kind: 'failed'; reason: string }

const DISK_READ_RETRY_MS = [50, 100, 150, 300, 400]

function hashSettingsText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function nonRetryableSettingsError(message: string): SettingsError {
  return Object.assign(new SettingsError(message), { retryable: false })
}

async function readSettingsDiskState(filePath: string): Promise<SettingsDiskRead> {
  let text: string
  let mtimeMs: number
  let size: number
  for (let attempt = 0; ; attempt++) {
    try {
      const [info, content] = await Promise.all([stat(filePath), readFile(filePath, 'utf8')])
      text = content
      mtimeMs = info.mtimeMs
      size = info.size
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { kind: 'missing', fingerprint: MISSING_DISK_FINGERPRINT }
      }
      const wait = DISK_READ_RETRY_MS[attempt]
      if (wait === undefined) return { kind: 'failed', reason: (error as Error).message }
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
  const fingerprint: SettingsDiskFingerprint = {
    exists: true,
    mtimeMs,
    size,
    hash: hashSettingsText(text),
  }
  try {
    return { kind: 'ok', value: JSON.parse(stripUtf8Bom(text)) as unknown, fingerprint }
  } catch (error) {
    return {
      kind: 'unreadable',
      reason: `Invalid JSON: ${(error as Error).message}`,
      fingerprint,
    }
  }
}

async function fingerprintAfterWrite(
  filePath: string,
  payload: string,
): Promise<SettingsDiskFingerprint> {
  const hash = hashSettingsText(payload)
  try {
    const info = await stat(filePath)
    return { exists: true, mtimeMs: info.mtimeMs, size: info.size, hash }
  } catch {
    return { exists: true, mtimeMs: 0, size: Buffer.byteLength(payload, 'utf8'), hash }
  }
}

function isDiskUnchanged(read: SettingsDiskRead, expected: SettingsDiskFingerprint): boolean {
  if (read.kind === 'missing') return !expected.exists
  if (read.kind !== 'ok') return false
  return expected.exists && read.fingerprint.hash === expected.hash
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false
    }
    return true
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a)
    const bKeys = Object.keys(b)
    if (aKeys.length !== bKeys.length) return false
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false
      if (!deepEqualJson(a[key], b[key])) return false
    }
    return true
  }
  return false
}

/**
 * Three-way field-level merge of settings objects: fields unchanged from `base` in `local` keep
 * `disk` (preserving external edits), while fields modified in `local` overwrite only those keys.
 */
function mergeThreeWayValue(base: unknown, local: unknown, disk: unknown): unknown {
  if (deepEqualJson(base, local)) return structuredClone(disk)
  if (deepEqualJson(base, disk)) return structuredClone(local)
  if (isRecord(local) && isRecord(disk)) {
    const baseObj = isRecord(base) ? base : {}
    const out: Record<string, unknown> = {}
    const keys = new Set([...Object.keys(baseObj), ...Object.keys(disk), ...Object.keys(local)])
    for (const key of keys) {
      const inBase = Object.prototype.hasOwnProperty.call(baseObj, key)
      const inLocal = Object.prototype.hasOwnProperty.call(local, key)
      const inDisk = Object.prototype.hasOwnProperty.call(disk, key)
      const bVal = inBase ? baseObj[key] : undefined
      const lVal = inLocal ? local[key] : undefined
      const dVal = inDisk ? disk[key] : undefined
      if (inBase === inLocal && deepEqualJson(bVal, lVal)) {
        if (inDisk) out[key] = structuredClone(dVal)
        continue
      }
      if (inBase === inDisk && deepEqualJson(bVal, dVal)) {
        if (inLocal) out[key] = structuredClone(lVal)
        continue
      }
      if (inLocal) {
        out[key] =
          inDisk && isRecord(lVal) && isRecord(dVal)
            ? mergeThreeWayValue(bVal, lVal, dVal)
            : structuredClone(lVal)
      }
    }
    return out
  }
  return structuredClone(local)
}

function mergeExternalSettings(
  base: SettingsFile,
  local: SettingsFile,
  disk: SettingsFile,
): SettingsFile {
  const raw = mergeThreeWayValue(base, local, disk)
  const parsed = parseSettingsFile(raw)
  const merged = withDirectPort(parsed.settings, randomDirectPort)
  if (merged.computerUse.blockedApps.length > 0 && merged.computerUse.allowedApps.length > 0) {
    merged.computerUse.allowedApps = merged.computerUse.allowedApps.filter(
      (app) =>
        !merged.computerUse.blockedApps.some((blocked) => sameComputerAppId(blocked.id, app.id)),
    )
  }
  return merged
}

function parseValidatedExternalDisk(
  read: SettingsDiskRead,
  base: SettingsFile,
  savedListen: DirectListen | undefined,
): SettingsFile {
  if (read.kind === 'failed') {
    throw nonRetryableSettingsError(
      `Could not read settings.json (${read.reason}); changes were not saved.`,
    )
  }
  if (read.kind === 'unreadable') {
    throw nonRetryableSettingsError(
      `settings.json is corrupt (${read.reason}); changes were not saved.`,
    )
  }
  if (read.kind === 'missing') {
    const defaults = parseSettingsFile({ version: SETTINGS_VERSION }).settings
    if (savedListen !== undefined) defaults.remote.direct.listen = savedListen
    return withDirectPort(defaults, randomDirectPort)
  }
  const parsed = parseSettingsFile(read.value)
  if (parsed.readOnly) {
    throw nonRetryableSettingsError(
      'settings.json comes from a newer version of Kettu; changes were not saved.',
    )
  }
  if (parsed.problems.length > 0) {
    throw nonRetryableSettingsError(
      `settings.json is invalid (${parsed.problems.join('; ')}); changes were not saved.`,
    )
  }
  // Keep an existing direct port when a hand-edited file omitted it instead of re-rolling it.
  if (
    parsed.settings.remote.direct.enabled &&
    parsed.settings.remote.direct.port === null &&
    base.remote.direct.port !== null
  ) {
    parsed.settings.remote.direct.port = base.remote.direct.port
  }
  return withDirectPort(parsed.settings, randomDirectPort)
}

export type SettingsListener = (settings: SettingsFile, changed: Set<SettingsSection>) => void

export type SettingsFileInspection =
  | { kind: 'missing'; settings: SettingsFile }
  | { kind: 'ok'; settings: SettingsFile }
  | { kind: 'newer-version'; settings: SettingsFile; problems: string[] }
  | { kind: 'invalid'; settings: SettingsFile; problems: string[] }
  | { kind: 'corrupt'; settings: SettingsFile; reason: string }
  | { kind: 'failed'; settings: SettingsFile; reason: string }

/**
 * Reads and validates `settings.json` without modifying, clearing, or quarantining the file.
 * Shared by read-only CLI inspection and locked on-disk updates.
 */
export async function inspectSettingsFile(userDataPath: string): Promise<SettingsFileInspection> {
  const filePath = join(userDataPath, 'settings.json')
  const read = await readJsonFile(filePath)
  if (read.kind === 'missing') {
    return {
      kind: 'missing',
      settings: parseSettingsFile({ version: SETTINGS_VERSION }).settings,
    }
  }
  if (read.kind === 'failed') {
    return { kind: 'failed', settings: parseSettingsFile(null).settings, reason: read.reason }
  }
  if (read.kind === 'unreadable') {
    return { kind: 'corrupt', settings: parseSettingsFile(null).settings, reason: read.reason }
  }
  const parsed = parseSettingsFile(read.value)
  if (parsed.readOnly) {
    return { kind: 'newer-version', settings: parsed.settings, problems: parsed.problems }
  }
  if (parsed.problems.length > 0) {
    return { kind: 'invalid', settings: parsed.settings, problems: parsed.problems }
  }
  return { kind: 'ok', settings: parsed.settings }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reads only Kettu's indexes; a failed read must never erase evidence of an agent's use. */
async function migrateAgentRegistration(
  settings: SettingsFile,
  userDataPath: string,
): Promise<void> {
  const used = new Set<HarnessId>()
  const keep = (id: AgentId | null): void => {
    if (isHarnessId(id) && !isRetiredHarness(id)) used.add(id)
  }
  keep(settings.general.defaultAgent)
  settings.mcp.kettu.off.forEach(keep)
  for (const id of HARNESS_IDS) {
    if (!isRetiredHarness(id) && settings.agents[id]?.configDir) used.add(id)
  }
  const readIndex = async (name: string): Promise<Record<string, unknown> | null> => {
    const file = join(userDataPath, 'state', name)
    const read = await readJsonFile(file)
    if (read.kind === 'missing') return null
    if (read.kind !== 'ok')
      throw new Error(`Cannot migrate agent registration: ${file}: ${read.reason}`)
    if (!isRecord(read.value) || read.value.version !== 1) {
      throw new Error(`Cannot migrate agent registration: ${file}: unsupported or malformed index`)
    }
    return read.value
  }
  for (const [name, parse] of [
    ['sessions.json', parseSessionsFile],
    ['routines.json', parseRoutinesFile],
  ] as const) {
    const raw = await readIndex(name)
    if (!raw) continue
    const parsed = parse(raw)
    if (typeof parsed === 'string')
      throw new Error(`Cannot migrate agent registration: ${name}: ${parsed}`)
    const records = 'sessions' in parsed ? parsed.sessions : parsed.routines
    records.forEach((record) => keep(record.agentId))
  }
  const options = await readIndex('agent-options.json')
  if (options) {
    if (!isRecord(options.agents))
      throw new Error(
        'Cannot migrate agent registration: agent-options.json: agents is not an object',
      )
    for (const [id, entry] of Object.entries(options.agents)) {
      if (!isRecord(entry))
        throw new Error(
          `Cannot migrate agent registration: agent-options.json: malformed entry ${id}`,
        )
      if (entry.remembered !== undefined && !isRecord(entry.remembered)) {
        throw new Error(
          `Cannot migrate agent registration: agent-options.json: malformed remembered options ${id}`,
        )
      }
      if (
        isHarnessId(id) &&
        !isRetiredHarness(id) &&
        isRecord(entry.remembered) &&
        Object.keys(entry.remembered).length > 0
      )
        used.add(id)
    }
  }
  for (const id of HARNESS_IDS) {
    const entry = settings.agents[id]
    if (entry?.enabled !== undefined) continue
    // Hiding belonged to the old always-registered default; an agent is now removed instead.
    if (entry) delete entry.hidden
    if (used.has(id)) settings.agents[id] = { ...entry, enabled: true }
    else if (entry && Object.keys(entry).length === 0) delete settings.agents[id]
  }
  settings.agentRegistrationVersion = 1
}

/** Owns settings.json: read once at startup, validated on every change, written atomically. */
export class SettingsStore {
  private readonly listeners = new Set<SettingsListener>()
  private writer: JsonFileWriter | null
  private listenWriter: JsonFileWriter | null
  private retrying: Promise<boolean> | null = null
  private diskFingerprint: SettingsDiskFingerprint
  private diskSnapshot: SettingsFile

  private constructor(
    private current: SettingsFile,
    writable: boolean,
    readonly dataPath: string,
    /** What direct-listen.json holds; undefined while there is no such file. */
    private savedListen: DirectListen | undefined,
    private readOnlyFile = false,
    private readonly locked = false,
    diskFingerprint: SettingsDiskFingerprint = MISSING_DISK_FINGERPRINT,
    diskSnapshot: SettingsFile = structuredClone(current),
  ) {
    this.diskFingerprint = diskFingerprint
    this.diskSnapshot = diskSnapshot
    this.writer = writable ? this.createWriter(locked) : null
    this.listenWriter = writable ? new JsonFileWriter(directListenPath(dataPath), log) : null
    this.saveListen()
  }

  private createWriter(locked: boolean): JsonFileWriter {
    const filePath = join(this.dataPath, 'settings.json')
    const write = (targetPath: string, data: string) =>
      locked
        ? this.writeSettingsFile(targetPath, data)
        : withFileLock(targetPath, () => this.writeSettingsFile(targetPath, data))
    return new JsonFileWriter(filePath, log, 500, 5_000, write)
  }

  static async load(userDataPath: string, options?: { locked?: boolean }): Promise<SettingsStore> {
    const path = join(userDataPath, 'settings.json')
    const locked = options?.locked === true
    const read = await readSettingsDiskState(path)
    const savedListen = await readDirectListen(userDataPath)
    if (read.kind === 'missing') {
      const { settings } = parseSettingsFile({ version: SETTINGS_VERSION })
      if (savedListen !== undefined) settings.remote.direct.listen = savedListen
      return new SettingsStore(
        settings,
        true,
        userDataPath,
        savedListen,
        false,
        locked,
        read.fingerprint,
        structuredClone(settings),
      )
    }
    const loaded =
      read.kind === 'ok'
        ? parseSettingsFile(read.value)
        : { ...parseSettingsFile(null), problems: [read.reason], readOnly: false }
    const preMigrationSnapshot = structuredClone(loaded.settings)
    if (read.kind === 'failed') loaded.settings.unread = true
    if (savedListen !== undefined && !(read.kind === 'ok' && saysWhereToListen(read.value))) {
      loaded.settings.remote.direct.listen = savedListen
      if (savedListen) log.warn('Kept where direct connections may listen from its own copy')
    }
    // A file saved before the first start was recorded belongs to a host already set up by hand.
    const recorded = read.kind === 'ok' && isRecord(read.value) && 'initialSetup' in read.value
    if (!recorded) {
      loaded.settings.initialSetup = { done: true }
    }
    // Likewise a file from before the onboarding belongs to someone who already uses Kettu.
    if (!(read.kind === 'ok' && isRecord(read.value) && 'onboarding' in read.value)) {
      loaded.settings.onboarding = { done: true, step: 'welcome' }
    }
    // Quitting before finishing onboarding leaves no mode chosen on the next launch, so any
    // step past the mode choice resets back to `choose`.
    const resetUnfinishedOnboarding =
      !loaded.settings.onboarding.done &&
      (loaded.settings.onboarding.step === 'sign-in' ||
        loaded.settings.onboarding.step === 'agents')
    if (resetUnfinishedOnboarding) {
      loaded.settings.onboarding = { done: false, step: 'choose' }
    }
    // Direct connections now come on with remote access, so the same network is not routed through
    // the relay. Off was the old default, so a file from before turns them on once, whether remote
    // access is on now or later; the owner may turn them off again.
    const needsDirect = !(
      read.kind === 'ok' &&
      isRecord(read.value) &&
      read.value.remoteDirectVersion === 1
    )
    if (needsDirect) {
      if (!loaded.settings.remote.direct.enabled) {
        loaded.settings.remote.direct.enabled = true
        log.info('Turned direct connections on, which now come with remote access')
      }
      loaded.settings.remoteDirectVersion = 1
    }
    // Usage on this computer now comes on by default, so agents run outside Kettu are counted
    // too. Off was the old default, so a file from before turns it on once; the owner may turn it
    // off again in Settings > Usage.
    const needsUsageLogs = !(
      read.kind === 'ok' &&
      isRecord(read.value) &&
      read.value.usageLogsVersion === 1
    )
    if (needsUsageLogs) {
      if (!loaded.settings.usage.fromComputer) {
        loaded.settings.usage.fromComputer = true
        log.info('Turned Usage on this computer on, which is now the default')
      }
      loaded.settings.usageLogsVersion = 1
    }
    // Closing the last tab in the side panel now collapses the panel by default. Off was the old
    // default, so a file from before turns it on once; the owner may turn it off again in
    // Settings > Layout.
    const needsCloseSidePanelWithLastTab = !(
      read.kind === 'ok' &&
      isRecord(read.value) &&
      read.value.closeSidePanelWithLastTabVersion === 1
    )
    if (needsCloseSidePanelWithLastTab) {
      if (!loaded.settings.appearance.closeSidePanelWithLastTab) {
        loaded.settings.appearance.closeSidePanelWithLastTab = true
        log.info('Turned closing the side panel with its last tab on, which is now the default')
      }
      loaded.settings.closeSidePanelWithLastTabVersion = 1
    }
    // A file that turns direct connections on by hand gets its port as a change would.
    const settings = withDirectPort(loaded.settings, randomDirectPort)
    if (loaded.readOnly) {
      log.warn('settings.json comes from a newer version; changes this run are not saved')
      return new SettingsStore(
        settings,
        false,
        userDataPath,
        savedListen,
        true,
        locked,
        read.kind === 'ok' ? read.fingerprint : MISSING_DISK_FINGERPRINT,
        preMigrationSnapshot,
      )
    }
    const savedMarker =
      read.kind === 'ok' && isRecord(read.value) ? read.value.agentRegistrationVersion : undefined
    // An unreadable file still has history to go on; one from a newer build is never rewritten.
    const needsRegistration = !loaded.readOnly && savedMarker === undefined
    if (needsRegistration) {
      try {
        await migrateAgentRegistration(settings, userDataPath)
      } catch (error) {
        // Keeping every harness is the safe side: an unreadable index must not drop a used agent.
        log.error('Could not read the history to register agents; keeping all harnesses', error)
        for (const id of HARNESS_IDS) {
          if (isRetiredHarness(id)) continue
          settings.agents[id] = { ...settings.agents[id], enabled: true }
        }
        settings.agentRegistrationVersion = 1
      }
    }
    // The Agents page no longer has a control for this, so a stored true would keep the account,
    // sharing and git names masked with no way to show them.
    const clearedHide = settings.privacy.hideAccount
    if (clearedHide) settings.privacy.hideAccount = false
    // 远程访问已取消单独的终端开关，旧配置中遗留的 false 在加载时统一迁移为 true
    const migratedTerminal = !settings.remote.terminal
    if (migratedTerminal) settings.remote.terminal = true
    // One-time migration: old default startedSessions limits (working: 3, reports: 10) become
    // unlimited (null) while preserving any user-customized values.
    const needsStartedSessionsMigration = !(
      read.kind === 'ok' &&
      isRecord(read.value) &&
      read.value.startedSessionsLimitsVersion === 1
    )
    if (needsStartedSessionsMigration) {
      if (settings.startedSessions.working === LEGACY_DEFAULT_STARTED_LIMITS.working) {
        settings.startedSessions.working = null
      }
      if (settings.startedSessions.reports === LEGACY_DEFAULT_STARTED_LIMITS.reports) {
        settings.startedSessions.reports = null
      }
      settings.startedSessionsLimitsVersion = 1
    }
    // Migrate previously installed curated Figma remote OAuth entries to Figma Desktop's local MCP
    // endpoint, because Figma's hosted DCR endpoint rejects non-allowlisted clients with HTTP 403.
    let migratedFigmaMcp = false
    for (const server of settings.marketplace.mcp) {
      if (
        server.id === FIGMA_MCP_ID &&
        server.source === 'registry' &&
        server.spec.type === 'http' &&
        server.spec.url === FIGMA_REMOTE_MCP_URL &&
        server.spec.oauth?.flow === 'browser' &&
        server.spec.headers.length === 0
      ) {
        server.spec = {
          type: 'http',
          transport: 'streamable-http',
          url: FIGMA_LOCAL_MCP_URL,
          headers: [],
        }
        migratedFigmaMcp = true
      }
    }
    const clearedRetiredDefault =
      settings.general.defaultAgent !== null && isRetiredHarness(settings.general.defaultAgent)
    if (clearedRetiredDefault) settings.general.defaultAgent = null
    // Persist legacy named/offset text and code sizes after migration to numeric pixel values.
    const rawAppearance =
      read.kind === 'ok' && isRecord(read.value) && isRecord(read.value.appearance)
        ? read.value.appearance
        : null
    const migratedSizes =
      rawAppearance !== null &&
      ((rawAppearance.textSize !== undefined &&
        rawAppearance.textSize !== settings.appearance.textSize) ||
        (rawAppearance.codeSize !== undefined &&
          rawAppearance.codeSize !== settings.appearance.codeSize))
    if (read.kind === 'failed') {
      log.error(
        `Could not read ${path}: ${read.reason}; it stays as it is, and Kettu runs with the ` +
          'default settings and saves no change of them until it reads',
      )
      const store = new SettingsStore(settings, false, userDataPath, savedListen, false, locked)
      noteUnread(path, () => store.retry())
      return store
    }
    const store = new SettingsStore(
      settings,
      true,
      userDataPath,
      savedListen,
      false,
      locked,
      read.fingerprint,
      preMigrationSnapshot,
    )
    if (loaded.problems.length > 0) {
      log.warn(`settings.json is invalid: ${loaded.problems.join('; ')}`)
      try {
        log.warn(`Moved the invalid file to ${await quarantineFile(path)}`)
      } catch (error) {
        log.error('Could not move the invalid settings.json aside', error)
        return new SettingsStore(settings, false, userDataPath, savedListen, false, locked)
      }
      store.diskFingerprint = MISSING_DISK_FINGERPRINT
      store.diskSnapshot = structuredClone(settings)
      store.save()
    } else if (
      settings !== loaded.settings ||
      needsRegistration ||
      needsDirect ||
      needsUsageLogs ||
      needsCloseSidePanelWithLastTab ||
      clearedHide ||
      migratedTerminal ||
      needsStartedSessionsMigration ||
      migratedFigmaMcp ||
      clearedRetiredDefault ||
      migratedSizes ||
      resetUnfinishedOnboarding
    ) {
      store.save()
    }
    if (needsRegistration) {
      try {
        await store.flush()
      } catch {
        // JsonFileWriter already logged the failure and scheduled a retry; do not abort startup.
      }
    }
    return store
  }

  /**
   * Applies a validated settings patch directly to `settings.json` on disk under a cross-process
   * file lock so concurrent CLI or host processes never lose each other's changes.
   *
   * Refuses without modifying, clearing, or quarantining `settings.json` when the file is
   * unreadable, corrupt, invalid, or written by a newer version of Kettu.
   */
  static async updateOnDisk(userDataPath: string, patch: unknown): Promise<SettingsFile> {
    validateSettingsPatch(patch)
    const filePath = join(userDataPath, 'settings.json')
    return withFileLock(filePath, async () => {
      const inspected = await inspectSettingsFile(userDataPath)
      if (inspected.kind === 'failed') {
        throw new SettingsError(
          `Could not read settings.json (${inspected.reason}); changes were not saved.`,
        )
      }
      if (inspected.kind === 'corrupt') {
        throw new SettingsError(
          `settings.json is corrupt (${inspected.reason}); changes were not saved.`,
        )
      }
      if (inspected.kind === 'newer-version') {
        throw new SettingsError(
          'settings.json comes from a newer version of Kettu; changes were not saved.',
        )
      }
      if (inspected.kind === 'invalid') {
        throw new SettingsError(
          `settings.json is invalid (${inspected.problems.join('; ')}); changes were not saved.`,
        )
      }
      const store = await SettingsStore.load(userDataPath, { locked: true })
      if (store.cannotSaveReason) throw new SettingsError(store.cannotSaveReason)
      store.update(patch)
      await store.flush()
      return store.get()
    })
  }

  get(): SettingsFile {
    return this.current
  }

  /** Whether these are stand-ins, as settings.json is there but could not be read. */
  get unread(): boolean {
    return this.current.unread === true
  }

  /** Whether settings.json came from a newer version of Kettu and must not be overwritten. */
  get readOnly(): boolean {
    return this.readOnlyFile
  }

  /** Why changes in this store cannot be saved to settings.json, or null when writes are active. */
  get cannotSaveReason(): string | null {
    if (this.unread) return 'Could not read settings.json; changes were not saved.'
    if (this.readOnlyFile) {
      return 'settings.json comes from a newer version of Kettu; changes were not saved.'
    }
    if (!this.writer) return 'settings.json cannot be written; changes were not saved.'
    return null
  }

  /**
   * The installed MCP servers, or null while the settings are stand-ins: what is kept for a server
   * must not go because they do not name it.
   */
  marketServers(): readonly MarketServer[] | null {
    return this.unread ? null : this.current.marketplace.mcp
  }

  /**
   * Reads settings.json again after it could not be read. Once it does, its settings replace the
   * stand-ins, with what was changed of them, and changes are saved again.
   */
  retry(): Promise<boolean> {
    if (!this.unread) return Promise.resolve(true)
    this.retrying ??= SettingsStore.load(this.dataPath)
      .then((read) => {
        if (read.unread) return false
        const before = this.current
        this.current = read.current
        this.diskFingerprint = read.diskFingerprint
        this.diskSnapshot = read.diskSnapshot
        this.writer = read.writer ? this.createWriter(this.locked) : null
        this.listenWriter = read.listenWriter
        this.savedListen = read.savedListen
        this.readOnlyFile = read.readOnlyFile
        if (read.hasPendingWrite && this.writer) this.save()
        log.info('Read settings.json again; its settings are used from now on')
        // The host is told even when they equal the stand-ins, as it holds back clean-ups for them.
        this.tell(
          this.current,
          new Set([...changedSections(before, this.current), 'general', 'marketplace'] as const),
        )
        return true
      })
      .finally(() => {
        this.retrying = null
      })
    return this.retrying
  }

  /**
   * Applies a patch from the renderer; throws a `SettingsError` and changes nothing if invalid.
   * Only the plugin service's own patch (`plugins`) may remove an item a plugin brought.
   */
  update(patch: unknown, options: { plugins?: boolean; copies?: boolean } = {}): SettingsFile {
    const merged = mergeSettings(this.current, validateSettingsPatch(patch), options)
    return this.replace(withDirectPort(merged, randomDirectPort))
  }

  setAgentBinary(harnessId: HarnessId, binaryPath: string): SettingsFile {
    return this.replace(withAgentBinary(this.current, harnessId, binaryPath))
  }

  addAgent(agent: AddedAgent): SettingsFile {
    return this.replace(withAddedAgent(this.current, agent))
  }

  /** The agent host's first start found the programs of these harnesses. */
  firstStart(found: unknown): SettingsFile {
    return this.replace(withFirstStart(this.current, found))
  }

  /** The user started a session with this agent, or switched one to it. */
  agentUsed(agentId: unknown): SettingsFile {
    return this.replace(withUsedAgent(this.current, agentId))
  }

  renameAgent(agentId: AgentId, name: string): SettingsFile {
    return this.replace(withRenamedAgent(this.current, agentId, name))
  }

  colorAgent(agentId: unknown, color: unknown): SettingsFile {
    return this.replace(withAgentColor(this.current, agentId, color))
  }

  setAgentSharedConfig(agentId: unknown, sharedConfig: unknown): SettingsFile {
    return this.replace(withAgentSharedConfig(this.current, agentId, sharedConfig))
  }

  removeAgent(agentId: AgentId): SettingsFile {
    return this.replace(withoutAgent(this.current, agentId))
  }

  moveAgent(agentId: AgentId, configDir: string): SettingsFile {
    return this.replace(withMovedAgent(this.current, agentId, configDir))
  }

  /** The owner's own relay passed its check: save it and enable own relay independently. */
  useOwnRelay(own: OwnRelaySettings): SettingsFile {
    return this.replace(withOwnRelay(this.current, own))
  }

  /** Appends a verified self-hosted relay entry and inserts its slot into `relayOrder`. */
  addOwnRelay(entry: {
    id?: string
    name?: string | null
    url: string
    pin: string | null
    enabled?: boolean
  }): OwnRelayConfig {
    const { settings, added } = withAddedOwnRelay(this.current, entry)
    this.replace(settings)
    return added
  }

  /** Updates an existing self-hosted relay entry by ID. */
  updateOwnRelay(patch: {
    id: string
    name?: string | null
    url?: string
    pin?: string | null
    enabled?: boolean
  }): OwnRelayConfig {
    const { settings, updated } = withUpdatedOwnRelay(this.current, patch)
    this.replace(settings)
    return updated
  }

  /** Removes a self-hosted relay entry by ID; returns the removed entry or null. */
  removeOwnRelay(id: string): OwnRelayConfig | null {
    const { settings, removed } = withoutOwnRelay(this.current, id)
    if (removed) this.replace(settings)
    return removed
  }

  /** Updates the host relay slot order (`'official'`, `'community'`, `'own:<id>'`). */
  reorderRelays(order: readonly string[]): SettingsFile {
    return this.replace(withRelayOrder(this.current, order))
  }

  /** Updates the host relay routing mode (`'priority'` or `'auto'`). */
  setRelayMode(mode: RelayRoutingMode): SettingsFile {
    return this.replace(withRelayMode(this.current, mode))
  }

  setShellPath(shellPath: string): SettingsFile {
    return this.replace(withShellPath(this.current, shellPath))
  }

  setInboxDir(dir: string | null): SettingsFile {
    return this.replace(withInboxDir(this.current, dir))
  }

  /** A session's card allowed an app always. */
  allowComputerApp(app: unknown): SettingsFile {
    return this.replace(withAllowedComputerApp(this.current, app))
  }

  /** Projects got another folder: what the settings hold by the old one follows, once for each. */
  followMoves(moves: readonly ProjectFolderMove[], platform: Platform): void {
    const followed = this.current.projectMoves ?? []
    const fresh = newMoves(moves, followed)
    if (fresh.length === 0) return
    const next: SettingsFile = {
      ...this.current,
      projectMoves: [...followed, ...fresh.map(({ id }) => id)],
      marketplace: marketplaceAfter(this.current.marketplace, fresh, platform),
    }
    if (changedSections(this.current, next).size > 0) {
      this.replace(next)
      return
    }
    this.current = next
    this.save()
  }

  onChange(listener: SettingsListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  get hasPendingWrite(): boolean {
    return (this.writer?.hasPending ?? false) || (this.listenWriter?.hasPending ?? false)
  }

  async flush(options?: JsonFileFlushOptions): Promise<void> {
    await Promise.all([this.writer?.flush(options), this.listenWriter?.flush(options)])
  }

  /**
   * Checks `settings.json` on disk for external edits and refreshes in-memory state when the file
   * changed. When `strict` is true, rejects with `SettingsError` if the on-disk file is corrupt,
   * unreadable, invalid, or written by a newer version of Kettu so callers never clobber it.
   */
  async syncFromDisk(options: { strict?: boolean } = {}): Promise<boolean> {
    if (!this.writer) return false
    if (this.writer.hasPending) {
      await this.flush()
      return false
    }
    const filePath = join(this.dataPath, 'settings.json')
    const run = async (): Promise<boolean> => {
      if (this.writer?.hasPending) return false
      const read = await readSettingsDiskState(filePath)
      if (isDiskUnchanged(read, this.diskFingerprint)) return false
      let external: SettingsFile
      try {
        external = parseValidatedExternalDisk(read, this.diskSnapshot, this.savedListen)
      } catch (error) {
        log.warn(
          `External edit to settings.json cannot be applied: ${error instanceof Error ? error.message : String(error)}`,
        )
        if (options.strict) throw error
        return false
      }
      if (read.kind === 'missing') {
        log.warn('settings.json was removed externally; resetting in-memory settings to defaults')
      } else {
        log.info('Reloaded external edits from settings.json')
      }
      const previous = this.current
      this.diskFingerprint = read.kind === 'ok' ? read.fingerprint : MISSING_DISK_FINGERPRINT
      this.diskSnapshot = structuredClone(external)
      this.current = external
      this.saveListen()
      const changed = changedSections(previous, external)
      if (changed.size > 0) this.tell(external, changed)
      return true
    }
    return this.locked ? run() : withFileLock(filePath, run)
  }

  private async writeSettingsFile(filePath: string, serializedLocal: string): Promise<void> {
    const local = JSON.parse(serializedLocal) as SettingsFile
    const read = await readSettingsDiskState(filePath)
    if (isDiskUnchanged(read, this.diskFingerprint)) {
      await writeFileAtomic(filePath, serializedLocal)
      this.diskFingerprint = await fingerprintAfterWrite(filePath, serializedLocal)
      this.diskSnapshot = structuredClone(local)
      return
    }
    let external: SettingsFile
    try {
      external = parseValidatedExternalDisk(read, this.diskSnapshot, this.savedListen)
    } catch (error) {
      log.warn(
        `Refusing to overwrite externally modified settings.json: ${error instanceof Error ? error.message : String(error)}`,
      )
      throw error
    }
    if (read.kind === 'missing') {
      log.warn('settings.json was removed externally; applying current changes to defaults')
    } else {
      log.info('settings.json changed externally; merging current changes onto on-disk settings')
    }
    const merged = mergeExternalSettings(this.diskSnapshot, local, external)
    const mergedPayload = `${JSON.stringify(merged, null, 2)}\n`
    await writeFileAtomic(filePath, mergedPayload)
    this.diskFingerprint = await fingerprintAfterWrite(filePath, mergedPayload)
    this.diskSnapshot = structuredClone(merged)

    const previous = this.current
    if (deepEqualJson(previous, local)) {
      this.current = merged
      this.saveListen()
      const changed = changedSections(previous, merged)
      if (changed.size > 0) this.tell(merged, changed)
    } else {
      const combined = mergeExternalSettings(local, previous, merged)
      this.current = combined
      this.saveListen()
      const changed = changedSections(previous, combined)
      if (changed.size > 0) this.tell(combined, changed)
      this.writer?.schedule(combined)
    }
  }

  private replace(next: SettingsFile): SettingsFile {
    const changed = changedSections(this.current, next)
    if (changed.size === 0) return this.current
    this.current = next
    this.save()
    this.tell(next, changed)
    return next
  }

  private tell(settings: SettingsFile, changed: Set<SettingsSection>): void {
    for (const listener of this.listeners) {
      try {
        listener(settings, changed)
      } catch (error) {
        log.error('A settings listener failed', error)
      }
    }
  }

  private save(): void {
    this.writer?.schedule(this.current)
    this.saveListen()
  }

  /** Keeps the copy of where direct connections may listen, once something was picked. */
  private saveListen(): void {
    const listen = this.current.remote.direct.listen ?? null
    if (listen === null && !this.savedListen) return
    if (JSON.stringify(listen) === JSON.stringify(this.savedListen)) return
    this.savedListen = listen
    this.listenWriter?.schedule(directListenFile(listen))
  }
}
