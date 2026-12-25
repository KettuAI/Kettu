// The mode, model and effort a session goes on with when the app ends suddenly: a starting session
// is stored with those it is about to be set to, and a cut off one opens with those stored last.

import type { ConfigOption } from '@shared/thread'
import { mergeStartValues } from '../agent-options'
import type { SessionRecord } from '../storage'
import { agentValues } from './config-values'
import type { Live } from './live'

/** The option values to store: until a new session's are set, those it starts with. */
export function valuesToKeep(live: Live): Record<string, string | boolean> {
  const { config, status } = live.thread.session
  const own = agentValues(config)
  if (status !== 'starting' || !live.first) {
    if (
      !live.connection &&
      live.record.config &&
      (live.record.keptChoices?.length ?? 0) > 0 &&
      !config.some((option) => option.category === 'mode')
    ) {
      return { ...live.record.config, ...own }
    }
    return own
  }
  const values = mergeStartValues([...config], own, live.startValues)
  const mode = config.find((option) => option.category === 'mode' && option.type === 'select')
  if (mode && live.routineMode !== null) values[mode.id] = live.routineMode
  return values
}

/**
 * A stored thread's options with the values its record has, which is written first. One the thread
 * lacks, such as the effort of a model it was only about to get, comes from the `known` ones.
 */
export function withKeptValues(
  config: ConfigOption[],
  record: SessionRecord,
  known: readonly ConfigOption[],
): ConfigOption[] {
  const kept = record.interrupted && record.config
  if (!kept || config.length === 0) return config
  const own = (option: ConfigOption): ConfigOption => {
    const value = kept[option.id]
    if (record.provider && option.category === 'model') return option
    return typeof value === typeof option.value ? { ...option, value: value! } : option
  }
  const missing = known.filter(
    ({ id, category }) =>
      id in kept && category !== 'mode' && !config.some((option) => option.id === id),
  )
  return [...config, ...missing].map(own)
}

/** What of a record says how its next turn may run. */
export function settingsKey(record: SessionRecord): string {
  const { config, turnLevel, turnRole, botTurnRestore } = record
  return JSON.stringify([config, turnLevel, turnRole, botTurnRestore])
}
