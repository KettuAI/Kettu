import type { ConfigOption } from '@shared/thread'
import type { SessionOptions, SessionTarget } from '../connection'
import { mergeConfig } from '../session-updates'
import type { DroidSessionConfig } from './droid-config'

/** Effort suffixes `agy acp` groups under a base model ID with a separate `thought_level` option. */
const AGY_GROUPED_EFFORT_SUFFIXES: ReadonlySet<string> = new Set([
  'none',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])

/** What a session on a model API reports when its harness will not run the model the launch names. */
export function providerModelRefusal(wanted: string, reason: string | null): string {
  const detail = reason ? `: ${reason}` : ''
  return `The harness did not take the model ${wanted}${detail}. The session was not started, so that no other model answers in its place.`
}

/** Whether a config option is a selectable ACP model option. */
export function isProviderModelOption(option: ConfigOption): boolean {
  return option.type === 'select' && (option.category === 'model' || option.id === 'model')
}

/** Whether a config option is a selectable ACP `thought_level` option. */
function isProviderThoughtLevelOption(option: ConfigOption): boolean {
  return (
    option.type === 'select' &&
    (option.category === 'thought_level' || option.id === 'thought_level')
  )
}

export interface ProviderModelTarget {
  wanted: string
  required: boolean
}

/** Resolves the model a provider launch asks the ACP session to run on, and whether it is required. */
export function providerModelTarget(
  launch: SessionOptions['providerLaunch'],
  gemini: boolean,
): ProviderModelTarget | null {
  const required = launch?.acpModel?.trim()
  if (required) return { wanted: required, required: true }
  const geminiModel = gemini ? launch?.env.GEMINI_MODEL?.trim() : undefined
  if (geminiModel) return { wanted: geminiModel, required: false }
  return null
}

/**
 * Matches a requested effort-suffixed model ID (such as `omnigravity/gemini-4-neon-high`) against
 * an `agy acp` model option that grouped the suffixed gateway models under a base model ID
 * (such as `omnigravity/gemini-4-neon`). Only matches when ACP already offers that exact base ID.
 */
function resolveGroupedAgyTarget(
  wanted: string,
  modelOption: ConfigOption,
): { baseModel: string; effort: string } | null {
  const choices = modelOption.choices
  if (!choices || choices.length === 0) return null
  if (choices.some((choice) => choice.value === wanted)) return null
  let matched: { baseModel: string; effort: string } | null = null
  for (const choice of choices) {
    const base = choice.value
    if (!base || !wanted.startsWith(`${base}-`)) continue
    const effort = wanted.slice(base.length + 1)
    if (!AGY_GROUPED_EFFORT_SUFFIXES.has(effort)) continue
    if (!matched || base.length > matched.baseModel.length) {
      matched = { baseModel: base, effort }
    }
  }
  return matched
}

/**
 * Aligns an opened/loaded/resumed/forked ACP session's model option with the model its provider
 * launch names (`acpModel`, and `GEMINI_MODEL` for Gemini CLI), including hidden tasks. A launch
 * that names `acpModel` fails closed when the harness omits a selectable model option, rejects the
 * switch, or stays on another model.
 *
 * When `agy acp` groups provider-listed effort-suffixed model IDs under a base model with
 * `thought_level`, maps the requested suffixed ID only to an ACP-confirmed base model plus its
 * post-switch confirmed `thought_level`, failing closed if either cannot be verified.
 */
export async function applyOpenedProviderModel(params: {
  sessionId: string
  config: ConfigOption[]
  options: SessionOptions
  gemini: boolean
  agy?: boolean
  droid?: DroidSessionConfig
  getTarget?: () => SessionTarget | undefined
  isBusy?: () => boolean
  setModel: (
    optionId: string,
    model: string,
    currentConfig?: ConfigOption[],
  ) => Promise<ConfigOption[]>
  log: (level: 'info' | 'warn' | 'error', message: string) => void
}): Promise<ConfigOption[]> {
  const baseConfig = params.droid
    ? await params.droid.onSessionOpened(
        params.sessionId,
        params.config,
        params.options,
        params.setModel,
        params.getTarget,
        params.isBusy,
      )
    : params.config
  const target = providerModelTarget(params.options.providerLaunch, params.gemini)
  if (!target) return baseConfig
  const modelOption = baseConfig.find(isProviderModelOption)
  if (!modelOption) {
    if (target.required) {
      throw new Error(providerModelRefusal(target.wanted, null))
    }
    return baseConfig
  }
  if (modelOption.value === target.wanted) return baseConfig

  const isAgy =
    params.agy === true ||
    Boolean(params.options.providerLaunch?.env.AGY_LLM_GATEWAY_MODELS?.trim())
  const grouped = isAgy ? resolveGroupedAgyTarget(target.wanted, modelOption) : null
  if (grouped) {
    let current = baseConfig
    if (modelOption.value !== grouped.baseModel) {
      try {
        current = mergeConfig(
          current,
          await params.setModel(modelOption.id, grouped.baseModel, current),
        )
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        params.log(
          'warn',
          `Session ${params.sessionId} did not accept grouped ACP base model ${grouped.baseModel} for ${target.wanted}: ${detail}`,
        )
        if (target.required) {
          throw new Error(providerModelRefusal(target.wanted, detail), { cause: error })
        }
        return params.config
      }
      if (current.find(isProviderModelOption)?.value !== grouped.baseModel) {
        if (target.required) {
          throw new Error(providerModelRefusal(target.wanted, null))
        }
        return params.config
      }
    }
    const thoughtOption = current.find(isProviderThoughtLevelOption)
    const offersEffort = Boolean(
      thoughtOption?.choices?.some((choice) => choice.value === grouped.effort),
    )
    if (!thoughtOption || !offersEffort) {
      const detail = `thought_level ${grouped.effort} is not offered for ${grouped.baseModel}`
      params.log('warn', `Session ${params.sessionId} cannot map ${target.wanted}: ${detail}`)
      if (target.required) {
        throw new Error(providerModelRefusal(target.wanted, detail))
      }
      return params.config
    }
    if (thoughtOption.value !== grouped.effort) {
      try {
        current = mergeConfig(
          current,
          await params.setModel(thoughtOption.id, grouped.effort, current),
        )
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        params.log(
          'warn',
          `Session ${params.sessionId} did not accept thought_level ${grouped.effort} for ${target.wanted}: ${detail}`,
        )
        if (target.required) {
          throw new Error(providerModelRefusal(target.wanted, detail), { cause: error })
        }
        return params.config
      }
    }
    const confirmedModel = current.find(isProviderModelOption)?.value
    const confirmedEffort = current.find(isProviderThoughtLevelOption)?.value
    if (confirmedModel !== grouped.baseModel || confirmedEffort !== grouped.effort) {
      if (target.required) {
        throw new Error(providerModelRefusal(target.wanted, null))
      }
      return params.config
    }
    return current
  }

  let merged: ConfigOption[]
  try {
    merged = mergeConfig(
      params.config,
      await params.setModel(modelOption.id, target.wanted, params.config),
    )
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    params.log(
      'warn',
      `Session ${params.sessionId} did not accept ACP model ${target.wanted}: ${detail}`,
    )
    if (target.required) {
      throw new Error(providerModelRefusal(target.wanted, detail), { cause: error })
    }
    return params.config
  }
  if (target.required && merged.find(isProviderModelOption)?.value !== target.wanted) {
    throw new Error(providerModelRefusal(target.wanted, null))
  }
  return merged
}
