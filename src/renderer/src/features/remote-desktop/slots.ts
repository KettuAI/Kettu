// What Remote Desktop puts into the interface: its page, its action in Search, a row in Settings
// and its settings on the page of the native plugin that shares this computer's screen. All of it
// goes with that plugin, whichever it is; only the viewer is the app's own.

import { ComputerIcon } from '@hugeicons/core-free-icons'
import { sharesScreen } from '@shared/native-plugins'
import { lazyPart } from '@renderer/components/lazy-part'
import type { OwnSlots } from '@renderer/features/slots/own-types'
import { i18n } from '@renderer/lib/i18n'
import { openRemoteDesktopHub } from '@renderer/stores/view'
import { useRemoteDesktopAvailability } from './remote-desktop-availability'

// Drawn on pages of their own, whose code this list must not bring in.
const SettingsRow = lazyPart(() => import('./settings-row'))
const SettingsCard = lazyPart(() => import('./settings-card'))

const useAvailable = (): boolean => useRemoteDesktopAvailability().available

export const REMOTE_DESKTOP_SLOTS: OwnSlots = {
  'sidebar.page': [
    {
      key: 'remoteDesktop',
      icon: ComputerIcon,
      label: () => i18n.t('remoteDesktop:title'),
      open: () => openRemoteDesktopHub(),
      shows: (main) => main.kind === 'remote-desktop-hub' || main.kind === 'remote-desktop',
      useAvailable,
    },
  ],
  'search.action': [{ key: 'openRemoteDesktop', useAvailable }],
  'settings.row': [{ key: 'remote-desktop', section: 'remote', Row: SettingsRow }],
  'plugin.page': [{ key: 'remote-desktop', matches: sharesScreen, Card: SettingsCard }],
}
