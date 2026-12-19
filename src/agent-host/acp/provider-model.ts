import type { ConfigOption } from '@shared/thread'
import type { SessionOptions } from '../connection'
import { mergeConfig } from '../session-updates'

/** What a session on a model API reports when its harness will not run the model the launch names. */
export function providerModelRefusal(wanted: string, reason: string | null): string {
  const detail = reason ? `: ${reason}` : ''
  return `The harness did not take the model ${wanted}${detail}. The session was not started, so that no other model answers in its place.`
}

/** Whether a config option is a selectable ACP model option. */
export function isProviderModelOption(option: ConfigOption): boolean {
  return option.type === 'select' && (option.category === 'model' || option.id === 'model')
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
 * Aligns an opened/loaded/resumed/forked ACP session's model option with the model its provider
 * launch names (`acpModel`, and `GEMINI_MODEL` for Gemini CLI), including hidden tasks. A launch
 * that names `acpModel` fails closed when the harness omits a selectable model option, rejects the
 * switch, or stays on another model.
 */
export async function applyOpenedProviderModel(params: {
  sessionId: string
  config: ConfigOption[]
  options: SessionOptions
  gemini: boolean
  setModel: (optionId: string, model: string) => Promise<ConfigOption[]>
  log: (level: 'info' | 'warn' | 'error', message: string) => void
}): Promise<ConfigOption[]> {
  const target = providerModelTarget(params.options.providerLaunch, params.gemini)
  if (!target) return params.config
  const modelOption = params.config.find(isProviderModelOption)
  if (!modelOption) {
    if (target.required) {
      throw new Error(providerModelRefusal(target.wanted, null))
    }
    return params.config
  }
  if (modelOption.value === target.wanted) return params.config
  let merged: ConfigOption[]
  try {
    merged = mergeConfig(params.config, await params.setModel(modelOption.id, target.wanted))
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
