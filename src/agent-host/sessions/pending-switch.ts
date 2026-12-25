// Helpers for applying queued mid-turn model and provider switches once a turn finishes or
// when the underlying agent process exits unexpectedly.

import { harnessOf } from '@shared/agents'
import type {
  ConfigOption,
  Patch,
  SessionProviderView,
  SessionView,
  ThreadEntry,
} from '@shared/thread'
import { createAgyAutoCompactState } from '../acp/agy-compact'
import { isValueOf, type AgentOptionsStore } from '../agent-options'
import { agentError } from '../agent-manager/errors'
import type { AgentManager } from '../agents'
import { t } from '../i18n'
import type { AgentProviderManager } from '../providers/manager'
import type { SessionRecord } from '../storage'
import { RECOVERED_CARRY_ID } from './fork'
import { detachedModelOption, keepChoice } from './kept-choices'
import type { Live } from './live'
import { providerLine, providerName } from './provider-line'
import { restoreBaseThoughtLevel } from './remembered-efforts'

export interface PendingSwitchHost {
  options: AgentOptionsStore | undefined
  agentProviders: AgentProviderManager | undefined
  agents: Pick<AgentManager, 'name'>
  isCurrent: (live: Live) => boolean
  isCodexExplicitOfficialAllowed: (agentId: SessionRecord['agentId']) => boolean
  shouldIsolateOfficial: (agentId: SessionRecord['agentId']) => boolean
  clearPromptPrefix: (record: SessionRecord) => void
  contextAfterSwitch: (live: Live) => Partial<SessionView>
  nextId: (live: Live) => string
  emit: (live: Live, patches: Patch[]) => void
  emitNotice: (live: Live, notice: Omit<Extract<ThreadEntry, { kind: 'notice' }>, 'id'>) => void
  update: (live: Live, changes: Partial<SessionView>) => void
  save: (live: Live) => void
  persist: (live: Live) => void
  touch: (sessionId: string) => void
  pauseQueue: (live: Live) => void
  restartSoon: (live: Live) => void
  syncPendingModelView: (live: Live, restoredBaseThoughtLevel?: ConfigOption | null) => void
  applyProviderSwitch: (
    live: Live,
    provider: SessionProviderView | null,
    sameProtocol: boolean,
  ) => Promise<unknown>
  setConfigOptionFromPending: (
    sessionId: string,
    optionId: string,
    value: string | boolean,
    remember: boolean,
  ) => Promise<void>
  setOptionLocally: (
    live: Live,
    option: ConfigOption,
    value: string | boolean,
    remember: boolean,
    from?: { previousConfig?: ConfigOption[]; pickedEffort?: string | null },
  ) => void
  rememberOption: (
    live: Live,
    option: ConfigOption,
    value: string | boolean,
    config: readonly ConfigOption[],
  ) => void
}

/** Clears stale pending config-switch badges once the underlying connection has been detached. */
export function clearPendingConfig(host: Pick<PendingSwitchHost, 'update'>, live: Live): void {
  const baseThought = live.pendingModelSwitch?.baseThoughtLevel
  live.pendingModelSwitch = null
  live.pendingProviderSwitch = null
  const config = live.thread.session.config
  const hasPendingOption = config.some((option) => option.pending !== undefined)
  const hasPendingProvider = Boolean(live.thread.session.pendingProvider)
  const restoredConfig = restoreBaseThoughtLevel(
    config.map((option) => {
      if (option.pending === undefined) return option
      const rest = { ...option }
      delete rest.pending
      return rest
    }),
    baseThought,
  )
  const configChanged =
    hasPendingOption || JSON.stringify(restoredConfig) !== JSON.stringify(config)
  if (!configChanged && !hasPendingProvider) return
  host.update(live, {
    ...(configChanged ? { config: restoredConfig } : {}),
    ...(hasPendingProvider ? { pendingProvider: null } : {}),
  })
}

