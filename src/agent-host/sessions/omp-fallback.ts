// What Oh My Pi falls back to when its model is gone.

import type { Patch, ConfigOption, SessionView, ThreadEntry } from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import { isValueOf } from '../agent-options'
import type { AgentRuntime } from '../agent-manager/deps'
import { lostValuesNotice } from '../config-notice'
import type { AgentConnection, SessionOptions, SessionSetup } from '../connection'
import { withHiddenSession } from '../agent-manager/hidden-activity'
import type { SessionRecord } from '../storage'
import { type StoredThread, settled } from '../threads/model'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { idNumber } from './fork'
import { modelOf } from './usage-values'
import type { FolderQuestions } from './folder-questions'

/** What it needs of the session manager. */
export interface OmpFallbackHost {
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly now: () => number
  readonly folderQuestions: FolderQuestions
  syncIdleRelease(): void
  readThread(record: SessionRecord, window?: boolean): Promise<StoredThread | null>
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  opened(
    live: Live,
    config: ConfigOption[],
    modelLevels?: Record<string, ConfigOption | null>,
    modelSpeeds?: Record<string, ConfigOption | null>,
  ): void
  update(live: Live, changes: Partial<SessionView>): void
  persist(live: Live): void
  touch(sessionId: string): void
  checkpoint(live: Live, options?: { afterShutdown?: boolean; final?: boolean }): void
  nextId(live: Live, prefix?: string): string
}

/** Finds another model when the saved one is missing. */
export class OmpFallback {
  constructor(private readonly host: OmpFallbackHost) {}

  preferredOmpFallbackModel(
    live: Live,
    own: readonly ConfigOption[],
    exclude?: string | null,
  ): string | undefined {
    const usable = (value: unknown): string | undefined => {
      if (typeof value !== 'string') return undefined
      const trimmed = value.trim()
      if (trimmed === '' || (exclude && trimmed === exclude)) return undefined
      return trimmed
    }
    const ownModel = usable(modelOf(own))
    if (ownModel) return ownModel
    const saved = usable(live.record.config?.model)
    if (saved) return saved
    const remembered = usable(this.host.deps.options?.rememberedOf(live.record.agentId)?.model)
    if (remembered) return remembered
    return undefined
  }

  async probeDetachedOmpFallbackConfig(
    live: Live,
    connection: AgentConnection,
    projectPath: string,
    runtime: AgentRuntime,
    missingModel: string,
  ): Promise<{ config: ConfigOption[]; fallbackModel: string | null }> {
    const pickModel = (options: readonly ConfigOption[]): string | null => {
      const opt = options.find((item) => item.category === 'model')
      if (opt?.type !== 'select') return null
      if (typeof opt.value === 'string' && opt.value.trim() !== '' && opt.value !== missingModel) {
        return opt.value.trim()
      }
      return (
        (opt.choices ?? []).find(
          (choice) => choice.value.trim() !== '' && choice.value !== missingModel,
        )?.value ?? null
      )
    }

    const cachedRaw = this.host.deps.options?.get(live.record.agentId)?.config ?? []
    const cached =
      cachedRaw.length > 0
        ? this.host.deps.agents.restoreConfig(live.record.agentId, cachedRaw, live.record)
        : []
    const cachedModel = pickModel(cached)
    if (cachedModel) return { config: cached, fallbackModel: cachedModel }

    if (typeof connection.newSession === 'function' && !connection.isClosed) {
      try {
        return await withHiddenSession(runtime, async () => {
          const opened = await connection.newSession(projectPath, { hidden: 'options' })
          try {
            const restored = this.host.deps.agents.restoreConfig(
              live.record.agentId,
              opened.config,
              live.record,
            )
            return { config: restored, fallbackModel: pickModel(restored) }
          } finally {
            if (runtime.init.capabilities.closeSession && !connection.isClosed) {
              await connection.closeSession(opened.sessionId).catch(() => {})
            }
          }
        })
      } catch {
        // Fall through to cached config if probing fails.
      }
    }
    return { config: cached, fallbackModel: cachedModel }
  }

