// Helpers for deriving and resolving selectable model choices in the Bot editor.

import type { AgentOptions } from '@shared/agent-host'
import type { ConfigOption } from '@shared/thread'

export interface BotModelChoiceItem {
  value: string
  name: string
  modelId?: string
}

/**
 * Extracts selectable model choices from an agent's cached options, always storing the real
 * `choice.value` (including any provider/route prefix) while retaining `choice.modelId` for
 * legacy Bot matching. Skips deprecated (`older`) and duplicate alias (`shownAs`) entries.
 */
export function buildBotModelChoices(agentOptions: AgentOptions | undefined): BotModelChoiceItem[] {
  const modelOption = agentOptions?.config.find((opt) => opt.category === 'model')
  if (!modelOption?.choices) return []
  const seen = new Set<string>()
  const out: BotModelChoiceItem[] = []
  for (const choice of modelOption.choices) {
    if (choice.older || choice.shownAs) continue
    const val = choice.value
    if (!val || seen.has(val)) continue
    seen.add(val)
    out.push({
      value: val,
      name: choice.name,
      ...(choice.modelId ? { modelId: choice.modelId } : {}),
    })
  }
  return out
}

/**
 * Resolves a Bot's saved `model` string to a visible dropdown choice:
 * 1. Exact `choice.value` match against visible choices.
 * 2. Alias match via `shownAs` from the raw model option (e.g. Claude Code `default` -> `opus`).
 * 3. Legacy bare `choice.modelId` match ONLY when unambiguous (exactly one matching choice).
 *    When multiple routes/providers share the same bare `modelId`, returns `undefined` so the UI
 *    does not guess a route silently.
 */
export function resolveBotModelChoice(
  agentOptions: AgentOptions | undefined,
  choices: readonly BotModelChoiceItem[],
  savedModel: string,
): BotModelChoiceItem | undefined {
  const trimmed = savedModel.trim()
  if (!trimmed) return undefined
  const direct = choices.find((choice) => choice.value === trimmed)
  if (direct) return direct

  const modelOption: ConfigOption | undefined = agentOptions?.config.find(
    (opt) => opt.category === 'model',
  )
  const rawMatch = modelOption?.choices?.find((choice) => choice.value === trimmed)
  if (rawMatch?.shownAs) {
    const shown = choices.find((choice) => choice.value === rawMatch.shownAs)
    if (shown) return shown
  }

  const byModelId = choices.filter((choice) => choice.modelId === trimmed)
  if (byModelId.length === 1) return byModelId[0]
  return undefined
}
