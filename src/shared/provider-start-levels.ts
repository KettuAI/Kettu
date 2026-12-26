// The effort levels a session starts with on a model provider's model, for the menus to show before
// there is one. Pi's follow from what its launch sets. OpenCode works its own out for a model whose
// provider lists none, so those are known once a session ran the model. Codex has levels of its own
// for the models it knows.

import {
  encodeProviderModelChoice,
  hasUsableEffortChoices,
  providerModelEffortLevels,
  resolveProviderRoute,
  type SelectConfigOption,
} from './agent-providers'
import { codexProviderLevels } from './codex-modes'
import { modelHasNoLevels } from './effort'
import { piProviderLevels } from './pi-levels'
import type { ModelProvider, ProviderModel, ProviderStatus } from './providers'
import type { ConfigOption, HarnessId, SessionProviderView } from './thread'

/** A provider as far as its models' levels depend on it. */
export type EffortProvider = Pick<ModelProvider, 'models'> &
  Partial<Pick<ModelProvider, 'endpoints' | 'authKind' | 'headers'>> & {
    status?: Pick<ProviderStatus, 'protocols'> | null
  }

/** Whether the provider lists levels for the model itself. */
export const hasOwnLevels = (model: Partial<ProviderModel> | null | undefined): boolean =>
  Boolean(model?.reasoningLevels?.length)

/** What OpenCode listed for a provider's model in an earlier session, kept by its encoded choice. */
export function listedByOpenCode(
  { providerId, model }: SessionProviderView,
  knownLevels: Readonly<Record<string, ConfigOption>> | undefined,
): SelectConfigOption | undefined {
  const known = knownLevels?.[encodeProviderModelChoice(providerId, model)]
  return hasUsableEffortChoices(known) ? known : undefined
}

/** The levels a session of the agent starts with on a provider's model, before there is one. */
export function providerStartLevels(
  harnessId: HarnessId,
  view: SessionProviderView,
  record: EffortProvider | undefined,
  knownLevels: Readonly<Record<string, ConfigOption>> | undefined,
): string[] {
  const model: Pick<ProviderModel, 'id'> & Partial<ProviderModel> = record?.models.find(
    (m) => m.id === view.model,
  ) ?? { id: view.model }
  if (model.reasoning !== false && !hasOwnLevels(model)) {
    if (harnessId === 'pi') {
      const { endpoints } = record ?? {}
      const route = endpoints && resolveProviderRoute('pi', { ...record, endpoints }, null, model)
      const protocol =
        route?.kind === 'direct'
          ? route.protocol
          : route?.kind === 'convert'
            ? route.agentProtocol
            : view.protocol
      return piProviderLevels(view.model, protocol)
    }
    const own = harnessId === 'codex' ? knownLevels?.[view.model] : undefined
    const listed = harnessId === 'opencode' ? listedByOpenCode(view, knownLevels) : own
    if (hasUsableEffortChoices(listed)) return listed.choices.map((choice) => choice.value)
  }
  const levels = providerModelEffortLevels(harnessId, model)
  return harnessId === 'codex'
    ? codexProviderLevels(levels, model, knownLevels?.[view.model])
    : levels
}

/**
 * Whether only a session can tell the levels of the provider's model: OpenCode works them out by
 * itself for a model whose provider lists none, and it has not run this one yet.
 */
export function providerLevelsUnknown(
  harnessId: HarnessId | null,
  view: SessionProviderView | null | undefined,
  record: EffortProvider | undefined,
  options: { levels: Record<string, ConfigOption>; noLevels?: string[] } | undefined,
): boolean {
  if (harnessId !== 'opencode' || !view) return false
  const model = record?.models.find((m) => m.id === view.model)
  return (
    model?.reasoning === undefined &&
    !hasOwnLevels(model) &&
    !listedByOpenCode(view, options?.levels) &&
    !modelHasNoLevels(options?.noLevels, encodeProviderModelChoice(view.providerId, view.model))
  )
}
