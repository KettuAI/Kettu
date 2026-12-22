// What Kettu itself puts into slots. `sidebar.page` is the same slot plugins add their pages to; a
// part that ships with the app but is not always there, such as Remote Desktop, also fills the
// others below, so the places that show it do not know which part it is.

import type { ComponentType } from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import type { OwnSidebarPage } from '@shared/settings'
import type { NativePluginRecord } from '@shared/native-plugins'
import type { SearchAction } from '@renderer/features/search/search-model'
import type { MainView } from '@renderer/stores/view'

export interface OwnPage {
  key: OwnSidebarPage
  icon: IconSvgElement
  label: () => string
  open: () => void
  /** Whether the main area shows it. */
  shows: (main: MainView) => boolean
  /** A hook that tells whether the page is there; one without it always is. */
  useAvailable?: () => boolean
}

export interface OwnSlots {
  'sidebar.page': readonly OwnPage[]
  /** Actions of Search that are not always there. */
  'search.action': readonly { key: SearchAction; useAvailable: () => boolean }[]
  /** Rows at the end of a group of Settings, which say how a part stands. */
  'settings.row': readonly { key: string; section: 'remote'; Row: ComponentType }[]
  /** Cards on the page of the native plugin a part comes with. */
  'plugin.page': readonly {
    key: string
    matches: (plugin: NativePluginRecord) => boolean
    Card: ComponentType<{ installed: boolean }>
  }[]
}