/** Applies a queued model (and optional effort) switch onto a detached session's local config. */
export function applyDetachedPendingModel(
  host: PendingSwitchHost,
  live: Live,
  pendingModel: NonNullable<Live['pendingModelSwitch']>,
): boolean {
  const liveOptionFound = live.thread.session.config.find((o) => o.id === pendingModel.optionId)
  const option =
    detachedModelOption(
      live,
      host.options?.get(live.record.agentId)?.config,
      liveOptionFound,
      pendingModel.optionId,
      pendingModel.value,
    ) ?? liveOptionFound
  if (!option || !isValueOf(option, pendingModel.value)) {
    host.syncPendingModelView(live, pendingModel.baseThoughtLevel)
    return false
  }
  keepChoice(live.record, option.id, pendingModel.value)
  host.setOptionLocally(live, option, pendingModel.value, pendingModel.remember, {
    previousConfig: restoreBaseThoughtLevel(
      live.thread.session.config,
      pendingModel.baseThoughtLevel,
    ),
    pickedEffort: pendingModel.effort?.value ?? null,
  })
  if (pendingModel.effort) {
    const effortOpt =
      live.thread.session.config.find((o) => o.id === pendingModel.effort!.optionId) ??
      live.thread.session.config.find((o) => o.category === 'thought_level' && o.type === 'select')
    if (effortOpt && isValueOf(effortOpt, pendingModel.effort.value)) {
      keepChoice(live.record, effortOpt.id, pendingModel.effort.value)
      if (pendingModel.effort.remember) {
        host.rememberOption(live, effortOpt, pendingModel.effort.value, live.thread.session.config)
      }
    }
  }
  return true
}

/**
 * Synchronously commits any queued provider/model switch onto a session whose agent process just
 * exited so the queued target survives disconnect and teardown.
 */