  async finishDetachedOmpModelFallback(
    live: Live,
    connection: AgentConnection,
    attach: SessionOptions,
    config: ConfigOption[],
    modelFallback: NonNullable<SessionSetup['modelFallback']>,
    modelLevels?: Record<string, ConfigOption | null>,
    modelSpeeds?: Record<string, ConfigOption | null>,
    priorEntries: readonly ThreadEntry[] = [],
  ): Promise<void> {
    attach.providerLaunch?.bridgeLease?.release()
    connection.unregister(live.record.acpSessionId, live.target)
    if (live.connection === connection) {
      live.connection = null
      live.connectionAgentId = null
      this.host.syncIdleRelease()
    }
    if (live.closing || this.host.live.get(live.id) !== live) return
    // If local OMP replay emitted nothing, preserve any cached entries from memory or SQLite so
    // the detached session still renders its history instead of looking empty.
    if (live.thread.order.length === 0) {
      let restored: readonly ThreadEntry[] = priorEntries
      if (restored.length === 0 && this.host.deps.threads && live.record.acpSessionId !== '') {
        const stored = await this.host.readThread(live.record, true).catch(() => null)
        if (stored && stored.entries.length > 0) {
          const now = this.host.now()
          const asks = this.host.folderQuestions.entryOf(live.id)
          restored = stored.entries.map(({ entry }) => settled(entry, now, asks))
        }
      }
      if (live.closing || this.host.live.get(live.id) !== live) return
      if (restored.length > 0) {
        for (const entry of restored) {
          live.counter = Math.max(live.counter, idNumber(entry.id))
        }
        this.host.emit(
          live,
          restored.map((entry) => ({ op: 'entry.add' as const, entry })),
        )
      }
    }
    const hadHistory = live.thread.order.length > 0
    live.partial = false
    live.emptyReplay = !hadHistory
    const cachedRaw =
      config.length === 0 ? (this.host.deps.options?.get(live.record.agentId)?.config ?? []) : []
    const effectiveConfig =
      config.length > 0
        ? config
        : cachedRaw.length > 0
          ? this.host.deps.agents.restoreConfig(live.record.agentId, cachedRaw, live.record)
          : []
    const fallbackModel =
      modelFallback.fallbackModel ??
      (() => {
        const opt = effectiveConfig.find((item) => item.category === 'model')
        if (opt?.type !== 'select') return null
        if (
          typeof opt.value === 'string' &&
          opt.value.trim() !== '' &&
          opt.value !== modelFallback.missingModel
        ) {
          return opt.value.trim()
        }
        return (
          (opt.choices ?? []).find(
            (choice) => choice.value.trim() !== '' && choice.value !== modelFallback.missingModel,
          )?.value ?? null
        )
      })()
    const normalizedConfig =
      fallbackModel !== null
        ? effectiveConfig.map((option) =>
            option.category === 'model' &&
            option.type === 'select' &&
            option.value === modelFallback.missingModel &&
            isValueOf(option, fallbackModel)
              ? { ...option, value: fallbackModel }
              : option,
          )
        : effectiveConfig
    const recordChanged = this.replaceMissingOmpModelInRecord(
      live.record,
      modelFallback.missingModel,
      fallbackModel,
    )
    this.host.opened(live, normalizedConfig, modelLevels, modelSpeeds)
    this.emitModelFallbackNotice(live, { ...modelFallback, fallbackModel }, normalizedConfig)
    live.failure = null
    this.host.update(live, { status: 'closed', error: null })
    if (recordChanged && live.saved) this.host.persist(live)
    this.host.touch(live.id)
    if (hadHistory) {
      this.host.checkpoint(live)
    }
  }

  /** Replaces or clears a deleted OMP model reference persisted on `record`. */
  replaceMissingOmpModelInRecord(
    record: SessionRecord,
    missingModel: string,
    fallbackModel: string | null,
  ): boolean {
    let changed = false
    if (record.model === missingModel) {
      if (fallbackModel !== null) record.model = fallbackModel
      else delete record.model
      changed = true
    }
    if (record.config) {
      for (const [key, value] of Object.entries(record.config)) {
        if (value !== missingModel) continue
        if (fallbackModel !== null) record.config[key] = fallbackModel
        else delete record.config[key]
        changed = true
      }
    }
    return changed
  }

  emitModelFallbackNotice(
    live: Live,
    modelFallback: NonNullable<SessionSetup['modelFallback']>,
    config: readonly ConfigOption[],
  ): void {
    const modelOption = config.find((option) => option.category === 'model')
    const optionName = modelOption?.name ?? 'Model'
    const actual =
      modelFallback.fallbackModel && modelOption?.type === 'select'
        ? ((modelOption.choices ?? []).find(
            (choice) => choice.value === modelFallback.fallbackModel,
          )?.name ?? modelFallback.fallbackModel)
        : modelFallback.fallbackModel
    const notice = lostValuesNotice(
      [
        {
          option: optionName,
          type: 'select',
          wanted: modelFallback.missingModel,
          actual: actual ?? null,
        },
      ],
      { subject: 'session' },
    )
    if (!notice) return
    if (
      live.thread.order.some((id) => {
        const entry = live.thread.byId[id]
        return (
          entry?.kind === 'notice' &&
          entry.title === notice.title &&
          entry.description === notice.description
        )
      })
    ) {
      return
    }
    this.host.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.host.nextId(live),
          severity: notice.severity,
          title: notice.title,
          description: notice.description,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }
}
