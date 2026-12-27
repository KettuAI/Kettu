// Loads and validates `sync/config.json`, quarantining corrupt or incompatible files and falling
// back to fail-safe security policies so damaged configuration never relaxes sync protections.

import { readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  CONFIG_SYNC_CORE_DOMAINS,
  CONFIG_SYNC_OPTIONAL_KEYS,
  OFFICIAL_SYNC_BACKEND_ID,
  type ConfigSyncCoreDomain,
  type SyncOptionalDomains,
} from '@shared/config-sync'
import { quarantineFile, readJsonFile } from '../json-file'

export const CONFIG_FILE_VERSION = 1
export const CONFIG_FILE_MODE = 0o600

export const DEFAULT_CORE_DOMAINS: Record<ConfigSyncCoreDomain, boolean> = {
  settings: true,
  themes: true,
  skills: true,
  mcp: true,
  workflows: true,
  'commands-roles': true,
  plugins: true,
  memory: true,
  secrets: true,
  'hosts-network': true,
  'tasks-board': true,
  'client-prefs': true,
}

export const DEFAULT_SERVICE_OPTIONAL_DOMAINS: SyncOptionalDomains = {
  botPersonas: true,
  routines: true,
  sshBookmarks: true,
  modelProviders: true,
}

export interface PersistedSyncConfig {
  version: 1
  enabled: boolean
  coreDomains: Record<ConfigSyncCoreDomain, boolean>
  optionalDomains: SyncOptionalDomains
  botPersonasBackupOnly: boolean
  relayPushEnabled: boolean
  autoTrustPairedKeyHandoff: boolean
  requireExecutableGate: boolean
  backendId: string
  lastKeyVerifiedAt: number | null
}

export interface SyncConfigLog {
  warn(message: string): void
  error(message: string, error?: unknown): void
}

export type SyncConfigLoadResult =
  | { kind: 'missing'; config: PersistedSyncConfig }
  | { kind: 'ok'; config: PersistedSyncConfig }
  | { kind: 'failed'; reason: string }
  | {
      kind: 'quarantined'
      config: PersistedSyncConfig
      backupPath: string
      reason: string
      notice: string
    }
  | {
      kind: 'corrupt-unquarantined'
      config: PersistedSyncConfig
      reason: string
      notice: string
    }

export function defaultPersistedConfig(): PersistedSyncConfig {
  return {
    version: CONFIG_FILE_VERSION,
    enabled: false,
    coreDomains: { ...DEFAULT_CORE_DOMAINS },
    optionalDomains: { ...DEFAULT_SERVICE_OPTIONAL_DOMAINS },
    botPersonasBackupOnly: false,
    relayPushEnabled: true,
    autoTrustPairedKeyHandoff: true,
    requireExecutableGate: false,
    backendId: OFFICIAL_SYNC_BACKEND_ID,
    lastKeyVerifiedAt: null,
  }
}

/**
 * Fail-closed security posture used whenever `sync/config.json` is corrupt, has an unsupported
 * schema version, or still awaits reconfiguration after a quarantine backup.
 */
export function failSafePersistedConfig(): PersistedSyncConfig {
  return {
    version: CONFIG_FILE_VERSION,
    enabled: false,
    coreDomains: {
      settings: false,
      themes: false,
      skills: false,
      mcp: false,
      workflows: false,
      'commands-roles': false,
      plugins: false,
      memory: false,
      secrets: false,
      'hosts-network': false,
      'tasks-board': false,
      'client-prefs': false,
    },
    optionalDomains: {
      botPersonas: false,
      routines: false,
      sshBookmarks: false,
      modelProviders: false,
    },
    botPersonasBackupOnly: true,
    relayPushEnabled: false,
    autoTrustPairedKeyHandoff: false,
    requireExecutableGate: true,
    backendId: OFFICIAL_SYNC_BACKEND_ID,
    lastKeyVerifiedAt: null,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseCoreDomains(raw: unknown): Record<ConfigSyncCoreDomain, boolean> {
  const out = { ...DEFAULT_CORE_DOMAINS }
  if (!isRecord(raw)) return out
  for (const domain of CONFIG_SYNC_CORE_DOMAINS) {
    if (typeof raw[domain] === 'boolean') out[domain] = raw[domain]
  }
  return out
}

function parseOptionalDomains(raw: unknown): SyncOptionalDomains {
  const out = { ...DEFAULT_SERVICE_OPTIONAL_DOMAINS }
  if (!isRecord(raw)) return out
  for (const key of CONFIG_SYNC_OPTIONAL_KEYS) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key]
  }
  return out
}

