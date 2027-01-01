// What Kettu itself puts into slots. `sidebar.page` is the same slot plugins add their pages to; a
// part that is not always there, such as Remote Desktop, also fills the other below, so the places
// that show it do not know which part it is.

import type { IconSvgElement } from '@hugeicons/react'
import type { OwnSidebarPage } from '@shared/settings'
import type { SearchAction } from '@renderer/features/search/search-model'
import type { PartName } from '@renderer/features/shell/parts'
import type { MainView } from '@renderer/stores/view'

export interface OwnPage {
  key: OwnSidebarPage
  icon: IconSvgElement
  label: () => string
  open: () => void
  /** What `open` needs the code of. */
  part: PartName
  /** Whether the main area shows it. */
  shows: (main: MainView) => boolean
  /** A hook that tells whether the page is there; one without it always is. */
  useAvailable?: () => boolean
}

export interface OwnSlots {
  'sidebar.page': readonly OwnPage[]
  /** Actions of Search that are not always there. */
  'search.action': readonly { key: SearchAction; useAvailable: () => boolean }[]
}