export function applyDetachedPendingSwitchOnExit(host: PendingSwitchHost, live: Live): void {
  const pendingProvider = live.pendingProviderSwitch
  const pendingModel = live.pendingModelSwitch
  live.pendingProviderSwitch = null
  live.pendingModelSwitch = null
  if (pendingProvider) {
    const prev = live.record.provider ?? null
    const nextProvider: SessionProviderView | null = pendingProvider.provider
    const prevPid = prev?.providerId ?? null
    const nextPid = nextProvider?.providerId ?? null
    const hasTurns =
      live.partial || live.thread.order.some((id) => live.thread.byId[id]?.kind === 'user')
    if (nextProvider) {
      live.record.provider = { ...nextProvider }
      delete live.record.explicitOfficial
      live.record.model = nextProvider.model
    } else {
      delete live.record.provider
      const explicitOfficial =
        harnessOf(live.record.agentId) === 'codex'
          ? host.isCodexExplicitOfficialAllowed(live.record.agentId)
          : host.shouldIsolateOfficial(live.record.agentId)
      if (explicitOfficial) live.record.explicitOfficial = true
      else delete live.record.explicitOfficial
    }
    if (prevPid !== nextPid) {
      delete live.record.cache
      live.lastCacheSample = null
      if (harnessOf(live.record.agentId) === 'codex' && (!live.record.imported || hasTurns)) {
        live.record.acpSessionId = ''
        delete live.record.codexStuckCompactionModel
        live.codexLastCompletedModel = null
        host.clearPromptPrefix(live.record)
        if (hasTurns) {
          live.record.carry = live.record.carry
            ? { ...live.record.carry, fromTurn: 1 }
            : { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
        }
      }
    }
    const modelChanged = prevPid !== nextPid || prev?.model !== nextProvider?.model
    if (modelChanged) {
      live.contextRevision++
      live.contextOverflowCompactTried = false
      live.contextOverflowNoticeShown = false
      live.agyAutoCompact = createAgyAutoCompactState()
    }
    host.update(live, {
      provider: live.record.provider ? { ...live.record.provider } : null,
      acpSessionId: live.record.acpSessionId,
      pendingProvider: null,
      ...(prevPid !== nextPid ? { cacheDrop: null } : {}),
      ...(modelChanged ? host.contextAfterSwitch(live) : {}),
    })
    if (hasTurns && prevPid !== nextPid) {
      const name = providerName(host.agentProviders, nextProvider)
      const agent = host.agents.name(live.record.agentId)
      host.emit(live, [providerLine(live.thread, host.nextId(live), nextProvider, name ?? agent)])
    }
    host.save(live)
  }
  if (pendingModel) {
    applyDetachedPendingModel(host, live, pendingModel)
  } else {
    clearPendingConfig(host, live)
  }
  if (live.saved) host.persist(live)
}

/**
 * Applies any queued mid-turn provider/model switch once the turn ends, pausing the queue with an
 * error notice if switching fails so queued messages never run on the previous model.
 */
export function runPendingSwitchAfterTurn(
  host: PendingSwitchHost,
  live: Live,
  afterApply?: () => void,
): boolean {
  const pendingProvider = live.pendingProviderSwitch
  const pendingModel = live.pendingModelSwitch
  if (!pendingProvider && !pendingModel) return false
  live.pendingProviderSwitch = null
  live.pendingModelSwitch = null
  const run = Promise.resolve().then(async () => {
    let succeeded = true
    try {
      if (pendingProvider) {
        await host.applyProviderSwitch(live, pendingProvider.provider, pendingProvider.sameProtocol)
      }
      if (live.closing || !host.isCurrent(live)) return
      if (pendingModel) {
        if (live.connection && !live.connection.isClosed) {
          const option = live.thread.session.config.find((o) => o.id === pendingModel.optionId)
          if (!option || !isValueOf(option, pendingModel.value)) {
            host.syncPendingModelView(live, pendingModel.baseThoughtLevel)
          } else {
            await host.setConfigOptionFromPending(
              live.id,
              pendingModel.optionId,
              pendingModel.value,
              pendingModel.remember,
            )
            if (pendingModel.effort && !live.closing && host.isCurrent(live)) {
              const effortOpt =
                live.thread.session.config.find((o) => o.id === pendingModel.effort!.optionId) ??
                live.thread.session.config.find(
                  (o) => o.category === 'thought_level' && o.type === 'select',
                )
              if (
                effortOpt &&
                isValueOf(effortOpt, pendingModel.effort.value) &&
                String(effortOpt.value) !== pendingModel.effort.value
              ) {
                await host.setConfigOptionFromPending(
                  live.id,
                  effortOpt.id,
                  pendingModel.effort.value,
                  pendingModel.effort.remember,
                )
              }
            }
          }
        } else {
          // Connection detached (e.g. provider switch or process exit): update local config for next attach.
          applyDetachedPendingModel(host, live, pendingModel)
        }
      }
    } catch (error) {
      succeeded = false
      const failureDetail = agentError(error).message
      if (!live.closing && host.isCurrent(live)) {
        if (live.thread.session.pendingProvider) {
          host.update(live, { pendingProvider: null })
        }
        host.syncPendingModelView(live, pendingModel?.baseThoughtLevel)
        host.pauseQueue(live)
        host.emitNotice(live, {
          kind: 'notice',
          severity: 'error',
          title: t('notice.pendingModelSwitchFailed.title'),
          description: t('notice.pendingModelSwitchFailed.description', {
            detail: failureDetail,
          }),
        })
        host.persist(live)
        host.touch(live.id)
      }
    } finally {
      if (live.applyingPendingSwitch === run) live.applyingPendingSwitch = null
      host.restartSoon(live)
    }
    if (succeeded && !live.closing && host.isCurrent(live) && !live.turn) {
      afterApply?.()
    }
  })
  live.applyingPendingSwitch = run
  return true
}
