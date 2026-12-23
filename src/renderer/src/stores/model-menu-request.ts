// Asks the New session screen to open its model menu, as after adding a provider in Settings.

import { create } from 'zustand'
import { openNewSession } from './view'

export const useModelMenuRequest = create<{ asked: boolean }>()(() => ({ asked: false }))

export function openModelMenu(): void {
  openNewSession(null, null)
  useModelMenuRequest.setState({ asked: true })
}

/** Whether the menu was asked for; the first one to call it answers. */
export function takeModelMenuRequest(): boolean {
  if (!useModelMenuRequest.getState().asked) return false
  useModelMenuRequest.setState({ asked: false })
  return true
}
