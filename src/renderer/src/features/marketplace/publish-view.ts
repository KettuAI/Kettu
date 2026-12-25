// Which part of Publish shows: the works, the feedback on them or their tips, and of which work.
// Kept while the app runs, so going back from a piece of feedback finds the list as it was.

import { create } from 'zustand'
import { openMarketplace } from '@renderer/stores/view'

export type PublishTab = 'works' | 'talk' | 'tips'

interface PublishView {
  tab: PublishTab
  /** The one work whose feedback or tips show; null for all of them. */
  of: string | null
}

export const usePublishView = create<PublishView>()(() => ({ tab: 'works', of: null }))

/** Switches the tab; the lists show every work again. */
export function showPublishTab(tab: PublishTab): void {
  usePublishView.setState({ tab, of: null })
}

/** Opens Publish on a tab, about one work or all of them. */
export function openPublishOn(tab: PublishTab, of: string | null = null): void {
  usePublishView.setState({ tab, of })
  openMarketplace({ tab: 'published' })
}
