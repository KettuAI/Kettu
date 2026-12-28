// Everything Kettu itself puts into slots, in one list for each.

import { useHasInboxMessages } from '@renderer/features/inbox/senders-model'
import { KETTU_PAGES } from '@renderer/features/sidebar/own-pages'
import { REMOTE_DESKTOP_SLOTS } from '@renderer/features/remote-desktop/slots'
import type { SearchAction } from '@renderer/features/search/search-model'
import type { OwnSlots } from './own-types'

export const OWN_SLOTS: OwnSlots = {
  'sidebar.page': [...KETTU_PAGES, ...REMOTE_DESKTOP_SLOTS['sidebar.page']],
  'search.action': [
    { key: 'openOverview', useAvailable: useHasInboxMessages },
    ...REMOTE_DESKTOP_SLOTS['search.action'],
  ],
}

/** The keys of the entries that are there now. The lists never change, nor does the hooks' order. */
function useThere<K extends string>(
  entries: readonly { key: K; useAvailable?: () => boolean }[],
): ReadonlySet<K> {
  const there = new Set<K>()
  for (const { key, useAvailable } of entries) {
    // eslint-disable-next-line react-hooks/rules-of-hooks -- the lists are constants
    if (useAvailable?.() ?? true) there.add(key)
  }
  return there
}

export function useOwnPages(): OwnSlots['sidebar.page'] {
  const there = useThere(OWN_SLOTS['sidebar.page'])
  return OWN_SLOTS['sidebar.page'].filter((page) => there.has(page.key))
}

/** The actions of Search that are not there now. */
export function useMissingSearchActions(): readonly SearchAction[] {
  const there = useThere(OWN_SLOTS['search.action'])
  return OWN_SLOTS['search.action'].map(({ key }) => key).filter((key) => !there.has(key))
}
