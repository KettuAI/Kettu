// Settings that name one agent, while that agent is an account added on this computer. Sync leaves
// them out of what it sends; here they stay as chosen until the account is removed.

import { isDefaultAgent, pluginAgent, type AgentId } from '@shared/agents'
import type { PortableClientPrefsItem, PortableSettingKey } from './provider'
import { sameValue, settingDefaults, type SettingRecord } from './settings-merge'

const AGENT_SETTINGS = [
  'general.defaultAgent',
  'general.lightModel',
  'general.thinkingTranslationModel',
  'workflow.defaultStepAgent',
] as const satisfies readonly PortableSettingKey[]

/** How the sync state names the one item of client preferences. */
const PREFS_KEY = 'client-prefs\0prefs:default'

type AgentSetting = (typeof AGENT_SETTINGS)[number]

/** An account chosen here, with the value sync last had for the setting, where there was one. */
interface LocalChoice {
  agentId: string
  synced?: unknown
}

export type LocalAgentChoices = Partial<Record<AgentSetting, LocalChoice>>

interface Holder {
  localAgents?: LocalAgentChoices
  settingsGroups: Readonly<Record<string, { fields: Readonly<Record<string, SettingRecord>> }>>
  items: Readonly<Record<string, { record: { value: unknown } }>>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function valueAt(settings: Record<string, unknown>, key: AgentSetting): unknown {
  const [section, field] = key.split('.') as [string, string]
  const holder = settings[section]
  return isRecord(holder) ? holder[field] : undefined
}

/** The agent the value names when it is one of this computer alone. */
function localAgentOf(value: unknown): string | null {
  const id = isRecord(value) && value['mode'] === 'pinned' ? value['agentId'] : value
  return typeof id === 'string' && !isDefaultAgent(id as AgentId) ? id : null
}

function isPresent(settings: Record<string, unknown>, agentId: string): boolean {
  // Settings do not list the agents of plugins.
  if (pluginAgent(agentId)) return true
  const added = settings['addedAgents']
  // Without a list there is no telling that it was removed.
  return !Array.isArray(added) || added.some((agent) => isRecord(agent) && agent['id'] === agentId)
}

/** The settings that arrived, without those for which an account of this computer is chosen. */
export function withoutLocalChoices(
  settings: Record<string, unknown>,
  arrived: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...arrived }
  for (const key of AGENT_SETTINGS) {
    const agentId = localAgentOf(valueAt(settings, key))
    if (agentId !== null && isPresent(settings, agentId)) delete next[key]
  }
  return next
}

/** Remembers which accounts of this computer are chosen, to know a removed one from an edit. */
export function noteLocalChoices(state: Holder, settings: Record<string, unknown> = {}): void {
  const prefs = state.items[PREFS_KEY]?.record.value as PortableClientPrefsItem | null | undefined
  for (const key of AGENT_SETTINGS) {
    const agentId = localAgentOf(valueAt(settings, key))
    if (agentId === null || !isPresent(settings, agentId)) continue
    const choice: LocalChoice = { ...state.localAgents?.[key], agentId }
    // The uploads from here leave the setting out, so the last value to arrive is kept.
    const synced = prefs?.fields[key]
    if (synced !== undefined) choice.synced = structuredClone(synced)
    ;(state.localAgents ??= {})[key] = choice
  }
}

/**
 * The synced values that take the place of accounts removed here. A setting the user changed
 * instead is not among them. Either way the choice is forgotten.
 */
function takeRemovedChoices(
  state: Holder,
  settings: Record<string, unknown>,
  /** Whether the settings themselves sync, whose records are then the latest. */
  fromSettings: boolean,
): Record<string, unknown> {
  const replaced: Record<string, unknown> = {}
  const records = Object.assign(
    {},
    ...Object.values(state.settingsGroups).map(({ fields }) => fields),
  ) as Record<string, SettingRecord | undefined>
  for (const key of AGENT_SETTINGS) {
    const value = valueAt(settings, key)
    const current = localAgentOf(value)
    if (current !== null && isPresent(settings, current)) continue
    const choice = state.localAgents?.[key]
    delete state.localAgents?.[key]
    // Removing an account resets what named it, or leaves its id behind.
    const reset =
      current !== null ||
      (choice !== undefined &&
        !isPresent(settings, choice.agentId) &&
        sameValue(value, settingDefaults()[key]))
    if (!reset) continue
    const record = fromSettings ? records[key] : undefined
    const synced = record && !record.deleted ? record.value : choice?.synced
    if (synced !== undefined && !sameValue(synced, value)) replaced[key] = structuredClone(synced)
  }
  return replaced
}

/** Runs before a sync looks for changes. Returns whether it changed the settings here. */
export async function settleLocalChoices(
  state: Holder,
  settings: Record<string, unknown> = {},
  options: {
    settingsSync: boolean
    apply(settings: Record<string, unknown>): Promise<unknown>
  },
): Promise<boolean> {
  const replaced = takeRemovedChoices(state, settings, options.settingsSync)
  noteLocalChoices(state, settings)
  if (Object.keys(replaced).length === 0) return false
  await options.apply(replaced)
  return true
}
