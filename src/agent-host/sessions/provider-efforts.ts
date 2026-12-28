// The effort levels of sessions on a model provider. An agent takes them as its session starts, from
// what the provider lists for the model, so a change in Settings reaches a session that already runs
// only once its agent starts again, and one without its agent through the options kept for it.

import {
  buildProviderEffortOption,
  encodeProviderModelChoice,
  providerModelEffortLevels,
  resolveProviderEffortOption,
  stripHermesKettuPrefix,
  type SelectConfigOption,
} from '@shared/agent-providers'
import { codexProviderLevels, hasListedLevels } from '@shared/codex-modes'
import { hasOwnLevels } from '@shared/provider-start-levels'
import { harnessOf, type AgentId, type HarnessId } from '@shared/agents'
import { effortRank, supportedRememberedEffort } from '@shared/effort'
import type { ProviderModel } from '@shared/providers'
import type { ConfigOption, SessionProviderView, SessionView, ThreadEntry } from '@shared/thread'
import { t } from '../i18n'
import { managedProviderKey } from '../providers/backup'
import type { SessionRecord } from '../storage'
import { PROVIDER_LEVELS_CHANGED_REASON } from './constants'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { ProviderSwitchEffort } from './remembered-efforts'

/** What it needs of the session manager. */
export interface ProviderEffortsHost {
  readonly deps: Pick<SessionManagerDeps, 'agentProviders' | 'options'>
  readonly live: Map<string, Live>
  isOwnRecord(record: SessionRecord): boolean
  update(live: Live, changes: Partial<SessionView>): void
  persist(live: Live): void
  save?(live: Live): void
  notice?(live: Live, notice: Omit<Extract<ThreadEntry, { kind: 'notice' }>, 'id'>): void
  canReopen(live: Live): boolean
  holdReason(live: Live): string | null
  release(live: Live, why: string): void
  dropPrepared(live: Live): Promise<void>
}

/** The agents whose session keeps the levels it started with, whichever model it then runs. */
const FIXED_AT_START: ReadonlySet<HarnessId> = new Set(['claude-code', 'codex'])

type ListedModel = Pick<ProviderModel, 'id'> & Partial<ProviderModel>

/** Whether the provider says nothing of the model's levels, so OpenCode works them out. */
const worksOutLevels = (model: ListedModel): boolean =>
  model.reasoning === undefined && !hasOwnLevels(model)

const effortOf = (config: readonly ConfigOption[]): ConfigOption | undefined =>
  config.find((option) => option.category === 'thought_level')

/** `config` with `effort` as its effort option, or without one. */
function withEffort(config: readonly ConfigOption[], effort: ConfigOption | null): ConfigOption[] {
  const at = config.findIndex((option) => option.category === 'thought_level')
  const rest = config.filter((option) => option.category !== 'thought_level')
  if (!effort) return rest
  const model = rest.findIndex((option) => option.category === 'model')
  rest.splice(at >= 0 ? at : model >= 0 ? model + 1 : rest.length, 0, effort)
  return rest
}

export class ProviderEfforts {
  /** What the provider listed for the model of each session as its agent started. */
  private readonly started = new WeakMap<Live, string>()

  constructor(private readonly host: ProviderEffortsHost) {}

  /** The session's agent starts with what the provider lists now. */
  starting(live: Live): void {
    const listed = this.listed(live.record.agentId, live.record.provider)
    if (listed === null) this.started.delete(live)
    else this.started.set(live, listed)
  }

  /**
   * A running session has these options. OpenCode's levels of a model whose provider lists none are
   * its own, so they are kept for New session, without what this session chose among them.
   */
  reported(live: Live, config: readonly ConfigOption[]): void {
    const { agentId, provider } = live.record
    if (!provider || !live.connection || harnessOf(agentId) !== 'opencode') return
    const model = this.modelOf('opencode', provider)
    if (!model || !worksOutLevels(model)) return
    // On its way to another model it still has the options of the one before.
    const running = config.find((option) => option.category === 'model')?.value
    if (running !== `${managedProviderKey(provider.providerId)}/${provider.model}`) return
    const effort = effortOf(config)
    const unset = effort?.choices?.find((choice) => choice.value === 'default')
    this.host.deps.options?.providerLevelsSeen(
      agentId,
      encodeProviderModelChoice(provider.providerId, provider.model),
      effort && unset ? { ...effort, value: unset.value } : (effort ?? null),
    )
  }

  /** Whether the running agent can go to a model of its provider and offer that model's levels. */
  covers(live: Live, provider: SessionProviderView): boolean {
    if (!FIXED_AT_START.has(harnessOf(live.record.agentId))) return true
    const started = this.started.get(live)
    return started === undefined || started === this.listed(live.record.agentId, provider)
  }

