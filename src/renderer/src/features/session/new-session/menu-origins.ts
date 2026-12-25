// Where the models of the composer's agent menu come from, and which headings its lists get.

import type { AgentAccount } from '@shared/agent-host'
import { decodeProviderModelChoice } from '@shared/agent-providers'
import type { ConfigOption } from '@shared/thread'
import {
  listedOrigins,
  type BoundSource,
  type ListedOrigin,
} from '@renderer/features/agents/model-origins'
import { modelLists, type ModelLists } from '@renderer/features/session/composer/model-list'
import { isMoreKey, parseItemKey } from './start-options'

/** Where each model an agent offers in the menu comes from, by its choice value. */
export function menuOrigins(from: {
  config: readonly ConfigOption[] | undefined
  account: AgentAccount | null | undefined
  ownName: string
  bound: readonly BoundSource[] | undefined
}): Map<string, ListedOrigin> {
  const model = from.config?.find((option) => option.category === 'model')
  const own =
    model?.type === 'select'
      ? (model.choices ?? []).filter((c) => decodeProviderModelChoice(c.value) === null)
      : []
  return listedOrigins({
    lists: own.length > 0 ? modelLists(own, undefined) : null,
    account: from.account,
    ownName: from.ownName,
    ...(from.bound ? { bound: from.bound } : {}),
  })
}

/**
 * Which rows of an agent's list stand below a heading with their source, and which start one. The
 * main models of an agent signed in to several providers stay in one list, each naming its own.
 */
export function placesUnderHeadings(
  items: readonly string[],
  origins: ReadonlyMap<string, ListedOrigin> | undefined,
  official: ModelLists | null,
): Map<string, { headed: boolean; heading?: string }> {
  const several = new Set([...(origins?.values() ?? [])].map((one) => one.sourceId)).size > 1
  const places = new Map<string, { headed: boolean; heading?: string }>()
  let more = false
  let above: string | null = null
  for (const key of items) {
    if (isMoreKey(key)) {
      more = true
      if (official?.several) above = null
      continue
    }
    const { model } = parseItemKey(key)
    const origin = model === null ? undefined : origins?.get(model)
    const mixed = !!official?.several && !more && decodeProviderModelChoice(model ?? '') === null
    const headed = several && !!origin?.source && !mixed
    places.set(key, {
      headed,
      ...(headed && above !== origin.sourceId ? { heading: origin.source } : {}),
    })
    above = headed ? origin.sourceId : null
  }
  return places
}
