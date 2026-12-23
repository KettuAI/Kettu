import type { KeyboardEvent } from 'react'
import { CODEX_COLLABORATION_OPTION_ID } from '@shared/permission-modes'
import type { ConfigOption } from '@shared/thread'
import type { SelectOption } from './levels'

export const isSelect = (o: ConfigOption | undefined): o is SelectOption =>
  !!o && o.type === 'select' && !!o.choices?.length

export interface ExtraSelectOptions {
  left: SelectOption[]
  right: SelectOption[]
  /** Both, in the agent's order. */
  all: SelectOption[]
}

/**
 * Splits secondary select options (such as Codex's collaboration mode) into the composer's
 * left (`start`) and right (`extra`) control slots, excluding primary mode/model/effort controls
 * and model-menu options (`model_config`).
 */
export function composerExtraSelectOptions(
  config: readonly ConfigOption[] | null | undefined,
  primary: {
    modeId?: string
    modelId?: string
    effortId?: string
  },
  options?: {
    /** Workflow mode omits Codex collaboration mode because workflow runs never enter plan mode. */
    workflowMode?: boolean
  },
): ExtraSelectOptions {
  if (!config || config.length === 0) return { left: [], right: [], all: [] }
  const others = config.filter(
    (o): o is SelectOption =>
      isSelect(o) &&
      o.id !== primary.modeId &&
      o.id !== primary.modelId &&
      o.id !== primary.effortId &&
      o.category !== 'model_config' &&
      !(options?.workflowMode && o.id === CODEX_COLLABORATION_OPTION_ID),
  )
  return {
    left: others.filter((o) => o.category === 'other'),
    right: others.filter((o) => o.category !== 'other'),
    all: others,
  }
}

/** The cycling keys of the composer, kept with the controls they step through. */
export function onCycleKeys(
  event: KeyboardEvent<HTMLElement> | globalThis.KeyboardEvent,
  cycle: (category: 'mode' | 'thought_level') => boolean,
): boolean {
  const mod = event.metaKey || event.ctrlKey
  if (event.key === 'Tab' && event.shiftKey && !mod && !event.altKey) return cycle('mode')
  return (
    event.code === 'KeyE' &&
    event.altKey &&
    !event.shiftKey &&
    !mod &&
    // A layout whose Option+E types a character, as the euro sign, keeps it.
    !(event.key.length === 1 && event.key.toLowerCase() !== 'e') &&
    cycle('thought_level')
  )
}