  /** Clears pending provider effort recovery once the user explicitly chooses effort or model. */
  clearWanted(live: Live, category?: ConfigOption['category']): void {
    if (live.record.providerWantedEffort === undefined) return
    if (category !== undefined && category !== 'thought_level' && category !== 'model') return
    delete live.record.providerWantedEffort
    if (live.saved) this.host.save?.(live)
  }

  /** The options of a session that goes to `provider`, plus effort-sync context for in-place switches. */
  async switched(
    live: Live,
    provider: SessionProviderView,
  ): Promise<{ config: ConfigOption[] | undefined; effort: ProviderSwitchEffort }> {
    delete live.record.providerWantedEffort
    const { agentId } = live.record
    const harnessId = harnessOf(agentId)
    const record = await this.host.deps.agentProviders?.getProvider(provider.providerId)
    const config = live.thread.session.config
    const current = effortOf(config)
    const previousLiveValue =
      current && current.type === 'select' && typeof current.value === 'string'
        ? current.value
        : null
    const saved = this.host.isOwnRecord(live.record)
      ? this.host.deps.options?.rememberedEffortOf(
          agentId,
          encodeProviderModelChoice(provider.providerId, provider.model),
        )
      : undefined
    const effort = resolveProviderEffortOption({
      harnessId,
      providerView: provider,
      providerRecord: record ?? undefined,
      knownLevels: this.host.deps.options?.get(agentId)?.levels,
      fallbackOption: current?.type === 'select' ? (current as SelectConfigOption) : undefined,
      pickedValue: undefined,
    })
    if (effort) {
      const restored = supportedRememberedEffort(effort, saved)
      const targetOption = restored !== null ? { ...effort, value: restored } : effort
      return {
        config: withEffort(config, targetOption),
        effort: {
          previousLiveValue,
          targetOption,
          noEffort: false,
          remembered: saved,
        },
      }
    }
    const none = record?.models.find((model) => model.id === provider.model)?.reasoning === false
    const noEffort = none || harnessId === 'antigravity'
    return {
      config: current && noEffort ? withEffort(config, null) : undefined,
      effort: {
        previousLiveValue,
        targetOption: null,
        noEffort,
        remembered: saved,
      },
    }
  }

  /**
   * The options kept for a session whose agent is not running, with the levels it would start with:
   * those the user set for the model, and for Claude Code also the ones its name stands for.
   * Pure read-only calculation: never mutates `record` or writes to disk.
   */
  kept(record: SessionRecord, config: ConfigOption[]): ConfigOption[] {
    return this.reconcileKept(record, config, false).config
  }

  private reconcileKept(
    record: SessionRecord,
    config: ConfigOption[],
    mutate: boolean,
  ): {
    config: ConfigOption[]
    recordChanged: boolean
    loweredNotice: Omit<Extract<ThreadEntry, { kind: 'notice' }>, 'id'> | null
  } {
    if (!record.provider || record.origin === 'subagent' || config.length === 0) {
      return { config, recordChanged: false, loweredNotice: null }
    }
    const harnessId = harnessOf(record.agentId)
    const model = this.modelOf(harnessId, record.provider)
    if (!model) return { config, recordChanged: false, loweredNotice: null }
    const set = model.reasoning === false || Boolean(model.reasoningLevels?.length)
    if (!set && harnessId !== 'claude-code') {
      return { config, recordChanged: false, loweredNotice: null }
    }
    const current = effortOf(config)
    const listed = providerModelEffortLevels(harnessId, model)
    const levels =
      harnessId === 'codex'
        ? codexProviderLevels(
            listed,
            model,
            this.host.deps.options?.get(record.agentId)?.levels[model.id],
          )
        : listed
    const own = (current?.choices ?? []).filter((choice) => choice.value !== 'default')
    const sameChoices =
      own.length === levels.length && own.every(({ value }) => levels.includes(value))
    const currentValue = typeof current?.value === 'string' ? current.value : null
    const savedWanted = record.providerWantedEffort
    if (sameChoices) {
      if (savedWanted === undefined) {
        return { config, recordChanged: false, loweredNotice: null }
      }
      if (savedWanted === currentValue) {
        if (mutate) delete record.providerWantedEffort
        return { config, recordChanged: mutate, loweredNotice: null }
      }
      if (!levels.includes(savedWanted)) {
        return { config, recordChanged: false, loweredNotice: null }
      }
    }
    const wanted = savedWanted ?? currentValue
    const effort = buildProviderEffortOption(harnessId, model, wanted, levels)
    // An agent with a level of its own for "not set" keeps it.
    const unset = current?.choices?.find((choice) => choice.value === 'default')
    const nextEffort =
      !effort || !unset
        ? effort
        : {
            ...effort,
            value: wanted === unset.value ? wanted : effort.value,
            choices: [unset, ...(effort.choices ?? []).filter((c) => c.value !== unset.value)],
          }
    const nextValue = typeof nextEffort?.value === 'string' ? nextEffort.value : null
    const hasExplicitWanted = wanted !== null && wanted !== 'default'
    let recordChanged = false
    let loweredNotice: Omit<Extract<ThreadEntry, { kind: 'notice' }>, 'id'> | null = null
    if (hasExplicitWanted && nextValue !== wanted) {
      if (record.providerWantedEffort !== wanted) {
        if (mutate) record.providerWantedEffort = wanted
        recordChanged = mutate
      }
      if (
        mutate &&
        currentValue !== null &&
        currentValue !== 'default' &&
        nextValue !== currentValue
      ) {
        const nameOf = (v: string): string =>
          current?.choices?.find((c) => c.value === v)?.name ??
          nextEffort?.choices?.find((c) => c.value === v)?.name ??
          v
        const fromRank = effortRank(currentValue)
        const toRank = effortRank(nextValue)
        const strictlyLower = fromRank >= 0 && toRank >= 0 && toRank < fromRank
        loweredNotice = {
          kind: 'notice',
          severity: 'warning',
          title:
            nextValue !== null
              ? t(
                  strictlyLower
                    ? 'notice.effortLowered.title'
                    : 'notice.effortLowered.titleChanged',
                  {
                    from: nameOf(currentValue),
                    to: nameOf(nextValue),
                  },
                )
              : t('notice.effortLowered.titleCleared', { from: nameOf(currentValue) }),
          description: t('notice.effortLowered.description', { from: nameOf(wanted) }),
        }
      }
    } else if (record.providerWantedEffort !== undefined) {
      if (mutate) delete record.providerWantedEffort
      recordChanged = mutate
    }
    return { config: withEffort(config, nextEffort), recordChanged, loweredNotice }
  }