/** Validates a parsed JSON value from `sync/config.json` against the supported schema version. */
export function parsePersistedSyncConfig(
  raw: unknown,
): { ok: true; config: PersistedSyncConfig } | { ok: false; reason: string } {
  if (!isRecord(raw)) {
    return { ok: false, reason: 'expected a JSON object' }
  }
  if (raw.version !== CONFIG_FILE_VERSION) {
    const found = raw.version === undefined ? 'missing' : JSON.stringify(raw.version)
    return {
      ok: false,
      reason: `unsupported schema version ${found} (expected ${CONFIG_FILE_VERSION})`,
    }
  }
  return {
    ok: true,
    config: {
      version: CONFIG_FILE_VERSION,
      enabled: raw.enabled === true,
      coreDomains: parseCoreDomains(raw.coreDomains),
      optionalDomains: parseOptionalDomains(raw.optionalDomains),
      botPersonasBackupOnly: raw.botPersonasBackupOnly === true,
      relayPushEnabled: raw.relayPushEnabled !== false,
      autoTrustPairedKeyHandoff: raw.autoTrustPairedKeyHandoff !== false,
      requireExecutableGate: raw.requireExecutableGate === true,
      backendId:
        typeof raw.backendId === 'string' && raw.backendId.length > 0
          ? raw.backendId
          : OFFICIAL_SYNC_BACKEND_ID,
      lastKeyVerifiedAt:
        typeof raw.lastKeyVerifiedAt === 'number' && Number.isFinite(raw.lastKeyVerifiedAt)
          ? raw.lastKeyVerifiedAt
          : null,
    },
  }
}

async function latestQuarantinedConfig(configPath: string): Promise<string | null> {
  const dir = dirname(configPath)
  try {
    const names = await readdir(dir)
    const backups = names
      .filter((name) => name.startsWith('config.corrupt-') && name.endsWith('.json'))
      .sort()
    const latest = backups.at(-1)
    return latest ? join(dir, latest) : null
  } catch {
    return null
  }
}

/**
 * Loads `sync/config.json`. Corrupt JSON or unsupported schema versions are logged, moved aside
 * to `config.corrupt-<timestamp>.json`, and replaced in memory with fail-safe policies without
 * creating or overwriting `sync/config.json`.
 */
export async function loadSyncConfigFile(
  configPath: string,
  options: {
    now: () => number
    log: SyncConfigLog
    quarantine?: (path: string, now?: number) => Promise<string>
  },
): Promise<SyncConfigLoadResult> {
  const read = await readJsonFile(configPath)
  if (read.kind === 'failed') {
    return { kind: 'failed', reason: read.reason }
  }
  if (read.kind === 'missing') {
    const existingBackup = await latestQuarantinedConfig(configPath)
    if (existingBackup) {
      const backupName = basename(existingBackup)
      const notice =
        `sync/config.json was previously quarantined to ${backupName}; ` +
        'sync remains paused with fail-safe security policies until reconfigured.'
      options.log.warn(notice)
      return {
        kind: 'quarantined',
        config: failSafePersistedConfig(),
        backupPath: existingBackup,
        reason: 'previous config quarantined',
        notice,
      }
    }
    return { kind: 'missing', config: defaultPersistedConfig() }
  }

  let problemReason: string
  if (read.kind === 'ok') {
    const parsed = parsePersistedSyncConfig(read.value)
    if (parsed.ok) return { kind: 'ok', config: parsed.config }
    problemReason = parsed.reason
  } else {
    problemReason = read.reason
  }

  options.log.warn(
    `sync/config.json is invalid (${problemReason}); pausing sync with fail-safe security policies`,
  )
  const quarantine = options.quarantine ?? quarantineFile
  try {
    const backupPath = await quarantine(configPath, options.now())
    options.log.warn(`Moved invalid sync/config.json to ${backupPath}`)
    return {
      kind: 'quarantined',
      config: failSafePersistedConfig(),
      backupPath,
      reason: problemReason,
      notice:
        `sync/config.json was invalid (${problemReason}) and moved to ${basename(backupPath)}; ` +
        'sync was paused with fail-safe security policies until reconfigured.',
    }
  } catch (error) {
    options.log.error('Could not move invalid sync/config.json aside', error)
    return {
      kind: 'corrupt-unquarantined',
      config: failSafePersistedConfig(),
      reason: problemReason,
      notice:
        `sync/config.json is invalid (${problemReason}) and could not be backed up; ` +
        'sync is paused with fail-safe security policies and changes cannot be saved.',
    }
  }
}
