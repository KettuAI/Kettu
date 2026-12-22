// What a provider's model list says beside each name, one choice for every provider. Off unless
// chosen: pointing at a model tells all of it.

import { create } from 'zustand'
import { readJson, writeJson } from '@renderer/lib/storage'

export interface ProviderModelFacts {
  price: boolean
  context: boolean
}

const KEY = 'kettu.providers.model-facts'

function stored(): ProviderModelFacts {
  const raw = readJson<Partial<ProviderModelFacts> | null>(KEY, null)
  return { price: raw?.price === true, context: raw?.context === true }
}

export const useProviderModelFacts = create<ProviderModelFacts>()(stored)

export function showProviderModelFact(fact: keyof ProviderModelFacts, shown: boolean): void {
  useProviderModelFacts.setState({ [fact]: shown })
  const { price, context } = useProviderModelFacts.getState()
  writeJson(KEY, { price, context })
}
