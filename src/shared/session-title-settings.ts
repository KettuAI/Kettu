import { DEFAULT_SETTINGS, type SettingsFile } from './settings'

/**
 * Canonical order of the "Sessions & runs" rows in Agents settings.
 * `localize-upstream-titles` sits directly below `session-titles` because it depends on it.
 */
export const AGENT_SESSION_ROW_ORDER = [
  'default-agent',
  'session-titles',
  'localize-upstream-titles',
  'continue-after-limit',
  'prompt-suggestions',
  'strict-permissions',
  'agent-passwords',
  'light-model',
  'session-title-constraints',
  'thinking-translation-model',
] as const

export type AgentSessionRowId = (typeof AGENT_SESSION_ROW_ORDER)[number]

export interface DependentTitleSettingState {
  /** Stored preference for `localizeUpstreamTitles`, kept intact even while disabled. */
  checked: boolean
  /** Disabled while the parent `sessionTitles` switch is turned off. */
  disabled: boolean
  /** Overrides the default description only while disabled; undefined restores the normal copy. */
  descriptionKey: 'general.localizeUpstreamTitles.descriptionDisabled' | undefined
}

/**
 * Resolves the UI state of `general.localizeUpstreamTitles` from `general.sessionTitles`
 * without clearing or mutating the child's stored boolean preference.
 */
export function localizeUpstreamTitlesState(
  general: Partial<Pick<SettingsFile['general'], 'sessionTitles' | 'localizeUpstreamTitles'>>,
): DependentTitleSettingState {
  const sessionTitles = general.sessionTitles ?? DEFAULT_SETTINGS.general.sessionTitles
  const checked = general.localizeUpstreamTitles ?? DEFAULT_SETTINGS.general.localizeUpstreamTitles
  const disabled = !sessionTitles
  return {
    checked,
    disabled,
    descriptionKey: disabled ? 'general.localizeUpstreamTitles.descriptionDisabled' : undefined,
  }
}

/** Orders the "Sessions & runs" rows according to `AGENT_SESSION_ROW_ORDER`. */
export function orderAgentSessionRows<T>(rows: Readonly<Record<AgentSessionRowId, T>>): T[] {
  return AGENT_SESSION_ROW_ORDER.map((id) => rows[id])
}
