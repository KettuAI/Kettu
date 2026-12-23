// Asks Settings to look for a provider that has a model, as from the model menu's search.

import { create } from 'zustand'

export const useProviderSearchRequest = create<{ query: string | null }>()(() => ({ query: null }))

export function askForProviderWith(query: string): void {
  useProviderSearchRequest.setState({ query })
}

export function clearProviderSearchRequest(): void {
  if (useProviderSearchRequest.getState().query === null) return
  useProviderSearchRequest.setState({ query: null })
}
