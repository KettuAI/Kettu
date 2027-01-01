// What Remote Desktop puts into the interface when it can be used: its page and its action in
// Search. Its settings are on Settings' Remote access page.

import { ComputerIcon } from '@hugeicons/core-free-icons'
import type { OwnSlots } from '@renderer/features/slots/own-types'
import { i18n } from '@renderer/lib/i18n'
import { openRemoteDesktopHub } from '@renderer/stores/view'
import { useRemoteDesktopAvailability } from './remote-desktop-availability'

const useAvailable = (): boolean => useRemoteDesktopAvailability().available

export const REMOTE_DESKTOP_SLOTS: OwnSlots = {
  'sidebar.page': [
    {
      key: 'remoteDesktop',
      icon: ComputerIcon,
      label: () => i18n.t('remoteDesktop:title'),
      open: () => openRemoteDesktopHub(),
      part: 'remote-desktop-hub',
      shows: (main) => main.kind === 'remote-desktop-hub' || main.kind === 'remote-desktop',
      useAvailable,
    },
  ],
  'search.action': [{ key: 'openRemoteDesktop', useAvailable }],
}
