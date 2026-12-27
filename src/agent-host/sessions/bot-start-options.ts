import type { AgentOptions } from '@shared/agent-host'
import {
  findSpeedOption,
  isSpeedOption,
  isSpeedOptionId,
  modelHasNoSpeeds,
  translateSpeedValue,
} from '@shared/speed-option'
import type { ConfigOption } from '@shared/thread'
import { mergeStartValues } from '../agent-options'

export interface BotStartOptionOverrides {
  model?: string | null
  effort?: string | null
  serviceTier?: string | null
}

export interface BuiltBotStartOptions {
  values: Record<string, string | boolean>
  explicitCategories: Set<ConfigOption['category']>
  explicitKeys: Set<string>
}

/**
 * Builds start option values for a Bot session by overlaying explicit Bot `model`, `effort`, and
 * `serviceTier` picks onto `base` (remembered/extra options). Clears any remembered option of the
 * same category so stale harness-specific keys (such as `effort`, `reasoning_effort`, or
 * `thinking`) never fight the explicit Bot setting, and prefers the cached real option id when
 * available.
 */
export function buildBotStartOptions(
  cached: AgentOptions | null | undefined,
  base: Readonly<Record<string, string | boolean>>,
  overrides: BotStartOptionOverrides,
): BuiltBotStartOptions {
  const knownOptions: ConfigOption[] = [
    ...(cached?.config ?? []),
    ...Object.values(cached?.levels ?? {}),
    ...Object.values(cached?.speeds ?? {}),
  ]
  const values: Record<string, string | boolean> = mergeStartValues(knownOptions, base)
  const explicitCategories = new Set<ConfigOption['category']>()
  const explicitKeys = new Set<string>()

  if (overrides.model) {
    explicitCategories.add('model')
    const modelOpt = cached?.config.find((o) => o.category === 'model')
    for (const opt of knownOptions) {
      if (opt.category === 'model') delete values[opt.id]
    }
    delete values.model
    const key = modelOpt?.id ?? 'model'
    values[key] = overrides.model
    explicitKeys.add(key)
  }

  if (overrides.effort) {
    explicitCategories.add('thought_level')
    const effortOpt =
      cached?.config.find((o) => o.category === 'thought_level') ??
      knownOptions.find((o) => o.category === 'thought_level')
    for (const opt of knownOptions) {
      if (opt.category === 'thought_level') delete values[opt.id]
    }
    delete values.thought_level
    delete values.effort
    delete values.reasoning_effort
    delete values.thinking
    const key = effortOpt?.id ?? 'thought_level'
    values[key] = overrides.effort
    explicitKeys.add(key)
  }

  const tier = typeof overrides.serviceTier === 'string' ? overrides.serviceTier.trim() : ''
  if (tier) {
    for (const opt of knownOptions) {
      if (isSpeedOption(opt)) delete values[opt.id]
    }
    for (const key of Object.keys(values)) {
      if (isSpeedOptionId(key)) delete values[key]
    }
    const noSpeed = modelHasNoSpeeds(cached?.noSpeeds, overrides.model)
    if (!noSpeed) {
      const speedOpt =
        (overrides.model ? cached?.speeds?.[overrides.model] : undefined) ??
        findSpeedOption(cached?.config)
      if (speedOpt) {
        const translated = translateSpeedValue(speedOpt, 'service-tier', tier)
        if (translated !== null) {
          values[speedOpt.id] = translated
          explicitKeys.add(speedOpt.id)
        }
      } else {
        values['service-tier'] = tier
        explicitKeys.add('service-tier')
      }
    }
  }

  return { values, explicitCategories, explicitKeys }
}