  /** Updates the options of a session whose agent is not running, or is about to go. */
  keep(live: Live): boolean {
    if (live.prepared) return false
    const { config, recordChanged, loweredNotice } = this.reconcileKept(
      live.record,
      live.thread.session.config,
      true,
    )
    if (config === live.thread.session.config && !recordChanged) return false
    if (config !== live.thread.session.config) this.host.update(live, { config })
    if (loweredNotice) this.host.notice?.(live, loweredNotice)
    if (live.saved) {
      if (recordChanged) this.host.save?.(live)
      this.host.persist(live)
    }
    return true
  }

  /** The providers changed: each session takes the levels its model has now, once it is idle. */
  changed(): void {
    this.host.deps.options?.dropProviderLevels(({ providerId, modelId }) => {
      const found = this.host.deps.agentProviders?.library.getProviderSync?.(providerId)
      const model = found?.models.find((item) => item.id === modelId)
      return !found || (model !== undefined && !worksOutLevels(model))
    })
    for (const live of [...this.host.live.values()]) {
      if (!live.record.provider || live.closing || live.record.origin === 'subagent') continue
      if (!live.connection && !live.opening && !live.attaching) {
        this.keep(live)
        continue
      }
      const listed = this.listed(live.record.agentId, live.record.provider)
      const started = this.started.get(live)
      if (listed === null || started === undefined) continue
      if (started === listed) {
        if (live.releaseAfterIdle === PROVIDER_LEVELS_CHANGED_REASON) live.releaseAfterIdle = null
      } else if (live.prepared) {
        if (!live.prepared.adopting) void this.host.dropPrepared(live).catch(() => {})
      } else if (live.saved && this.host.canReopen(live)) {
        if (this.host.holdReason(live) === null) {
          this.host.release(live, PROVIDER_LEVELS_CHANGED_REASON)
        } else {
          live.releaseAfterIdle ??= PROVIDER_LEVELS_CHANGED_REASON
        }
      }
    }
  }

  /** The provider's entry of a session's model, or its name alone; undefined without the provider. */
  private modelOf(harnessId: HarnessId, provider: SessionProviderView): ListedModel | undefined {
    const id = harnessId === 'hermes' ? stripHermesKettuPrefix(provider.model) : provider.model
    const found = this.host.deps.agentProviders?.library.getProviderSync?.(provider.providerId)
    return found ? (found.models.find((model) => model.id === id) ?? { id }) : undefined
  }

  /** What a session on `provider` starts with, to compare; null when Kettu cannot tell. */
  private listed(agentId: AgentId, provider: SessionProviderView | undefined): string | null {
    const harnessId = harnessOf(agentId)
    const model = provider && this.modelOf(harnessId, provider)
    if (!model) return null
    return FIXED_AT_START.has(harnessId)
      ? [
          ...providerModelEffortLevels(harnessId, model),
          // Codex adds its modes to these, so the same list from the user differs.
          ...(harnessId === 'codex' && hasListedLevels(model) ? ['listed'] : []),
        ].join()
      : JSON.stringify([model.reasoning ?? null, model.reasoningLevels ?? []])
  }
}
