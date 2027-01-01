// Kettu's memory governance and routing service:
// - Routes global, project, and bot memory layers to either the built-in local Markdown driver or
//   installed `memoryBackend` plugins configured in `<memoryRoot>/settings.json` (v1 -> v2).
// - Enforces all host-owned invariants across every backend: input bounds, secret detection,
//   capability checks, non-silent degradation (never falls back to builtin on degraded plugins),
//   portable `projectKey` derivation (never sends local filesystem paths), `<kettu-memory>`
//   defanging + `INDEX_BYTES` bounding, fail-open session startup, cross-backend `moveToGlobal`,
//   reverse Undo operations, and atomic reset to `'builtin'` on plugin uninstall.

import { randomBytes } from 'node:crypto'
import { readdir, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { longer } from '@shared/artifacts'
import type { AgentId } from '@shared/agents'
import {
  isMemoryEntryId,
  MEMORY_BODY_CHARS,
  MEMORY_DESCRIPTION_CHARS,
  MEMORY_ENTRIES_PER_LAYER,
  MEMORY_TITLE_CHARS,
  type MemoryBackendId,
  type MemoryBackendStatusResponse,
  type MemoryDraft,
  type MemoryEntry,
  type MemoryImportResult,
  type MemoryImportScan,
  type MemoryImportSource,
  type MemoryLayer,
  type MemoryLayerBackendStatus,
  type MemoryLayerOverrides,
  type MemoryOverview,
  type MemoryProject,
  type MemoryProvidersConfig,
  type MemoryProvidersPatch,
  type MemoryProvidersUpdate,
  type MemoryScope,
  type MemorySource,
} from '@shared/memory'
import {
  applyMemoryProvidersPatch,
  cloneMemoryProvidersConfig,
  memoryProvidersEqual,
} from '@shared/memory-providers'
import type { Platform } from '@shared/platform'
import {
  BUILTIN_MEMORY_BACKEND_ID,
  BUILTIN_MEMORY_CAPABILITIES,
  isValidMemoryBackendId,
  MEMORY_LAYERS,
  normalizeMemoryProvidersConfig,
  parsePluginMemoryBackendId,
  PLUGIN_MEMORY_LIMITS,
  type PluginMemoryBackendInfo,
  type PluginMemoryCapabilities,
} from '@shared/plugin-memory'
import { pathKey } from '../paths'
import { buildPortableProjectIdentities, resolvePortableProjectKey } from '../portable-project-key'
import type { PluginMemoryBackendDispatcher } from '../plugin-runtime/memory-backend'
import type { InstalledMemoryBackend } from '../plugins/service'
import { writeFileAtomic, writeFileAtomicExclusive, type LogFn } from '../storage'
import {
  BuiltinMarkdownDriver,
  contentKey,
  findTitleConflict,
  isValidBotMemoryId,
  readText,
  sha256,
  type BuiltinLayer,
  type DeletedEntry,
} from './builtin-driver'
import {
  ClaudeMemoryCache,
  claudeMemoryDir,
  mapBounded,
  readClaudeMemory,
  type ClaudeMemory,
} from './claude-import'
import type {
  MemoryBackendDriver,
  MemoryDriverScope,
  MemoryListOptions,
  MemoryListPage,
} from './driver'
import {
  formatEntry,
  isValidBuiltinMemoryId,
  normalizeBody,
  oneLine,
  parseEntry,
} from './entry-file'
import { MemoryError } from './errors'
import { inLayerTurn } from './layer-turns'
import {
  botIndexText,
  botOnlyIndexText,
  INDEX_BYTES,
  indexText,
  type LayerContextInput,
  type MemoryToolAccess,
} from './index-text'
import { PluginMemoryDriver } from './plugin-driver'
import { secretKind } from '@shared/secret-shapes'

export { projectDirName } from './builtin-driver'
export { MemoryError, type MemoryErrorCode } from './errors'

export interface MemoryServicePluginRegistry {
  memoryBackends(locale: string): PluginMemoryBackendInfo[]
  memoryBackendOf(pluginId: string): InstalledMemoryBackend | null
}

export interface MemoryServiceDeps {
  /** `<host data folder>/memory` */
  root: string
  log: LogFn
  /** Kettu's projects: path and display name. */
  projects(): { path: string; name: string }[]
  /** Claude Code agents of this host and their config dirs, for import. */
  claudeAgents(): { agentId: AgentId; name: string; configDir: string }[]
  /** Optional Bot display name resolver for portable plugin scopes. */
  botName?(botId: string): Promise<string | null> | string | null
  /** Optional UI locale for localized plugin backend titles in `overview()`. */
  locale?(): string
  /** Optional plugin registry supplying installed `memoryBackend` declarations & live states. */
  plugins?: MemoryServicePluginRegistry
  /** Optional plugin runtime dispatcher for invoking `memory.*` hooks. */
  dispatcher?: Pick<
    PluginMemoryBackendDispatcher,
    'getStatus' | 'getSessionContext' | 'list' | 'get' | 'create' | 'update' | 'delete'
  >
  /** Optional Git origin repo resolver for portable `projectKey` derivation (defaults to `.git/config`). */
  resolveProjectRepoId?(projectPath: string): Promise<string | null>
  now?(): number
}

const SETTINGS_VERSION = 2
const UNDO_BUILTIN_VERSION = 1
const UNDO_PLUGIN_VERSION = 2
const UNDO_KEPT = 500
const UNDO_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000
/** Short-lived cache TTL for `overview()` (invalidated immediately on any write or provider change). */
const OVERVIEW_CACHE_MS = 15_000
/** Max concurrent directory/project filesystem operations during `importScan()`. */
const IMPORT_SCAN_CONCURRENCY = 8
/** Max pages fetched per scope when deduplicating against an external plugin backend on import. */
const IMPORT_LIST_MAX_PAGES = 20
/** `<time in base 36>-<8 hex>`, so undo record filenames sort chronologically. */
const UNDO_ID = /^[0-9a-z]{9}-[0-9a-f]{8}$/
const PLATFORM = process.platform as Platform

/** v1 undo record for built-in local Markdown files (raw before text + SHA-256 of after text). */
interface BuiltinUndoRecord {
  version: 1
  layer: MemoryLayer
  project: string | null
  botId?: string | null
  memoryId: string
  /** File text before the write; null when the write created it. */
  before: string | null
  /** SHA-256 of the file text the write left; null when it deleted the file. */
  after: string | null
}

/** v2 undo record for external memory backend plugins (semantic reverse operations). */
interface PluginUndoRecord {
  version: 2
  backend: MemoryBackendId
  layer: MemoryLayer
  project: string | null
  botId?: string | null
  memoryId: string
  /** Original write action (`create` -> undo deletes; `update` -> undo updates; `delete` -> undo creates). */
  op: 'create' | 'update' | 'delete'
  beforeEntry: {
    title: string
    description: string
    body: string
    source: MemorySource
  } | null
  /** Fingerprint of the entry as the write left it, or null when deleted. */
  afterHash: string | null
}

type UndoRecord = BuiltinUndoRecord | PluginUndoRecord

/** Planned additions for one target scope (global or a single project) during `import()`. */
interface ImportPlan {
  layer: 'global' | 'project'
  driver: MemoryBackendDriver | null
  driverScope: MemoryDriverScope
  entries: MemoryEntry[]
  /** Normalized title and body of every entry held or scheduled for import, to skip copies. */
  held: Set<string>
  adds: Omit<MemoryEntry, 'id'>[]
}

function importContentKey(entry: { title: string; body: string }): string {
  return contentKey({ title: oneLine(entry.title), body: normalizeBody(entry.body) })
}

interface ResolvedRoute {
  backendId: MemoryBackendId
  overridden: boolean
  state: MemoryLayerBackendStatus['state']
  capabilities: PluginMemoryCapabilities | null
  driver: MemoryBackendDriver | null
  error: string | null
  statusText: string | null
}

function entryFingerprint(entry: Pick<MemoryEntry, 'title' | 'description' | 'body'>): string {
  return sha256(`${entry.title}\u0000${entry.description}\u0000${entry.body}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export class MemoryService {
  private on = true
  private botOn = true
  private providers: MemoryProvidersConfig = { defaultBackend: BUILTIN_MEMORY_BACKEND_ID }
  private readonly builtin: BuiltinMarkdownDriver
  private readonly listeners = new Set<(scope?: MemoryScope) => void>()
  /** Serializes writes so counts, IDs, undo checks, and settings mutations see consistent state. */
  private tail: Promise<unknown> = Promise.resolve()
  /** Short-lived cache of `overview()` to avoid rescanning all project folders repeatedly. */
  private overviewCache: { at: number; key: string; value: MemoryOverview } | null = null
  private overviewInFlight: { key: string; promise: Promise<MemoryOverview> } | null = null
  private importScanInFlight: { key: string; promise: Promise<MemoryImportScan> } | null = null
  private overviewVersion = 0
  /** Stat-validated cache for external Claude Code memory folders and deduplicated warnings. */
  private readonly claudeCache = new ClaudeMemoryCache()
  private readonly refusedImportWarnings = new Map<string, string>()

  constructor(private readonly deps: MemoryServiceDeps) {
    this.builtin = new BuiltinMarkdownDriver({
      root: deps.root,
      log: deps.log,
      projects: () => deps.projects(),
      now: () => this.now(),
    })
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run)
    this.tail = result.catch(() => undefined)
    return result
  }

  private changed(scope?: MemoryScope): void {
    this.overviewVersion++
    this.overviewCache = null
    for (const listener of this.listeners) {
      try {
        listener(scope)
      } catch (error) {
        this.deps.log('error', `A memory listener failed: ${(error as Error).message}`)
      }
    }
  }

  onChange(listener: (scope?: MemoryScope) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Invalidates the overview cache when plugin enablement, settings, or script state changes. */
  invalidateOverviewCache(): void {
    this.overviewVersion++
    this.overviewCache = null
  }

  // Settings (v1 -> v2 migration) & per-layer routing.

  private get settingsFile(): string {
    return path.join(this.deps.root, 'settings.json')
  }

  private async persistSettings(next?: {
    enabled?: boolean
    botEnabled?: boolean
    providers?: MemoryProvidersConfig
  }): Promise<void> {
    const cleanProviders = cloneMemoryProvidersConfig(next?.providers ?? this.providers)
    const payload = {
      version: SETTINGS_VERSION,
      enabled: next?.enabled ?? this.on,
      botEnabled: next?.botEnabled ?? this.botOn,
      defaultBackend: cleanProviders.defaultBackend,
      ...(cleanProviders.layerOverrides ? { layerOverrides: cleanProviders.layerOverrides } : {}),
    }
    await writeFileAtomic(this.settingsFile, `${JSON.stringify(payload, null, 2)}\n`)
  }

  /** Reads `settings.json`, smoothly upgrading v1 `{ version: 1, enabled }` to v2 in memory. */
  async load(): Promise<void> {
    const text = await readText(this.settingsFile).catch((error: Error) => {
      this.deps.log('warn', `Could not read memory settings: ${error.message}`)
      return null
    })
    if (text === null) return
    try {
      const data = JSON.parse(text) as Record<string, unknown>
      if (!isRecord(data) || typeof data.enabled !== 'boolean') {
        throw new Error('enabled is not a boolean')
      }
      this.on = data.enabled
      if (typeof data.botEnabled === 'boolean') {
        this.botOn = data.botEnabled
      } else {
        if (data.botEnabled !== undefined) {
          this.deps.log(
            'warn',
            `Invalid memory botEnabled "${String(data.botEnabled)}", defaulting to enabled (${String(data.enabled)})`,
          )
        }
        this.botOn = data.enabled
      }
      if (
        data.version === 2 ||
        data.defaultBackend !== undefined ||
        data.layerOverrides !== undefined
      ) {
        let defaultBackend: MemoryBackendId = BUILTIN_MEMORY_BACKEND_ID
        if (data.defaultBackend !== undefined) {
          if (isValidMemoryBackendId(data.defaultBackend)) {
            defaultBackend = data.defaultBackend
          } else {
            this.deps.log(
              'warn',
              `Invalid memory defaultBackend "${String(data.defaultBackend)}", defaulting to builtin`,
            )
          }
        }
        const layerOverrides: MemoryLayerOverrides = {}
        if (isRecord(data.layerOverrides)) {
          for (const layer of MEMORY_LAYERS) {
            const raw = data.layerOverrides[layer]
            if (raw === undefined || raw === null) continue
            if (isValidMemoryBackendId(raw)) {
              layerOverrides[layer] = raw
            } else {
              this.deps.log(
                'warn',
                `Invalid memory layer override for ${layer} ("${String(raw)}"), ignoring`,
              )
            }
          }
        }
        this.providers =
          Object.keys(layerOverrides).length > 0
            ? { defaultBackend, layerOverrides }
            : { defaultBackend }
      } else {
        this.providers = { defaultBackend: BUILTIN_MEMORY_BACKEND_ID }
      }
    } catch (error) {
      this.deps.log(
        'warn',
        `Memory settings are not valid, so memory stays on: ${(error as Error).message}`,
      )
    }
  }

  get enabled(): boolean {
    return this.on
  }

  /** Whether Bot memory (`layer: "bot"`) is enabled independently of global/project memory. */
  get botEnabled(): boolean {
    return this.botOn
  }

  /** Whether `layer` is currently enabled for session injection and MCP memory tools. */
  isLayerEnabled(layer: MemoryLayer): boolean {
    return layer === 'bot' ? this.botOn : this.on
  }

  setEnabled(on: boolean): Promise<void> {
    return this.exclusive(async () => {
      await this.persistSettings({ enabled: on })
      this.on = on
      this.changed()
    })
  }

  setBotEnabled(on: boolean): Promise<void> {
    return this.exclusive(async () => {
      await this.persistSettings({ botEnabled: on })
      this.botOn = on
      this.changed()
    })
  }

  /** Returns a defensive copy of the current backend routing configuration. */
  providersConfig(): MemoryProvidersConfig {
    return cloneMemoryProvidersConfig(this.providers)
  }

  /**
   * Updates backend routing configuration (`defaultBackend` + `layerOverrides`) atomically without
   * deleting local MD files. When `input.patch` is present, only the fields specified on the patch
   * are merged onto the current configuration so concurrent independent edits never clobber one
   * another; without `patch`, the payload replaces the full configuration for backward compatibility.
   */
  setProviders(input: MemoryProvidersUpdate): Promise<MemoryProvidersConfig> {
    return this.exclusive(async () => {
      if (!isRecord(input)) {
        throw new MemoryError('invalid', 'Memory providers update must be an object.')
      }

      let next: MemoryProvidersConfig
      if (input.patch !== undefined) {
        if (!isRecord(input.patch)) {
          throw new MemoryError('invalid', 'patch must be an object.')
        }
        const validatedPatch: MemoryProvidersPatch = {}
        let hasChange = false
        if (input.patch.defaultBackend !== undefined) {
          if (!isValidMemoryBackendId(input.patch.defaultBackend)) {
            throw new MemoryError(
              'invalid',
              'defaultBackend must be "builtin" or a valid plugin backend id.',
            )
          }
          if (input.patch.defaultBackend !== this.providers.defaultBackend) {
            this.assertKnownBackendForConfig(input.patch.defaultBackend, null)
          }
          validatedPatch.defaultBackend = input.patch.defaultBackend
          hasChange = true
        }
        if (input.patch.layerOverrides !== undefined) {
          if (!isRecord(input.patch.layerOverrides)) {
            throw new MemoryError('invalid', 'layerOverrides must be an object.')
          }
          const validatedOverrides: MemoryLayerOverrides = {}
          for (const [key, value] of Object.entries(input.patch.layerOverrides)) {
            if (!(MEMORY_LAYERS as readonly string[]).includes(key)) {
              throw new MemoryError('invalid', `Unknown memory layer "${key}".`)
            }
            if (value === undefined) continue
            const layer = key as MemoryLayer
            if (value === null) {
              validatedOverrides[layer] = null
              hasChange = true
              continue
            }
            if (!isValidMemoryBackendId(value)) {
              throw new MemoryError('invalid', `Invalid backend id for layer "${layer}".`)
            }
            if (value !== this.providers.layerOverrides?.[layer]) {
              this.assertKnownBackendForConfig(value, layer)
            }
            validatedOverrides[layer] = value
            hasChange = true
          }
          if (Object.keys(validatedOverrides).length > 0) {
            validatedPatch.layerOverrides = validatedOverrides
          }
        }
        if (!hasChange) {
          throw new MemoryError(
            'invalid',
            'patch must specify defaultBackend or at least one layer override.',
          )
        }
        next = applyMemoryProvidersPatch(this.providers, validatedPatch)
      } else {
        if (!('defaultBackend' in input) || !isValidMemoryBackendId(input.defaultBackend)) {
          throw new MemoryError(
            'invalid',
            'defaultBackend must be "builtin" or a valid plugin backend id.',
          )
        }
        if (input.defaultBackend !== this.providers.defaultBackend) {
          this.assertKnownBackendForConfig(input.defaultBackend, null)
        }

        const overrides: MemoryLayerOverrides = {}
        const rawOverrides = 'layerOverrides' in input ? input.layerOverrides : undefined
        if (rawOverrides !== undefined) {
          if (!isRecord(rawOverrides)) {
            throw new MemoryError('invalid', 'layerOverrides must be an object.')
          }
          for (const [key, value] of Object.entries(rawOverrides)) {
            if (!(MEMORY_LAYERS as readonly string[]).includes(key)) {
              throw new MemoryError('invalid', `Unknown memory layer "${key}".`)
            }
            const layer = key as MemoryLayer
            if (value === null || value === undefined) continue
            if (!isValidMemoryBackendId(value)) {
              throw new MemoryError('invalid', `Invalid backend id for layer "${layer}".`)
            }
            if (value !== this.providers.layerOverrides?.[layer]) {
              this.assertKnownBackendForConfig(value, layer)
            }
            overrides[layer] = value
          }
        }

        next =
          Object.keys(overrides).length > 0
            ? { defaultBackend: input.defaultBackend, layerOverrides: overrides }
            : { defaultBackend: input.defaultBackend }
      }

      await this.persistSettings({ providers: next })
      this.providers = next
      this.deps.log('info', `Memory routing updated: default=${next.defaultBackend}`)
      this.changed()
      return cloneMemoryProvidersConfig(this.providers)
    })
  }

  /** Applies synced provider routing from E2EE `settings` sync without requiring plugins to be installed yet. */
  syncApplyProviders(input: MemoryProvidersConfig): Promise<void> {
    return this.exclusive(async () => {
      const normalized = normalizeMemoryProvidersConfig(input)
      if (memoryProvidersEqual(this.providers, normalized)) return
      await this.persistSettings({ providers: normalized })
      this.providers = normalized
      this.changed()
    })
  }

  /** Atomically resets any `defaultBackend` / `layerOverrides` referencing an uninstalled plugin back to `'builtin'`. */
  onPluginUninstalled(pluginId: string): Promise<boolean> {
    return this.exclusive(async () => {
      let modified = false
      let nextDefault: MemoryBackendId = this.providers.defaultBackend
      if (parsePluginMemoryBackendId(nextDefault)?.pluginId === pluginId) {
        nextDefault = BUILTIN_MEMORY_BACKEND_ID
        modified = true
      }

      const nextOverrides: MemoryLayerOverrides = {}
      for (const layer of MEMORY_LAYERS) {
        const current = this.providers.layerOverrides?.[layer]
        if (!current) continue
        if (parsePluginMemoryBackendId(current)?.pluginId === pluginId) {
          modified = true
          // If the default is a different external plugin, explicitly pin this layer to builtin
          // rather than silently redirecting it to another third-party plugin.
          if (nextDefault !== BUILTIN_MEMORY_BACKEND_ID) {
            nextOverrides[layer] = BUILTIN_MEMORY_BACKEND_ID
          }
        } else {
          nextOverrides[layer] = current
        }
      }

      if (!modified) return false
      const next: MemoryProvidersConfig =
        Object.keys(nextOverrides).length > 0
          ? { defaultBackend: nextDefault, layerOverrides: nextOverrides }
          : { defaultBackend: nextDefault }
      await this.persistSettings({ providers: next })
      this.providers = next
      this.deps.log(
        'info',
        `Memory routing reset layers from uninstalled plugin ${pluginId} back to builtin`,
      )
      this.changed()
      return true
    })
  }

  /**
   * Puts back the routing an undone uninstall reset, only while it is still `expected`, the
   * routing the reset left: a change made since wins.
   */
  restoreProviders(
    expected: MemoryProvidersConfig,
    before: MemoryProvidersConfig,
  ): Promise<boolean> {
    return this.exclusive(async () => {
      if (!memoryProvidersEqual(this.providers, expected)) return false
      const next = normalizeMemoryProvidersConfig(before)
      await this.persistSettings({ providers: next })
      this.providers = next
      this.changed()
      return true
    })
  }

  /** Returns the memory layers currently routed to `pluginId` (for uninstall impact previews). */
  activeLayersForPlugin(pluginId: string): MemoryLayer[] {
    const layers: MemoryLayer[] = []
    for (const layer of MEMORY_LAYERS) {
      const route = this.resolveLayerRoute(layer)
      if (parsePluginMemoryBackendId(route.backendId)?.pluginId === pluginId) {
        layers.push(layer)
      }
    }
    return layers
  }

  /** Whether `layer` is currently routed to Kettu's built-in local Markdown backend. */
  isBuiltinLayer(layer: MemoryLayer): boolean {
    return this.resolveLayerRoute(layer).backendId === BUILTIN_MEMORY_BACKEND_ID
  }

  /** Returns the effective backend ID and health state for `layer`. */
  layerStatus(layer: MemoryLayer): MemoryLayerBackendStatus {
    const route = this.resolveLayerRoute(layer)
    return {
      backendId: route.backendId,
      overridden: route.overridden,
      state: route.state,
      capabilities: route.capabilities ? { ...route.capabilities } : null,
      ...(route.error !== null ? { error: route.error } : {}),
      ...(route.statusText !== null ? { statusText: route.statusText } : {}),
    }
  }

  /** Probes live status of `'builtin'` or an installed plugin memory backend (5,000 ms deadline). */
  async backendStatus(backendId: MemoryBackendId): Promise<MemoryBackendStatusResponse> {
    if (backendId === BUILTIN_MEMORY_BACKEND_ID) {
      const status = await this.builtin.getStatus()
      return {
        backendId: BUILTIN_MEMORY_BACKEND_ID,
        state: 'ready',
        healthy: status.healthy,
        ...(status.summary !== undefined ? { summary: status.summary } : {}),
        ...(status.counts !== undefined ? { counts: status.counts } : {}),
        ...(status.quota !== undefined ? { quota: status.quota } : {}),
      }
    }
    const parsed = parsePluginMemoryBackendId(backendId)
    if (!parsed) {
      throw new MemoryError('invalid', `Invalid memory backend id "${String(backendId)}".`)
    }
    const installed = this.deps.plugins?.memoryBackendOf(parsed.pluginId) ?? null
    if (!installed || installed.decl.id !== parsed.backendId) {
      return {
        backendId,
        state: 'missing',
        healthy: false,
        error: `Memory backend "${backendId}" is not installed.`,
      }
    }
    if (installed.state !== 'ready') {
      return {
        backendId,
        state: installed.state,
        healthy: false,
        error: this.degradedMessage(installed),
      }
    }
    if (!this.deps.dispatcher) {
      return {
        backendId,
        state: 'error',
        healthy: false,
        error: 'Plugin memory runtime is not available.',
      }
    }
    const answer = await this.deps.dispatcher.getStatus(backendId)
    if (!answer.ok) {
      return {
        backendId,
        state: answer.code === 'needs_setup' ? 'needs_setup' : 'error',
        healthy: false,
        error: answer.message,
      }
    }
    return {
      backendId,
      state: answer.result.healthy ? 'ready' : 'error',
      healthy: answer.result.healthy,
      ...(answer.result.summary !== undefined ? { summary: answer.result.summary } : {}),
      ...(answer.result.counts !== undefined ? { counts: answer.result.counts } : {}),
      ...(answer.result.quota !== undefined ? { quota: answer.result.quota } : {}),
    }
  }

  private assertKnownBackendForConfig(backendId: MemoryBackendId, layer: MemoryLayer | null): void {
    if (backendId === BUILTIN_MEMORY_BACKEND_ID) return
    const parsed = parsePluginMemoryBackendId(backendId)!
    const installed = this.deps.plugins?.memoryBackendOf(parsed.pluginId) ?? null
    if (!installed || installed.decl.id !== parsed.backendId) {
      throw new MemoryError('invalid', `Memory backend "${backendId}" is not installed.`)
    }
    if (layer !== null && !installed.decl.layers.includes(layer)) {
      throw new MemoryError(
        'invalid',
        `Memory backend "${installed.decl.id}" does not support the "${layer}" layer.`,
      )
    }
  }

  private degradedMessage(installed: InstalledMemoryBackend): string {
    if (installed.state === 'needs_setup') {
      return `Memory backend "${installed.decl.id}" requires setup before it can be used.`
    }
    if (installed.state === 'disabled') {
      return `Memory backend plugin "${installed.decl.id}" is disabled.`
    }
    return `Memory backend plugin "${installed.decl.id}" is stopped after repeated errors.`
  }

  private resolveLayerRoute(layer: MemoryLayer): ResolvedRoute {
    const override = this.providers.layerOverrides?.[layer] ?? null
    const overridden = override !== null
    const configuredId: MemoryBackendId = override ?? this.providers.defaultBackend
    if (configuredId === BUILTIN_MEMORY_BACKEND_ID) {
      return {
        backendId: BUILTIN_MEMORY_BACKEND_ID,
        overridden,
        state: 'ready',
        capabilities: BUILTIN_MEMORY_CAPABILITIES,
        driver: this.builtin,
        error: null,
        statusText: null,
      }
    }

    const parsed = parsePluginMemoryBackendId(configuredId)
    if (!parsed) {
      return {
        backendId: configuredId,
        overridden,
        state: 'error',
        capabilities: null,
        driver: null,
        error: `Invalid memory backend id "${configuredId}".`,
        statusText: null,
      }
    }

    const installed = this.deps.plugins?.memoryBackendOf(parsed.pluginId) ?? null
    if (!installed || installed.decl.id !== parsed.backendId) {
      return {
        backendId: configuredId,
        overridden,
        state: 'missing',
        capabilities: null,
        driver: null,
        error: `Memory backend "${configuredId}" is not installed.`,
        statusText: null,
      }
    }

    if (!installed.decl.layers.includes(layer)) {
      if (!overridden) {
        // The inherited default backend intentionally excludes this layer -> use builtin for it.
        return {
          backendId: BUILTIN_MEMORY_BACKEND_ID,
          overridden: false,
          state: 'ready',
          capabilities: BUILTIN_MEMORY_CAPABILITIES,
          driver: this.builtin,
          error: null,
          statusText: null,
        }
      }
      return {
        backendId: configuredId,
        overridden: true,
        state: 'error',
        capabilities: installed.decl.capabilities,
        driver: null,
        error: `Memory backend "${installed.decl.id}" does not support the "${layer}" layer.`,
        statusText: installed.statusText,
      }
    }

    if (installed.state !== 'ready') {
      return {
        backendId: configuredId,
        overridden,
        state: installed.state,
        capabilities: installed.decl.capabilities,
        driver: null,
        error: this.degradedMessage(installed),
        statusText: installed.statusText,
      }
    }

    if (!this.deps.dispatcher) {
      return {
        backendId: configuredId,
        overridden,
        state: 'error',
        capabilities: installed.decl.capabilities,
        driver: null,
        error: 'Plugin memory runtime is not available.',
        statusText: installed.statusText,
      }
    }

    return {
      backendId: configuredId,
      overridden,
      state: 'ready',
      capabilities: installed.decl.capabilities,
      driver: new PluginMemoryDriver(configuredId, installed.decl, this.deps.dispatcher),
      error: null,
      statusText: installed.statusText,
    }
  }

  /**
   * Resolves the active driver for `layer`. A degraded or missing external backend NEVER silently
   * falls back to `builtin`; instead it throws a structured `MemoryError('unavailable', ...)`.
   */
  private requireDriver(layer: MemoryLayer): { route: ResolvedRoute; driver: MemoryBackendDriver } {
    const route = this.resolveLayerRoute(layer)
    if (route.driver !== null) return { route, driver: route.driver }
    const pluginCode = route.state === 'needs_setup' ? 'needs_setup' : 'failed'
    throw new MemoryError(
      'unavailable',
      route.error ?? `Memory backend "${route.backendId}" is unavailable for ${layer} memory.`,
      pluginCode,
    )
  }

  // Scope resolution.

  private knownProject(project: string): { path: string; name: string } | null {
    const key = pathKey(project, PLATFORM)
    return this.deps.projects().find((known) => pathKey(known.path, PLATFORM) === key) ?? null
  }

  /** The local Markdown folder of a Bot's own memory layer. */
  botFolder(botId: string): string {
    return this.builtin.botLayer(botId).dir
  }

  private async toDriverScope(
    scope: MemoryScope,
    needPortableKey: boolean,
  ): Promise<MemoryDriverScope> {
    if (scope.layer === 'global') return { layer: 'global' }
    if (scope.layer === 'bot') {
      // Reuse botId format validation from builtin driver.
      this.builtin.botLayer(scope.botId)
      const resolvedName =
        needPortableKey && this.deps.botName ? await this.deps.botName(scope.botId) : null
      const name = resolvedName?.trim() || scope.botId
      return { layer: 'bot', bot: { id: scope.botId, name } }
    }
    const known = this.knownProject(scope.project)
    if (!known) throw new MemoryError('not_found', `Kettu has no project at ${scope.project}.`)
    const key = needPortableKey
      ? await resolvePortableProjectKey(
          known,
          this.deps.projects(),
          this.deps.resolveProjectRepoId,
          PLATFORM,
        )
      : ''
    return { layer: 'project', project: { path: known.path, name: known.name, key } }
  }

  // Host-owned validation & secret scanning.

  /** The draft as it is written: trimmed, single-line title/description, within bounds, secret-free. */
  private clean(draft: MemoryDraft, raw = ''): MemoryDraft {
    if (
      typeof draft !== 'object' ||
      draft === null ||
      typeof draft.title !== 'string' ||
      typeof draft.description !== 'string' ||
      typeof draft.body !== 'string'
    ) {
      throw new MemoryError('invalid', 'An entry needs a title, a description and a body.')
    }
    const title = oneLine(draft.title)
    const description = oneLine(draft.description)
    const body = normalizeBody(draft.body)
    if (title === '') throw new MemoryError('invalid', { key: 'memory.titleEmpty' })
    if (longer(title, MEMORY_TITLE_CHARS)) {
      throw new MemoryError('invalid', {
        key: 'memory.titleTooLong',
        params: { max: MEMORY_TITLE_CHARS },
      })
    }
    if (longer(description, MEMORY_DESCRIPTION_CHARS)) {
      throw new MemoryError('invalid', {
        key: 'memory.descriptionTooLong',
        params: { max: MEMORY_DESCRIPTION_CHARS },
      })
    }
    if (longer(body, MEMORY_BODY_CHARS)) {
      throw new MemoryError('invalid', {
        key: 'memory.bodyTooLong',
        params: { max: MEMORY_BODY_CHARS },
      })
    }
    const secret = secretKind(`${title}\n${description}\n${body}`) ?? secretKind(raw)
    if (secret !== null) {
      throw new MemoryError(
        'secret',
        `This seems to hold ${secret}. Memory never keeps secrets; leave it out.`,
      )
    }
    return { title, description, body }
  }

  /** Checks a write as `save` would and gives the cleaned draft without writing anything. */
  async check(scope: MemoryScope, id: string | null, draft: MemoryDraft): Promise<MemoryDraft> {
    const clean = this.clean(draft)
    return this.exclusive(async () => {
      const { driver } = this.requireDriver(scope.layer)
      if (id === null && !driver.capabilities.write) {
        throw new MemoryError(
          'read_only',
          `${scope.layer} memory is read-only and does not allow creating entries.`,
          'read_only',
        )
      }
      if (id !== null && !driver.capabilities.update) {
        throw new MemoryError(
          'read_only',
          `${scope.layer} memory does not allow updating entries.`,
          'read_only',
        )
      }
      const driverScope = await this.toDriverScope(scope, !driver.isBuiltin)
      if (driver.isBuiltin) {
        await this.builtin.checkWrite(this.builtin.layerFor(driverScope), id, clean)
        return clean
      }
      if (id !== null) {
        if (!isMemoryEntryId(id)) throw this.missing(id)
        const existing = await driver.get(driverScope, id)
        if (!existing) throw this.missing(id)
        if (existing.readOnly) {
          throw new MemoryError('read_only', `Memory entry ${id} is read-only.`, 'read_only')
        }
      }
      return clean
    })
  }

  /** Checks whether deleting `id` in `scope` is permitted (used before proposing a delete card). */
  async checkDelete(scope: MemoryScope, id: string): Promise<MemoryEntry> {
    const { driver } = this.requireDriver(scope.layer)
    if (!driver.capabilities.delete) {
      throw new MemoryError(
        'read_only',
        `${scope.layer} memory does not allow deleting entries.`,
        'read_only',
      )
    }
    const driverScope = await this.toDriverScope(scope, !driver.isBuiltin)
    const entry = await driver.get(driverScope, id)
    if (!entry) throw this.missing(id)
    if (entry.readOnly) {
      throw new MemoryError('read_only', `Memory entry ${id} is read-only.`, 'read_only')
    }
    return entry
  }

  private missing(id: string): MemoryError {
    return new MemoryError('not_found', `No memory entry has the id ${id}.`)
  }

  // Reading.

  private overviewKey(): string {
    const projects = this.deps
      .projects()
      .map((p) => `${p.path}\0${p.name}`)
      .join('\n')
    const agents = this.deps
      .claudeAgents()
      .map((a) => `${a.agentId}\0${a.configDir}`)
      .join('\n')
    const locale = this.deps.locale?.() ?? 'en'
    const backends = JSON.stringify(this.deps.plugins?.memoryBackends(locale) ?? [])
    return `${this.on ? '1' : '0'}:${this.botOn ? '1' : '0'}\u0001${JSON.stringify(this.providers)}\u0001${backends}\u0001${projects}\u0001${agents}`
  }

  async overview(): Promise<MemoryOverview> {
    const key = this.overviewKey()
    const now = this.now()
    if (
      this.overviewCache &&
      this.overviewCache.key === key &&
      now - this.overviewCache.at < OVERVIEW_CACHE_MS
    ) {
      return this.overviewCache.value
    }
    if (this.overviewInFlight && this.overviewInFlight.key === key) {
      return this.overviewInFlight.promise
    }
    const startVersion = this.overviewVersion
    const promise = (async (): Promise<MemoryOverview> => {
      const locale = this.deps.locale?.() ?? 'en'
      const availableBackends = this.deps.plugins?.memoryBackends(locale) ?? []
      const layers: Record<MemoryLayer, MemoryLayerBackendStatus> = {
        global: this.layerStatus('global'),
        project: this.layerStatus('project'),
        bot: this.layerStatus('bot'),
      }

      const projectRoute = this.resolveLayerRoute('project')
      let countFailed = false
      const readProjects = (): Promise<MemoryProject[]> =>
        Promise.all(
          this.deps.projects().map(async (project): Promise<MemoryProject> => {
            if (projectRoute.backendId === BUILTIN_MEMORY_BACKEND_ID) {
              try {
                const ids = await this.builtin.ids(this.builtin.projectLayer(project))
                return { path: project.path, name: project.name, count: ids.length }
              } catch (error) {
                // One unreadable folder must not hide the memory of every other project.
                countFailed = true
                this.deps.log(
                  'warn',
                  `Could not count the memory of ${project.path}: ${(error as Error).message}`,
                )
                return { path: project.path, name: project.name, count: 0, countUnknown: true }
              }
            }
            // Avoid N fan-out HTTP calls to external backends when rendering overview.
            return { path: project.path, name: project.name, count: 0, countUnknown: true }
          }),
        )

      const globalRoute = this.resolveLayerRoute('global')
      const readGlobal = async (): Promise<MemoryEntry[]> => {
        if (!globalRoute.driver) return []
        try {
          const page = await globalRoute.driver.list({ layer: 'global' })
          return page.items
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          layers.global = {
            ...layers.global,
            state:
              error instanceof MemoryError && error.pluginCode === 'needs_setup'
                ? 'needs_setup'
                : 'error',
            error: message,
          }
          return []
        }
      }

      const [projects, global, scan] = await Promise.all([
        readProjects(),
        readGlobal(),
        this.importScan(),
      ])
      const importable = scan.sources.reduce((sum, source) => sum + source.entries.length, 0)
      const value: MemoryOverview = {
        enabled: this.on,
        botEnabled: this.botOn,
        global,
        projects,
        importable,
        providers: cloneMemoryProvidersConfig(this.providers),
        availableBackends,
        layers,
      }
      if (this.overviewVersion === startVersion && !countFailed) {
        this.overviewCache = { at: this.now(), key, value }
      }
      return value
    })().finally(() => {
      if (this.overviewInFlight?.promise === promise) this.overviewInFlight = null
    })
    this.overviewInFlight = { key, promise }
    return promise
  }

  /** Lists entries for `scope` with optional query and pagination metadata. */
  async listPage(scope: MemoryScope, options?: MemoryListOptions): Promise<MemoryListPage> {
    const { driver } = this.requireDriver(scope.layer)
    const driverScope = await this.toDriverScope(scope, !driver.isBuiltin)
    return driver.list(driverScope, options)
  }

  /** The scope's entries, newest updated first (or matching `options` when supplied). */
  async list(scope: MemoryScope, options?: MemoryListOptions): Promise<MemoryEntry[]> {
    return (await this.listPage(scope, options)).items
  }

  /** The scope's builtin entries that were deleted here, which cloud sync may delete elsewhere. */
  async deletions(scope: MemoryScope): Promise<DeletedEntry[]> {
    return this.builtin.deletions(this.builtin.layerFor(await this.toDriverScope(scope, false)))
  }

  async get(scope: MemoryScope, id: string): Promise<MemoryEntry | null> {
    const { driver } = this.requireDriver(scope.layer)
    if (!isMemoryEntryId(id)) return null
    const driverScope = await this.toDriverScope(scope, !driver.isBuiltin)
    return driver.get(driverScope, id)
  }

  // Writing.

  /** New entry when `id` is null. Validates limits, refuses secrets. Returns undo id (or null if unsupported). */
  async save(
    scope: MemoryScope,
    id: string | null,
    draft: MemoryDraft,
    by: MemorySource,
    /** Dates a new builtin entry, for an import that lists its entries in an order of its own. */
    at?: number,
  ): Promise<{ entry: MemoryEntry; undo: string | null }> {
    const clean = this.clean(draft)
    return this.exclusive(async () => {
      const { route, driver } = this.requireDriver(scope.layer)
      if (id === null && !driver.capabilities.write) {
        throw new MemoryError(
          'read_only',
          `${scope.layer} memory is read-only and does not allow creating entries.`,
          'read_only',
        )
      }
      if (id !== null && !driver.capabilities.update) {
        throw new MemoryError(
          'read_only',
          `${scope.layer} memory does not allow updating entries.`,
          'read_only',
        )
      }
      const driverScope = await this.toDriverScope(scope, !driver.isBuiltin)
      if (driver.isBuiltin) {
        const layer = this.builtin.layerFor(driverScope)
        const { entry, existing, before, after } = await this.builtin.saveWithRaw(
          layer,
          id,
          clean,
          by,
          at,
        )
        const undo = await this.recordBuiltinUndo(layer, entry.id, before, after)
        this.deps.log(
          'info',
          `Memory ${existing ? 'updated' : 'added'} ${scope.layer} entry ${entry.id}${by.agentId ? ` for ${by.agentId}` : ''}`,
        )
        this.changed(scope)
        return { entry, undo }
      }

      if (id === null) {
        const entry = await driver.create(driverScope, clean, by)
        const undo = driver.capabilities.delete
          ? await this.recordPluginUndo({
              backend: route.backendId,
              scope,
              memoryId: entry.id,
              op: 'create',
              beforeEntry: null,
              afterHash: entryFingerprint(entry),
            })
          : null
        this.deps.log(
          'info',
          `Memory added ${scope.layer} entry ${entry.id} via ${route.backendId}${by.agentId ? ` for ${by.agentId}` : ''}`,
        )
        this.changed(scope)
        return { entry, undo }
      }

      if (!isMemoryEntryId(id)) throw this.missing(id)
      const existing = await driver.get(driverScope, id)
      if (!existing) throw this.missing(id)
      if (existing.readOnly) {
        throw new MemoryError('read_only', `Memory entry ${id} is read-only.`, 'read_only')
      }
      const entry = await driver.update(driverScope, id, clean, by)
      const undo = driver.capabilities.update
        ? await this.recordPluginUndo({
            backend: route.backendId,
            scope,
            memoryId: entry.id,
            op: 'update',
            beforeEntry: {
              title: existing.title,
              description: existing.description,
              body: existing.body,
              source: { ...existing.source },
            },
            afterHash: entryFingerprint(entry),
          })
        : null
      this.deps.log(
        'info',
        `Memory updated ${scope.layer} entry ${entry.id} via ${route.backendId}${by.agentId ? ` for ${by.agentId}` : ''}`,
      )
      this.changed(scope)
      return { entry, undo }
    })
  }

  async remove(
    scope: MemoryScope,
    id: string,
    by: MemorySource,
  ): Promise<{ undo: string | null; title: string }> {
    return this.exclusive(async () => {
      const { route, driver } = this.requireDriver(scope.layer)
      if (!driver.capabilities.delete) {
        throw new MemoryError(
          'read_only',
          `${scope.layer} memory does not allow deleting entries.`,
          'read_only',
        )
      }
      const driverScope = await this.toDriverScope(scope, !driver.isBuiltin)
      if (driver.isBuiltin) {
        const layer = this.builtin.layerFor(driverScope)
        const { title, before } = await this.builtin.removeWithRaw(layer, id)
        const undo = await this.recordBuiltinUndo(layer, id, before, null)
        this.deps.log(
          'info',
          `Memory removed ${scope.layer} entry ${id}${by.agentId ? ` for ${by.agentId}` : ''}`,
        )
        this.changed(scope)
        return { undo, title }
      }

      if (!isMemoryEntryId(id)) throw this.missing(id)
      const existing = await driver.get(driverScope, id)
      if (!existing) throw this.missing(id)
      if (existing.readOnly) {
        throw new MemoryError('read_only', `Memory entry ${id} is read-only.`, 'read_only')
      }
      const deleted = await driver.delete(driverScope, id)
      if (!deleted) throw this.missing(id)
      const undo = driver.capabilities.write
        ? await this.recordPluginUndo({
            backend: route.backendId,
            scope,
            memoryId: id,
            op: 'delete',
            beforeEntry: {
              title: existing.title,
              description: existing.description,
              body: existing.body,
              source: { ...existing.source },
            },
            afterHash: null,
          })
        : null
      this.deps.log(
        'info',
        `Memory removed ${scope.layer} entry ${id} via ${route.backendId}${by.agentId ? ` for ${by.agentId}` : ''}`,
      )
      this.changed(scope)
      return { undo, title: existing.title }
    })
  }

  /** Upserts an E2EE synced memory entry into builtin Markdown storage preserving stable ID and timestamp. */
  async syncUpsert(
    scope: MemoryScope,
    input: {
      id: string
      title: string
      description: string
      body: string
      source: MemorySource
      updatedAt: number
    },
  ): Promise<void> {
    if (!isValidBuiltinMemoryId(input.id)) {
      throw new MemoryError('invalid', 'Invalid memory ID.')
    }
    const driverScope = await this.toDriverScope(scope, false)
    const layer = this.builtin.layerFor(driverScope)
    const clean = this.clean({
      title: input.title,
      description: input.description,
      body: input.body,
    })
    await this.exclusive(async () => {
      await inLayerTurn(layer, async () => {
        const entries = await this.builtin.readLayer(layer)
        const existing = await this.builtin.readEntry(layer, input.id)
        if (!existing && entries.length >= MEMORY_ENTRIES_PER_LAYER) {
          throw new MemoryError(
            'full',
            `This memory has reached its limit of ${MEMORY_ENTRIES_PER_LAYER} entries.`,
          )
        }
        const entry: MemoryEntry = {
          id: input.id,
          ...clean,
          createdAt: existing?.createdAt ?? input.updatedAt,
          updatedAt: input.updatedAt,
          source: {
            agentId: input.source?.agentId ?? null,
            sessionId: input.source?.sessionId ?? null,
          },
        }
        const file = path.join(layer.dir, `${entry.id}.md`)
        await this.builtin.prepare(layer)
        if (existing) {
          await writeFileAtomic(file, formatEntry(entry))
        } else {
          await writeFileAtomicExclusive(file, formatEntry(entry))
        }
        await this.builtin.writeIndex(layer, [
          ...entries.filter((other) => other.id !== entry.id),
          entry,
        ])
      })
      this.changed(scope)
    })
  }

  /** Removes a synced memory entry from builtin Markdown storage (idempotent on missing files). */
  async syncDelete(scope: MemoryScope, id: string): Promise<void> {
    if (!isValidBuiltinMemoryId(id)) return
    const driverScope = await this.toDriverScope(scope, false)
    await this.exclusive(async () => {
      const deleted = await this.builtin.delete(driverScope, id)
      if (!deleted) return
      this.changed(scope)
    })
  }

  /**
   * Moves a project's entry to global memory. Works across homogeneous builtin storage and
   * heterogeneous backends (`target create` -> `source delete`) when capabilities allow.
   */
  async moveToGlobal(project: string, id: string): Promise<MemoryEntry> {
    return this.exclusive(async () => {
      const fromRoute = this.requireDriver('project')
      const toRoute = this.requireDriver('global')
      if (!toRoute.driver.capabilities.write) {
        throw new MemoryError(
          'read_only',
          'Global memory is read-only and cannot accept moved entries.',
          'read_only',
        )
      }
      if (!fromRoute.driver.capabilities.delete) {
        throw new MemoryError(
          'read_only',
          'Project memory does not allow deleting entries, so entries cannot be moved out of it.',
          'read_only',
        )
      }
      const fromScope = await this.toDriverScope(
        { layer: 'project', project },
        !fromRoute.driver.isBuiltin,
      )
      const toScope: MemoryDriverScope = { layer: 'global' }

      if (fromRoute.driver.isBuiltin && toRoute.driver.isBuiltin) {
        const from = this.builtin.layerFor(fromScope)
        const to = this.builtin.globalLayer()
        const entry = await this.builtin.readEntry(from, id)
        if (!entry) throw this.missing(id)
        const moved = await this.builtin.createPreservingId(
          to,
          this.clean(entry),
          entry.source,
          id,
          { createdAt: entry.createdAt, updatedAt: entry.updatedAt },
        )
        try {
          const deleted = await this.builtin.delete(fromScope, id)
          if (!deleted) throw this.missing(id)
        } catch (error) {
          await this.builtin.delete(toScope, moved.id).catch((rollbackErr: unknown) => {
            this.deps.log(
              'warn',
              `Failed to roll back moved memory entry ${moved.id}: ${(rollbackErr as Error).message}`,
            )
          })
          throw error
        }
        this.changed()
        return moved
      }

      if (!isMemoryEntryId(id)) throw this.missing(id)
      const entry = await fromRoute.driver.get(fromScope, id)
      if (!entry) throw this.missing(id)
      if (entry.readOnly) {
        throw new MemoryError('read_only', `Memory entry ${id} is read-only.`, 'read_only')
      }
      // Enforce host bounds and secret checks before creating in the target backend.
      const clean = this.clean({
        title: entry.title,
        description: entry.description,
        body: entry.body,
      })

      const moved = toRoute.driver.isBuiltin
        ? await this.builtin.createPreservingId(
            this.builtin.globalLayer(),
            clean,
            entry.source,
            id,
            { createdAt: entry.createdAt, updatedAt: entry.updatedAt },
          )
        : await toRoute.driver.create(toScope, clean, entry.source)

      try {
        const deleted = await fromRoute.driver.delete(fromScope, id)
        if (!deleted) throw this.missing(id)
      } catch (error) {
        // Best-effort rollback of the newly created target entry if deleting the source fails.
        if (toRoute.driver.capabilities.delete) {
          await toRoute.driver
            .delete(toScope, moved.id)
            .then((rolledBack) => {
              if (!rolledBack) {
                this.deps.log(
                  'warn',
                  `Failed to roll back moved memory entry ${moved.id}: entry was not deleted`,
                )
              }
            })
            .catch((rollbackErr: unknown) => {
              this.deps.log(
                'warn',
                `Failed to roll back moved memory entry ${moved.id}: ${(rollbackErr as Error).message}`,
              )
            })
        }
        throw error
      }
      this.changed()
      return moved
    })
  }

  // Undo.

  private get undoDir(): string {
    return path.join(this.deps.root, 'undo')
  }

  private async writeUndoRecord(memoryId: string, record: UndoRecord): Promise<string | null> {
    const now = this.now()
    const id = `${now.toString(36).padStart(9, '0')}-${randomBytes(4).toString('hex')}`
    try {
      await writeFileAtomic(path.join(this.undoDir, `${id}.json`), `${JSON.stringify(record)}\n`)
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not record memory undo for ${memoryId}: ${(error as Error).message}`,
      )
      return null
    }
    await this.pruneUndo(now).catch((error: unknown) => {
      this.deps.log('warn', `Could not prune memory undo records: ${(error as Error).message}`)
    })
    return id
  }

  private recordBuiltinUndo(
    layer: BuiltinLayer,
    memoryId: string,
    before: string | null,
    after: string | null,
  ): Promise<string | null> {
    const record: BuiltinUndoRecord = {
      version: UNDO_BUILTIN_VERSION,
      layer: layer.project ? 'project' : layer.botId ? 'bot' : 'global',
      project: layer.project?.path ?? null,
      ...(layer.botId ? { botId: layer.botId } : {}),
      memoryId,
      before,
      after: after === null ? null : sha256(after),
    }
    return this.writeUndoRecord(memoryId, record)
  }

  private recordPluginUndo(input: {
    backend: MemoryBackendId
    scope: MemoryScope
    memoryId: string
    op: 'create' | 'update' | 'delete'
    beforeEntry: PluginUndoRecord['beforeEntry']
    afterHash: string | null
  }): Promise<string | null> {
    const record: PluginUndoRecord = {
      version: UNDO_PLUGIN_VERSION,
      backend: input.backend,
      layer: input.scope.layer,
      project: input.scope.layer === 'project' ? input.scope.project : null,
      ...(input.scope.layer === 'bot' ? { botId: input.scope.botId } : {}),
      memoryId: input.memoryId,
      op: input.op,
      beforeEntry: input.beforeEntry,
      afterHash: input.afterHash,
    }
    return this.writeUndoRecord(input.memoryId, record)
  }

  /** Drops records older than 30 days and all but the newest 500. */
  private async pruneUndo(now: number): Promise<void> {
    const names = (await readdir(this.undoDir).catch(() => [] as string[]))
      .filter((name) => name.endsWith('.json') && UNDO_ID.test(name.slice(0, -5)))
      .sort()
      .reverse()
    const oldest = now - UNDO_DAYS * DAY_MS
    const stale = names.filter(
      (name, index) => index >= UNDO_KEPT || parseInt(name.slice(0, 9), 36) < oldest,
    )
    await Promise.all(stale.map((name) => rm(path.join(this.undoDir, name), { force: true })))
  }

  private async readUndo(undoId: string): Promise<UndoRecord | null> {
    const text = await readText(path.join(this.undoDir, `${undoId}.json`))
    if (text === null) return null
    try {
      const raw = JSON.parse(text) as Record<string, unknown>
      if (!isRecord(raw)) return null
      const layer = raw.layer
      if (layer !== 'global' && layer !== 'project' && layer !== 'bot') return null
      if (
        layer === 'project' &&
        (typeof raw.project !== 'string' || raw.project.trim().length === 0)
      ) {
        return null
      }
      if (
        layer === 'bot' &&
        (typeof raw.botId !== 'string' ||
          raw.botId.trim().length === 0 ||
          !isValidBotMemoryId(raw.botId))
      ) {
        return null
      }
      if (layer === 'global' && raw.project !== null && raw.project !== undefined) {
        return null
      }

      if (raw.version === UNDO_PLUGIN_VERSION) {
        if (!isValidMemoryBackendId(raw.backend) || raw.backend === BUILTIN_MEMORY_BACKEND_ID) {
          return null
        }
        if (!isMemoryEntryId(raw.memoryId)) return null
        if (raw.op !== 'create' && raw.op !== 'update' && raw.op !== 'delete') return null
        if (raw.afterHash !== null && typeof raw.afterHash !== 'string') return null
        if (raw.beforeEntry !== null) {
          if (
            !isRecord(raw.beforeEntry) ||
            typeof raw.beforeEntry.title !== 'string' ||
            typeof raw.beforeEntry.description !== 'string' ||
            typeof raw.beforeEntry.body !== 'string' ||
            !isRecord(raw.beforeEntry.source)
          ) {
            return null
          }
        }
        return raw as unknown as PluginUndoRecord
      }

      if (raw.version !== UNDO_BUILTIN_VERSION && raw.version !== undefined) return null
      const validV1 =
        typeof raw.memoryId === 'string' &&
        isValidBuiltinMemoryId(raw.memoryId) &&
        (raw.before === null || typeof raw.before === 'string') &&
        (raw.after === null || typeof raw.after === 'string')
      return validV1 ? (raw as unknown as BuiltinUndoRecord) : null
    } catch {
      return null
    }
  }

  /** Restores what the write with this undo record replaced, while the entry is as it left it. */
  undo(undoId: string | null): Promise<'undone' | 'changed' | 'gone'> {
    return this.exclusive(async () => {
      if (undoId === null || !UNDO_ID.test(undoId)) return 'gone'
      const record = await this.readUndo(undoId)
      if (!record) return 'gone'
      let scope: MemoryScope
      let known: { path: string; name: string } | null = null
      if (record.layer === 'bot') {
        if (!record.botId || !isValidBotMemoryId(record.botId)) return 'gone'
        scope = { layer: 'bot', botId: record.botId }
      } else if (record.layer === 'project') {
        if (!record.project || record.project.trim().length === 0) return 'gone'
        known = this.knownProject(record.project)
        if (!known) return 'gone'
        scope = { layer: 'project', project: known.path }
      } else {
        scope = { layer: 'global' }
      }

      if (record.version === UNDO_PLUGIN_VERSION) {
        return this.undoPluginRecord(undoId, record, scope)
      }

      if (!this.isBuiltinLayer(record.layer)) return 'gone'

      const layer =
        record.layer === 'bot'
          ? this.builtin.botLayer(record.botId!)
          : known
            ? this.builtin.projectLayer(known)
            : this.builtin.globalLayer()
      const undone = await inLayerTurn(layer, () => this.undoInLayer(layer, record))
      if (!undone) return 'changed'
      await rm(path.join(this.undoDir, `${undoId}.json`), { force: true }).catch(
        (error: unknown) => {
          this.deps.log(
            'warn',
            `Could not remove memory undo record ${undoId}: ${(error as Error).message}`,
          )
        },
      )
      this.deps.log('info', `Memory undid a write to entry ${record.memoryId}`)
      this.changed(scope)
      return 'undone'
    })
  }

  /** False, with nothing written, when the entry is no longer as the write left it. */
  private async undoInLayer(layer: BuiltinLayer, record: BuiltinUndoRecord): Promise<boolean> {
    const file = path.join(layer.dir, `${record.memoryId}.md`)
    const current = await readText(file)
    const asLeft =
      record.after === null
        ? current === null
        : current !== null && sha256(current) === record.after
    if (!asLeft) return false
    if (record.before === null) {
      if (current !== null) {
        await this.builtin.removeEntry(layer, record.memoryId)
      } else {
        await this.builtin.writeIndex(layer, await this.builtin.readLayer(layer))
      }
    } else {
      const entries = await this.builtin.readLayer(layer)
      if (current === null && entries.length >= MEMORY_ENTRIES_PER_LAYER) {
        throw new MemoryError(
          'full',
          `This memory holds ${MEMORY_ENTRIES_PER_LAYER} entries, its limit. Update or forget an entry instead.`,
        )
      }
      // Parsing omits frontmatter comments and extra fields, so scan the raw file too.
      const restoredTitle = this.clean(
        parseEntry(record.memoryId, record.before).entry,
        record.before,
      ).title
      const currentTitle =
        current === null ? null : parseEntry(record.memoryId, current).entry.title
      const twin = findTitleConflict(entries, record.memoryId, currentTitle, restoredTitle)
      if (twin) {
        throw new MemoryError('conflict', {
          key: 'memory.sameTitle',
          params: { id: twin.id },
        })
      }
      await this.builtin.prepare(layer)
      if (current === null) {
        try {
          await writeFileAtomicExclusive(file, record.before)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
          throw error
        }
      } else {
        await writeFileAtomic(file, record.before)
      }
      await this.builtin.writeIndex(layer, await this.builtin.readLayer(layer))
    }
    return true
  }

  private async undoPluginRecord(
    undoId: string,
    record: PluginUndoRecord,
    scope: MemoryScope,
  ): Promise<'undone' | 'changed' | 'gone'> {
    const route = this.resolveLayerRoute(record.layer)
    if (route.backendId !== record.backend || !route.driver || route.driver.isBuiltin) {
      return 'gone'
    }
    const driver = route.driver
    const driverScope = await this.toDriverScope(scope, true)
    const current = await driver.get(driverScope, record.memoryId)

    if (record.op === 'create') {
      if (!driver.capabilities.delete) return 'gone'
      if (!current || entryFingerprint(current) !== record.afterHash) return 'changed'
      const deleted = await driver.delete(driverScope, record.memoryId)
      if (!deleted) return 'changed'
    } else if (record.op === 'update') {
      if (!driver.capabilities.update || !record.beforeEntry) return 'gone'
      if (!current || entryFingerprint(current) !== record.afterHash) return 'changed'
      const clean = this.clean({
        title: record.beforeEntry.title,
        description: record.beforeEntry.description,
        body: record.beforeEntry.body,
      })
      await driver.update(driverScope, record.memoryId, clean, record.beforeEntry.source)
    } else {
      if (!driver.capabilities.write || !record.beforeEntry) return 'gone'
      if (current !== null) return 'changed'
      const clean = this.clean({
        title: record.beforeEntry.title,
        description: record.beforeEntry.description,
        body: record.beforeEntry.body,
      })
      await driver.create(driverScope, clean, record.beforeEntry.source)
    }

    await rm(path.join(this.undoDir, `${undoId}.json`), { force: true }).catch((error: unknown) => {
      this.deps.log(
        'warn',
        `Could not remove memory undo record ${undoId}: ${(error as Error).message}`,
      )
    })
    this.deps.log('info', `Memory undid ${record.op} on ${record.memoryId} via ${record.backend}`)
    this.changed(scope)
    return 'undone'
  }

  // Session-start context (fail-open on external timeout/errors).

  private async fetchLayerContext(
    scope: MemoryScope,
    maxBytes: number,
  ): Promise<LayerContextInput> {
    const route = this.resolveLayerRoute(scope.layer)
    const capabilities = route.capabilities ?? BUILTIN_MEMORY_CAPABILITIES
    if (!route.driver) {
      const target =
        scope.layer === 'bot'
          ? `bot memory for ${scope.botId}`
          : `${scope.layer} memory for session start`
      this.deps.log(
        'warn',
        `Skipping ${target} (${route.backendId}): ${route.error ?? route.state}`,
      )
      return { unavailable: true, capabilities }
    }
    try {
      const driverScope = await this.toDriverScope(scope, !route.driver.isBuiltin)
      const ctx = await route.driver.getSessionContext(driverScope, maxBytes)
      if (ctx.kind === 'text') {
        return {
          text: ctx.text,
          ...(ctx.total !== undefined ? { total: ctx.total } : {}),
          capabilities,
        }
      }
      return {
        entries: ctx.entries,
        ...(ctx.total !== undefined ? { total: ctx.total } : {}),
        capabilities,
      }
    } catch (error) {
      const target =
        scope.layer === 'bot'
          ? `bot memory context for ${scope.botId}`
          : `${scope.layer} memory context`
      this.deps.log(
        'warn',
        `Failed to fetch ${target} (${route.backendId}); failing open: ${(error as Error).message}`,
      )
      return { unavailable: true, capabilities }
    }
  }

  /**
   * The text a session starts with; `project` is null for a session without one.
   * Never throws on external backend timeout or error (fails open per layer so session startup is
   * never blocked).
   *
   * @param botSession Selects owner-scoped guidance even when the Bot memory layer is off.
   * Defaults to `botMemory` for callers that only pass the layer flag.
   */
  async index(
    project: string | null,
    tools: boolean | MemoryToolAccess,
    botMemory = false,
    botSession = botMemory,
  ): Promise<string> {
    const globalPromise = this.fetchLayerContext({ layer: 'global' }, INDEX_BYTES)
    if (project === null) {
      const global = await globalPromise
      return indexText({ project: null, global, tools, botMemory, botSession })
    }
    const known = this.knownProject(project)
    if (!known) {
      this.deps.log('warn', `Memory has no project at ${project}; the session gets global memory`)
      const global = await globalPromise
      return indexText({ project: null, global, tools, botMemory, botSession })
    }
    const [global, projectCtx] = await Promise.all([
      globalPromise,
      this.fetchLayerContext({ layer: 'project', project: known.path }, INDEX_BYTES),
    ])
    return indexText({
      project: { name: known.name, ...projectCtx },
      global,
      tools,
      botMemory,
      botSession,
    })
  }

  /**
   * Whether both the project layer (when known) and global layer hold zero entries.
   * Returns `false` whenever an active layer is routed to an external backend so memory tools stay
   * eagerly available without blocking on network checks.
   */
  async listsNothing(project: string | null): Promise<boolean> {
    if (!this.isBuiltinLayer('global')) return false
    if ((await this.builtin.readLayer(this.builtin.globalLayer())).length > 0) return false
    const known = project === null ? null : this.knownProject(project)
    if (!known) return true
    if (!this.isBuiltinLayer('project')) return false
    return (await this.builtin.readLayer(this.builtin.projectLayer(known))).length === 0
  }

  /** Tool guidance block for Bot sessions when global/project memory is off and Bot memory is on. */
  botOnlyIndex(tools: boolean | MemoryToolAccess): string {
    const route = this.resolveLayerRoute('bot')
    const capabilities = route.capabilities ?? BUILTIN_MEMORY_CAPABILITIES
    return botOnlyIndexText({ tools, capabilities })
  }

  /** Builds the Layer 3 Bot memory index injected into the Bot's conversation; fails open on error. */
  async botIndex(botId: string, tools: boolean | MemoryToolAccess = true): Promise<string> {
    const layer = await this.fetchLayerContext({ layer: 'bot', botId }, INDEX_BYTES)
    return botIndexText({ bot: layer, tools })
  }

  // Import from Claude Code's own memory.

  /** Names an entry of a source for `import`, which finds it again by reading the source anew. */
  private importKey(agentId: AgentId, project: string, file: string): string {
    return sha256(`${agentId}\u0000${pathKey(project, PLATFORM)}\u0000${file}`).slice(0, 32)
  }

  /** The entry as an import writes it, or null with a deduplicated warning when it would be refused. */
  private importable(folder: string, memory: ClaudeMemory): MemoryDraft | null {
    const warningKey = `${folder}\u0000${memory.file}`
    try {
      const cleaned = this.clean(memory.draft)
      this.refusedImportWarnings.delete(warningKey)
      return cleaned
    } catch (error) {
      const message = (error as Error).message
      const signature = `${memory.modifiedAt}:${message}`
      if (this.refusedImportWarnings.get(warningKey) !== signature) {
        this.refusedImportWarnings.set(warningKey, signature)
        this.deps.log('warn', `Memory import passes over ${memory.file}: ${message}`)
      }
      return null
    }
  }

  private async listAllEntries(
    driver: MemoryBackendDriver,
    scope: MemoryDriverScope,
  ): Promise<MemoryEntry[]> {
    if (driver.isBuiltin) {
      return this.builtin.readLayer(this.builtin.layerFor(scope))
    }
    const items: MemoryEntry[] = []
    const seenIds = new Set<string>()
    const limit = PLUGIN_MEMORY_LIMITS.maxListLimit
    let offset = 0
    for (let page = 0; page < IMPORT_LIST_MAX_PAGES; page++) {
      const res = await driver.list(scope, { offset, limit })
      let added = 0
      for (const entry of res.items) {
        if (seenIds.has(entry.id)) continue
        seenIds.add(entry.id)
        items.push(entry)
        added++
      }
      if (!res.hasMore || res.items.length === 0 || added === 0) break
      offset += res.items.length
    }
    return items
  }

  private async resolveProjectKeys(
    targets: readonly { path: string; name: string }[],
    allProjects: readonly { path: string; name: string }[],
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>()
    if (targets.length === 0) return result
    const knownKeys = new Set(allProjects.map((project) => pathKey(project.path, PLATFORM)))
    const combined = [...allProjects]
    for (const target of targets) {
      const canonical = pathKey(target.path, PLATFORM)
      if (!knownKeys.has(canonical)) {
        knownKeys.add(canonical)
        combined.push(target)
      }
    }
    const identities = await buildPortableProjectIdentities(
      combined,
      this.deps.resolveProjectRepoId,
      PLATFORM,
    )
    const byPath = new Map(
      identities.map((identity) => [pathKey(identity.project.path, PLATFORM), identity.activeKey]),
    )
    for (const target of targets) {
      const canonical = pathKey(target.path, PLATFORM)
      const activeKey = byPath.get(canonical)
      result.set(
        canonical,
        activeKey ||
          (await resolvePortableProjectKey(
            target,
            combined,
            this.deps.resolveProjectRepoId,
            PLATFORM,
          )),
      )
    }
    return result
  }

  private async readLayerEntriesForScan(
    route: ResolvedRoute,
    scope: MemoryDriverScope,
  ): Promise<MemoryEntry[]> {
    if (!route.driver) return []
    if (route.driver.isBuiltin) {
      return this.builtin.readLayer(this.builtin.layerFor(scope))
    }
    try {
      return await this.listAllEntries(route.driver, scope)
    } catch (error) {
      const target = scope.project ? `${scope.layer} (${scope.project.name})` : scope.layer
      this.deps.log(
        'warn',
        `Failed to read ${target} memory from ${route.backendId} during import scan: ${(error as Error).message}`,
      )
      return []
    }
  }

  async importScan(): Promise<MemoryImportScan> {
    const projects = this.deps.projects()
    const agents = this.deps.claudeAgents()
    const globalRoute = this.resolveLayerRoute('global')
    const projectRoute = this.resolveLayerRoute('project')
    const routeKey = [
      `${globalRoute.backendId}:${globalRoute.state}:${globalRoute.capabilities?.write ?? ''}`,
      `${projectRoute.backendId}:${projectRoute.state}:${projectRoute.capabilities?.write ?? ''}`,
    ].join('\0')
    const key = [
      String(this.overviewVersion),
      routeKey,
      projects.map((project) => `${project.path}\0${project.name}`).join('\n'),
      agents.map((agent) => `${agent.agentId}\0${agent.configDir}`).join('\n'),
    ].join('\u0001')
    if (this.importScanInFlight && this.importScanInFlight.key === key) {
      return this.importScanInFlight.promise
    }
    const promise = this.runImportScan(agents, projects).finally(() => {
      if (this.importScanInFlight?.promise === promise) this.importScanInFlight = null
    })
    this.importScanInFlight = { key, promise }
    return promise
  }

  private async runImportScan(
    agents: { agentId: AgentId; name: string; configDir: string }[],
    projects: { path: string; name: string }[],
  ): Promise<MemoryImportScan> {
    const pairs = agents.flatMap((agent) =>
      projects.map((project) => ({
        agent,
        project,
        folder: claudeMemoryDir(agent.configDir, project.path),
      })),
    )
    if (pairs.length === 0) return { sources: [] }

    // Probe candidate memory folders with bounded concurrency and drop missing folders early.
    const probed = await mapBounded(pairs, IMPORT_SCAN_CONCURRENCY, async (pair) => {
      try {
        const real = await realpath(pair.folder)
        return { ...pair, real }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          this.claudeCache.delete(pair.folder)
          return null
        }
        return { ...pair, real: pair.folder }
      }
    })

    // Deduplicate symlinked/shared folders in deterministic (agent, project) order.
    const seenReal = new Set<string>()
    const targets: NonNullable<(typeof probed)[number]>[] = []
    for (const entry of probed) {
      if (!entry || seenReal.has(entry.real)) continue
      seenReal.add(entry.real)
      targets.push(entry)
    }
    if (targets.length === 0) return { sources: [] }

    const scanned = await mapBounded(targets, IMPORT_SCAN_CONCURRENCY, async (target) => ({
      target,
      memories: await readClaudeMemory(target.folder, this.deps.log, this.claudeCache),
    }))
    const nonEmpty = scanned.filter((item) => item.memories.length > 0)
    if (nonEmpty.length === 0) return { sources: [] }

    // Deduplicate against each layer's active backend driver (never falling back to inactive builtin).
    const globalRoute = this.resolveLayerRoute('global')
    const projectRoute = this.resolveLayerRoute('project')
    const uniqueProjects = new Map<string, { path: string; name: string }>()
    for (const item of nonEmpty) {
      uniqueProjects.set(pathKey(item.target.project.path, PLATFORM), item.target.project)
    }
    const projectKeys =
      projectRoute.driver && !projectRoute.driver.isBuiltin
        ? await this.resolveProjectKeys([...uniqueProjects.values()], projects)
        : null
    const [globalEntries, projectHeldEntries] = await Promise.all([
      this.readLayerEntriesForScan(globalRoute, { layer: 'global' }),
      mapBounded(
        [...uniqueProjects.entries()],
        IMPORT_SCAN_CONCURRENCY,
        async ([canonical, project]) => {
          const driverScope: MemoryDriverScope = {
            layer: 'project',
            project: {
              path: project.path,
              name: project.name,
              key: projectKeys?.get(canonical) ?? '',
            },
          }
          const own = await this.readLayerEntriesForScan(projectRoute, driverScope)
          return [canonical, new Set(own.map(importContentKey))] as const
        },
      ),
    ])
    const globalHeld = new Set(globalEntries.map(importContentKey))
    const projectHeld = new Map<string, Set<string>>(projectHeldEntries)

    const sources: MemoryImportSource[] = []
    for (const { target, memories } of nonEmpty) {
      const ownHeld = projectHeld.get(pathKey(target.project.path, PLATFORM))
      const entries = memories.flatMap((memory) => {
        const draft = this.importable(target.folder, memory)
        if (!draft) return []
        const content = importContentKey(draft)
        if (globalHeld.has(content) || ownHeld?.has(content)) return []
        return [
          {
            key: this.importKey(target.agent.agentId, target.project.path, memory.file),
            title: draft.title,
            description: draft.description,
            aboutUser: memory.aboutUser,
          },
        ]
      })
      if (entries.length === 0) continue
      sources.push({
        agentId: target.agent.agentId,
        agentName: target.agent.name,
        project: target.project.path,
        projectName: target.project.name,
        entries,
      })
    }
    return { sources }
  }

  /**
   * Copies the sources' entries into their projects' active memory backend, or global memory for
   * the keys in `global`, skipping what is already there. Refuses the whole import before writing
   * when a targeted backend is unavailable, read-only, or (for builtin storage) would overflow.
   */
  import(
    sources: { agentId: AgentId; project: string }[],
    global: string[],
  ): Promise<MemoryImportResult> {
    return this.exclusive(async () => {
      const toGlobal = new Set(global)
      const agents = this.deps.claudeAgents()
      const allProjects = this.deps.projects()
      const seenSources = new Set<string>()
      const uniqueProjects = new Map<string, { path: string; name: string }>()
      const candidates: Array<{
        agentId: AgentId
        projectKey: string
        draft: MemoryDraft
        modifiedAt: number
        targetGlobal: boolean
      }> = []

      for (const source of sources) {
        const agent = agents.find((candidate) => candidate.agentId === source.agentId)
        const known = this.knownProject(source.project)
        if (!agent || !known) {
          throw new MemoryError('not_found', 'An import source names an unknown agent or project.')
        }
        const canonicalProject = pathKey(known.path, PLATFORM)
        const sourceKey = `${agent.agentId}\u0000${canonicalProject}`
        if (seenSources.has(sourceKey)) continue
        seenSources.add(sourceKey)
        uniqueProjects.set(canonicalProject, known)

        const folder = claudeMemoryDir(agent.configDir, known.path)
        const memories = await readClaudeMemory(folder, this.deps.log, this.claudeCache)
        for (const memory of memories) {
          const draft = this.importable(folder, memory)
          if (!draft) continue
          candidates.push({
            agentId: agent.agentId,
            projectKey: canonicalProject,
            draft,
            modifiedAt: memory.modifiedAt,
            targetGlobal: toGlobal.has(this.importKey(agent.agentId, known.path, memory.file)),
          })
        }
      }

      const result: MemoryImportResult = { imported: 0, skipped: 0, global: 0 }
      if (candidates.length === 0) {
        this.deps.log('info', 'Memory imported 0 entries, skipped 0')
        return result
      }

      const needsGlobalWrite = candidates.some((candidate) => candidate.targetGlobal)
      const globalRoute = this.resolveLayerRoute('global')
      const projectRoute = this.resolveLayerRoute('project')

      const readImportEntries = async (
        route: ResolvedRoute,
        scope: MemoryDriverScope,
        strict: boolean,
      ): Promise<MemoryEntry[]> => {
        if (!route.driver) return []
        if (strict || route.driver.isBuiltin) {
          return this.listAllEntries(route.driver, scope)
        }
        return this.readLayerEntriesForScan(route, scope)
      }

      const globalScope: MemoryDriverScope = { layer: 'global' }
      const globalEntries = await readImportEntries(globalRoute, globalScope, needsGlobalWrite)
      const globalPlan: ImportPlan = {
        layer: 'global',
        driver: globalRoute.driver,
        driverScope: globalScope,
        entries: globalEntries,
        held: new Set(globalEntries.map(importContentKey)),
        adds: [],
      }

      const projectsNeedingWrite = new Set(
        candidates
          .filter(
            (candidate) =>
              !candidate.targetGlobal && !globalPlan.held.has(importContentKey(candidate.draft)),
          )
          .map((candidate) => candidate.projectKey),
      )

      const referencedProjects = [...uniqueProjects.entries()].filter(([canonical]) =>
        candidates.some((candidate) => candidate.projectKey === canonical),
      )
      const portableProjectKeys =
        projectRoute.driver && !projectRoute.driver.isBuiltin
          ? await this.resolveProjectKeys(
              referencedProjects.map(([, known]) => known),
              allProjects,
            )
          : null

      const projectPlans = new Map<string, ImportPlan>()
      for (const [canonical, known] of referencedProjects) {
        const driverScope: MemoryDriverScope = {
          layer: 'project',
          project: {
            path: known.path,
            name: known.name,
            key: portableProjectKeys?.get(canonical) ?? '',
          },
        }
        const entries = await readImportEntries(
          projectRoute,
          driverScope,
          projectsNeedingWrite.has(canonical),
        )
        projectPlans.set(canonical, {
          layer: 'project',
          driver: projectRoute.driver,
          driverScope,
          entries,
          held: new Set(entries.map(importContentKey)),
          adds: [],
        })
      }

      for (const candidate of candidates) {
        const own = projectPlans.get(candidate.projectKey)!
        const content = importContentKey(candidate.draft)
        if (own.held.has(content) || globalPlan.held.has(content)) {
          result.skipped++
          continue
        }
        const into = candidate.targetGlobal ? globalPlan : own
        const at = Math.min(candidate.modifiedAt, this.now())
        into.held.add(content)
        into.adds.push({
          ...candidate.draft,
          createdAt: at,
          updatedAt: at,
          source: { agentId: candidate.agentId, sessionId: null },
        })
      }

      const plans: ImportPlan[] = [globalPlan, ...projectPlans.values()]
      for (const plan of plans) {
        if (plan.adds.length === 0) continue
        const { driver } = this.requireDriver(plan.layer)
        plan.driver = driver
        if (!driver.capabilities.write) {
          throw new MemoryError(
            'read_only',
            `${plan.layer} memory is read-only and does not allow creating entries.`,
            'read_only',
          )
        }
        if (driver.isBuiltin) {
          const builtinLayer = this.builtin.layerFor(plan.driverScope)
          if (plan.entries.length + plan.adds.length > MEMORY_ENTRIES_PER_LAYER) {
            throw new MemoryError(
              'full',
              `${builtinLayer.heading} would go past its limit of ${MEMORY_ENTRIES_PER_LAYER} entries. Remove some first.`,
            )
          }
        } else if (
          plan.layer === 'project' &&
          plan.driverScope.project &&
          !plan.driverScope.project.key
        ) {
          plan.driverScope = await this.toDriverScope(
            { layer: 'project', project: plan.driverScope.project.path },
            true,
          )
        }
      }

      // Write external plugin targets before builtin layers so an immediate external failure
      // leaves local Markdown files untouched.
      const orderedPlans = [
        ...plans.filter((plan) => plan.adds.length > 0 && !plan.driver!.isBuiltin),
        ...plans.filter((plan) => plan.adds.length > 0 && plan.driver!.isBuiltin),
      ]

      try {
        for (const plan of orderedPlans) {
          const driver = plan.driver!
          if (driver.isBuiltin) {
            const builtinLayer = this.builtin.layerFor(plan.driverScope)
            await inLayerTurn(builtinLayer, async () => {
              const taken = await this.builtin.occupiedIds(builtinLayer)
              for (const entry of plan.entries) taken.add(entry.id)
              await this.builtin.prepare(builtinLayer)
              for (const add of plan.adds) {
                await this.builtin.createEntryFile(
                  builtinLayer,
                  { title: add.title, description: add.description, body: add.body },
                  add.source,
                  taken,
                  { createdAt: add.createdAt, updatedAt: add.updatedAt, prepared: true },
                )
                result.imported++
                if (plan.layer === 'global') result.global++
              }
              await this.builtin.writeIndex(
                builtinLayer,
                await this.builtin.readLayer(builtinLayer),
              )
            })
            continue
          }

          for (const add of plan.adds) {
            try {
              await driver.create(
                plan.driverScope,
                { title: add.title, description: add.description, body: add.body },
                add.source,
              )
              result.imported++
              if (plan.layer === 'global') result.global++
            } catch (error) {
              if (error instanceof MemoryError && error.pluginCode === 'duplicate') {
                result.skipped++
                continue
              }
              throw error
            }
          }
        }
      } finally {
        if (result.imported > 0) this.changed()
      }

      this.deps.log('info', `Memory imported ${result.imported} entries, skipped ${result.skipped}`)
      return result
    })
  }
}
