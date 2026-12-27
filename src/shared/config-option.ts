// Session configuration options shared between the agent host and all clients.

/** What a pending configuration switch is waiting for before restarting or applying. */
export type PendingConfigWait = 'turn' | 'background' | 'restarting'

/** Scheduled target value for an option switch that takes effect after the current turn. */
export interface PendingConfig {
  value: string
  wait: PendingConfigWait
}

export interface ConfigOption {
  id: string
  name: string
  description?: string
  category: 'mode' | 'model' | 'model_config' | 'thought_level' | 'other'
  type: 'select' | 'boolean'
  value: string | boolean
  choices?: {
    value: string
    name: string
    description?: string
    group?: string
    /** An earlier version the agent still offers, which menus fold under More models. */
    older?: true
    /** Part of the agent's primary model scope (such as Pi's enabledModels), kept ahead of other models. */
    featured?: true
    /** The value of the choice this one is shown as, the same model under another name. */
    shownAs?: string
    /** The model id the choice stands for, as Claude Code's settings key models. */
    modelId?: string
    /** Upstream canonical vendor/model id (e.g. `xiaomi/mimo-v2.6-flash`) when reported. */
    canonicalId?: string
    /** Upstream model family id (e.g. `mimo-flash-free`) when reported. */
    family?: string
    /** Its context window in tokens, for a model of the gateway the agent's configuration names. */
    contextWindow?: number
    /** That gateway began to list it within the last week. */
    isNew?: true
  }[]
  idleOnly?: boolean // can change only while no turn runs
  /** True when the option is fixed for the rest of this session (such as a started DSH agent preset). */
  locked?: boolean
  /** Short explanation shown when `locked` is true. */
  lockedReason?: string
  /** A boolean's inherited value; null until the agent has resolved its settings. */
  defaultValue?: boolean | null
  /** Show the option's name beside the model while it is enabled. */
  indicator?: boolean
  /** Pending switch target not yet applied (e.g. awaiting turn/background completion). */
  pending?: PendingConfig
}

export function booleanConfigValue(option: ConfigOption): boolean | undefined {
  return typeof option.value === 'boolean'
    ? option.value
    : option.value === 'default'
      ? (option.defaultValue ?? undefined)
      : undefined
}

export function isConfigValue(option: ConfigOption, value: string | boolean): boolean {
  if (option.type === 'boolean') {
    return typeof value === 'boolean' || (value === 'default' && 'defaultValue' in option)
  }
  return typeof value === 'string' && !!option.choices?.some((choice) => choice.value === value)
}
