// Ultra and Persistent are modes of Codex itself: it sends the model another level for them, so the
// levels a provider lists for its API end below them.

import { isFieldEdited } from './model-edits'
import type { ProviderModel } from './providers'
import type { ConfigOption } from './thread'

const CODEX_MODES = ['ultra', 'persistent']

/** Whether the levels of `model` are the provider's list, and not what the user set. */
export function hasListedLevels(model: Partial<ProviderModel> | null | undefined): boolean {
  return Boolean(model?.reasoningLevels?.length) && !isFieldEdited(model!, 'reasoning')
}

/** `listed` with the modes among `own`, Codex's levels for the model. They stand above `max`. */
export function withCodexModes(listed: readonly string[], own: readonly string[]): string[] {
  if (!listed.includes('max')) return [...listed]
  return [...listed, ...CODEX_MODES.filter((mode) => own.includes(mode) && !listed.includes(mode))]
}

/** `levels` of a provider's model as a Codex session offers them; `own` is Codex's option for it. */
export function codexProviderLevels(
  levels: readonly string[],
  model: Partial<ProviderModel> | null | undefined,
  own: ConfigOption | undefined,
): string[] {
  if (!hasListedLevels(model)) return [...levels]
  return withCodexModes(levels, own?.choices?.map((choice) => choice.value) ?? [])
}
