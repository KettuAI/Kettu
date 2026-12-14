// Pure and store-level helpers shared by Bot creation, Bot settings, AgentModelPicker, and
// BotWorkBar so core state transitions stay testable without DOM/platform imports.

import { decodeProviderModelChoice } from '@shared/agent-providers'
import type { SessionSummary } from '@shared/agent-host'
import { grantLevelOfScope } from '@shared/bot-grants'
import type { BotAvatar, BotGrantLevel, BotRequest } from '@shared/bots'
import { modelHasNoLevels } from '@shared/effort'
import { isRankedHarness, permissionModeRank } from '@shared/permission-modes'
import type { ModelProvider } from '@shared/providers'
import { harnessOf, type AgentId, type ConfigOption } from '@shared/thread'
import type { SelectOption } from '@renderer/features/session/composer/levels'
import {
  defaultUses,
  resolveProviderModelName,
  type ModelRead,
} from '@renderer/features/session/composer/model-list'
import { isSelect } from '@renderer/features/session/composer/options'
import { readFirstOptions } from '@renderer/features/session/new-session/prepared'
import { botHost, errorMessage, hasBotOnHost, learnBotHost } from '@renderer/lib/host'
import {
  agentKey,
  optionsLoaded,
  optionsOn,
  readHostAgentOptions,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import { readHostAgents, useAgentsStore } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'

export const DEFAULT_BOT_AVATAR: BotAvatar = {
  kind: 'preset',
  preset: 'owl',
  palette: 'indigo',
}

export interface BotIdentityDraft {
  name: string
  handle: string
  avatar: BotAvatar
  nameTouched: boolean
  handleTouched: boolean
  avatarTouched: boolean
  hasUpload: boolean
}

export interface BotExampleIdentity {
  name: string
  defaultHandle: string
  avatar: BotAvatar
}

/**
 * Computes the next Bot name, handle and avatar when picking an example (or starting blank).
 * Any field the user has not manually changed stays synced with the example; manual edits and
 * custom avatar uploads are preserved.
 */
export function resolveExampleIdentity(
  current: BotIdentityDraft,
  example: BotExampleIdentity | null,
): Pick<BotIdentityDraft, 'name' | 'handle' | 'avatar'> {
  const name = current.nameTouched ? current.name : (example?.name ?? '')
  const handle =
    current.handleTouched || current.nameTouched ? current.handle : (example?.defaultHandle ?? '')
  const avatar =
    current.avatarTouched || current.hasUpload
      ? current.avatar
      : (example?.avatar ?? DEFAULT_BOT_AVATAR)
  return { name, handle, avatar }
}

/** What a Bot's main chat runs: the agent, its model and effort, null for the agent's own. */
export interface BotAgentChoice {
  agentId: AgentId
  model: string | null
  effort: string | null
}

const isModelOption = (o: ConfigOption): o is SelectOption => o.category === 'model' && isSelect(o)
const isLevelOption = (o: ConfigOption): o is SelectOption =>
  o.category === 'thought_level' && isSelect(o)

/** The levels an agent offers on `model`, else on whatever model it starts on. */
export function botPickerLevelsOn(
  options:
    | { config?: ConfigOption[]; levels?: Record<string, ConfigOption>; noLevels?: string[] }
    | undefined,
  model: string | undefined,
): SelectOption | undefined {
  if (modelHasNoLevels(options?.noLevels, model)) return undefined
  const own = model ? options?.levels?.[model] : undefined
  return own && isLevelOption(own) ? own : options?.config?.find(isLevelOption)
}

/**
 * Resolves a saved Bot model against an agent's cached model option choices.
 * When `saved` is a bare `modelId` shared by both a `default` alias and a concrete row, prefers
 * the concrete row so the selected model highlights and displays accurately.
 */
export function resolveSavedModel(
  opts: { config?: ConfigOption[] } | undefined,
  saved: string | null,
): string | undefined {
  const option = opts?.config?.find(isModelOption)
  if (!saved) return typeof option?.value === 'string' ? option.value : undefined
  if (decodeProviderModelChoice(saved)) return saved
  const choices = option?.choices ?? []
  if (choices.some((c) => c.value === saved)) return saved
  const concreteById = choices.filter(
    (c) => c.modelId === saved && !c.shownAs && !/^default$/i.test(c.value),
  )
  if (concreteById.length === 1) return concreteById[0]!.value
  const byId = choices.filter((c) => c.modelId === saved)
  return byId.length === 1 ? byId[0]!.value : saved
}

/**
 * Computes the next persisted `{ agentId, model, effort }` when the user picks a model row.
 * Default rows map to `model: null` (follow the agent's default); non-default rows persist their
 * value even if the cached lookup map missed them during a remote options refresh.
 */
export function resolvePickedModelChoice(
  shownId: AgentId,
  id: string,
  byValue: ReadonlyMap<string, ModelRead>,
  options:
    | { config?: ConfigOption[]; levels?: Record<string, ConfigOption>; noLevels?: string[] }
    | undefined,
  wantedEffort: string | null,
): BotAgentChoice {
  const read = byValue.get(id)
  const isDefault = read ? read.isDefault : /^default$/i.test(id)
  const model = isDefault ? null : id
  const offered = botPickerLevelsOn(options, id)?.choices.some((c) => c.value === wantedEffort)
  return { agentId: shownId, model, effort: wantedEffort && offered ? wantedEffort : null }
}

/**
 * Resolves the label shown on the picker trigger. Falls back to the saved `model` string before
 * the agent's name so selecting a model on a remote host stays visible even while remote options
 * are still hydrating or do not list a custom model id.
 */
export function resolveTriggerModelName(
  ownRead: ModelRead | null,
  allModels: readonly ModelRead[],
  savedModel: string | null,
  agentDisplayName: string | undefined,
  agentId: AgentId,
  providers?: readonly ModelProvider[],
): string {
  const decoded = savedModel ? decodeProviderModelChoice(savedModel) : null
  if (decoded) {
    const provider = providers?.find((p) => p.id === decoded.providerId)
    const entry = provider?.models.find((m) => m.id === decoded.modelId)
    return resolveProviderModelName(decoded.modelId, entry?.name, allModels)
  }
  return (
    (ownRead?.isDefault ? defaultUses(ownRead, allModels) : null) ??
    ownRead?.name ??
    (savedModel?.trim() || null) ??
    agentDisplayName ??
    agentId
  )
}

/** Formats a Bot model string (official or encoded provider choice) into a user-facing label. */
export function formatBotModelDisplay(
  model: string | null | undefined,
  providers: readonly ModelProvider[] = [],
): string | null {
  const raw = model?.trim()
  if (!raw) return null
  const decoded = decodeProviderModelChoice(raw)
  if (!decoded) return raw
  const provider = providers.find((p) => p.id === decoded.providerId)
  const entry = provider?.models.find((m) => m.id === decoded.modelId)
  const modelName = resolveProviderModelName(decoded.modelId, entry?.name)
  return provider ? `${provider.name} · ${modelName}` : modelName
}

export interface PickerHostHydrationDeps {
  readAgents?: (hostId: string) => Promise<void>
  readOptions?: (hostId: string) => Promise<void>
  readFirst?: (hostId: string | null, agentId: AgentId, retry?: boolean) => Promise<void>
}

/**
 * Ensures remote host agents and options are hydrated for `AgentModelPicker`.
 * Handles three remote-host failure modes:
 * 1. Remote host's agents/options snapshot was never fetched (or cleared on reconnect);
 * 2. Cached options for `agentId` are missing or provisional;
 * 3. Remote host already knows `agentId` so `agents.readFirstOptions` returns early without
 *    emitting an event, requiring a snapshot pull via `readHostAgentOptions`.
 */
export async function ensurePickerHostOptions(
  hostId: string | null,
  agentId: AgentId,
  options: { open: boolean; signInRequired: boolean },
  deps: PickerHostHydrationDeps = {},
): Promise<void> {
  const fetchAgents = deps.readAgents ?? readHostAgents
  const fetchOptions = deps.readOptions ?? readHostAgentOptions
  const fetchFirst = deps.readFirst ?? readFirstOptions

  if (hostId !== null) {
    const agentsState = useAgentsStore.getState()
    if (!(hostId in agentsState.hostsLoaded)) {
      await fetchAgents(hostId).catch((error: unknown) =>
        console.warn(`Could not read the agents of host ${hostId}: ${errorMessage(error)}`),
      )
    }
    if (!optionsLoaded(useAgentOptionsStore.getState(), hostId)) {
      await fetchOptions(hostId).catch((error: unknown) =>
        console.warn(`Could not read the agent options of host ${hostId}: ${errorMessage(error)}`),
      )
    }
  }

  if (!options.open || options.signInRequired) return

  let state = useAgentOptionsStore.getState()
  let cached = optionsOn(state, hostId)[agentId]
  if (hostId !== null && (!cached || cached.provisional)) {
    await fetchOptions(hostId).catch((error: unknown) =>
      console.warn(`Could not refresh the agent options of host ${hostId}: ${errorMessage(error)}`),
    )
    state = useAgentOptionsStore.getState()
    cached = optionsOn(state, hostId)[agentId]
  }

  if (!optionsLoaded(state, hostId)) return
  if (cached && !cached.provisional) return

  const firstRead = state.firstReads[agentKey(hostId, agentId)]
  await fetchFirst(hostId, agentId, Boolean(firstRead?.error))

  if (hostId !== null) {
    const after = optionsOn(useAgentOptionsStore.getState(), hostId)[agentId]
    if (!after || after.provisional) {
      await fetchOptions(hostId).catch((error: unknown) =>
        console.warn(`Could not sync the agent options of host ${hostId}: ${errorMessage(error)}`),
      )
    }
  }
}

/**
 * Ensures a remote Bot's host route is registered before sending `bots.update`,
 * recovering cleanly if a transient host reconnect cleared `botHosts` while the
 * settings page remained open.
 */
export function ensureBotHostRoute(botId: string): string | null {
  const home = useBotsStore.getState().homes[botId] ?? botHost(botId)
  if (home !== null && !hasBotOnHost(botId, home)) {
    learnBotHost(botId, home)
  }
  return home
}

/** Finds the Bot request that spawned this work session, by explicit requestId or sessionId. */
export function findBotWorkRequest(
  requestsById: Readonly<Record<string, BotRequest>>,
  summary: Pick<SessionSummary, 'id' | 'bot'>,
): BotRequest | undefined {
  const requestId = summary.bot?.requestId
  if (requestId && requestsById[requestId]) return requestsById[requestId]
  return Object.values(requestsById).find((item) => item.sessionId === summary.id)
}

/**
 * Resolves the Bot's actual execution permission level for a `bot_work` session, separating it
 * from the watch-only viewing restriction in the bar. Prefers the spawning request's recorded
 * grant level (`request.level`, then `request.scope.level`), and falls back to unambiguous ranked
 * session modes when the request is no longer cached.
 */
export function botWorkExecutionLevel(
  agentId: AgentId,
  request: Pick<BotRequest, 'level' | 'scope'> | undefined,
  config?: readonly ConfigOption[],
): BotGrantLevel | null {
  if (request?.level) return request.level
  if (request?.scope?.level) return grantLevelOfScope(request.scope.level)
  const mode = config?.find((option) => option.category === 'mode')
  if (mode && typeof mode.value === 'string') {
    if (mode.value === 'plan' || mode.value === 'read-only') return 'read'
    const harness = harnessOf(agentId)
    if (isRankedHarness(harness)) {
      const rank = permissionModeRank(harness, mode.value)
      if (rank === 4) return 'full'
      if (rank === 3) return 'commands'
      if (rank === 2) return 'write'
    }
  }
  return null
}
