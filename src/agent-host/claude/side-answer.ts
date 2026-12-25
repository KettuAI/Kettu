// Override application and resolved-model selection for hidden Claude Code side questions.

import { carriedLevel } from '@shared/effort'
import type { ConfigOption } from '@shared/thread'
import type { ModelTokens, SideQuestionOverrides } from '../connection'
import { activeConfigModel, providerLaunchModel } from '../side-chat'
import { OPTION_IDS, resolveListedModel } from './config'
import type { ModelInfo } from './sdk'

export interface ClaudeAnswerSession {
  readonly id: string
  readonly config: readonly ConfigOption[]
  readonly models: readonly ModelInfo[]
}

/** Applies model, effort, and fast overrides to a hidden Claude Code side-question session. */
export async function applyClaudeAnswerOverrides(
  session: ClaudeAnswerSession,
  options: SideQuestionOverrides,
  signal: AbortSignal,
  applyOption: (optionId: string, value: string | boolean) => Promise<void>,
  logWarn: (message: string) => void,
): Promise<void> {
  const wantedModel =
    typeof options.model === 'string' && options.model.trim() !== '' ? options.model : null
  if (wantedModel !== null) {
    const modelOption = session.config.find((o) => o.category === 'model' && o.type === 'select')
    const resolvedModel = modelOption?.choices?.some((choice) => choice.value === wantedModel)
      ? wantedModel
      : (resolveListedModel(session.models, wantedModel, { allowDefault: true })?.value ?? null)
    if (
      modelOption &&
      resolvedModel !== null &&
      resolvedModel !== modelOption.value &&
      modelOption.choices?.some((choice) => choice.value === resolvedModel)
    ) {
      await applyOption(OPTION_IDS.model, resolvedModel)
    }
  }
  signal.throwIfAborted()
  const wantedEffort =
    typeof options.effort === 'string' && options.effort.trim() !== '' ? options.effort : null
  if (wantedEffort !== null) {
    const effortOption = session.config.find(
      (o) => o.category === 'thought_level' && o.type === 'select',
    )
    if (effortOption) {
      const target = effortOption.choices?.some((choice) => choice.value === wantedEffort)
        ? wantedEffort
        : carriedLevel(effortOption, wantedEffort)
      if (target !== null && target !== effortOption.value) {
        try {
          await applyOption(OPTION_IDS.effort, target)
        } catch (error) {
          if (signal.aborted) throw error
          logWarn(
            `Could not set thinking effort on hidden Claude question ${session.id} to ${target}: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }
  }
  signal.throwIfAborted()
  if (typeof options.fast === 'boolean') {
    const fastOption = session.config.find((o) => o.id === OPTION_IDS.fast && o.type === 'boolean')
    if (fastOption && fastOption.value !== options.fast) {
      try {
        await applyOption(OPTION_IDS.fast, options.fast)
      } catch (error) {
        if (signal.aborted) throw error
        logWarn(
          `Could not set fast mode on hidden Claude question ${session.id} to ${String(options.fast)}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }
}

/** Resolves the concrete model that produced a hidden Claude Code side-question answer. */
export function resolvedClaudeAnswerModel(
  models: readonly ModelTokens[],
  config: readonly ConfigOption[],
  options?: SideQuestionOverrides,
): string | null {
  return (
    models[0]?.model ??
    activeConfigModel(config) ??
    options?.model ??
    providerLaunchModel(options?.providerLaunch)
  )
}
