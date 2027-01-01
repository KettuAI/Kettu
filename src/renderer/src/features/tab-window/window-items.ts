import { useEffect } from 'react'
import {
  Cancel01Icon,
  MessageAdd01Icon,
  Message01Icon,
  PictureInPictureExitIcon,
  PinIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { tabWindowKey } from '@shared/tab-window'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import { formatShortcut } from '@renderer/lib/platform'
import { ownTab } from '@renderer/lib/window-role'
import { useSessionsStore } from '@renderer/stores/sessions'
import { composeInSession } from '@renderer/stores/tab-session'
import {
  pinOwnTabWindow,
  useOwnTabWindow,
  useTabTitle,
  useTabWindows,
} from '@renderer/stores/tab-windows'

// What the window of a tab does as a window, whichever kind of tab it shows.

/** Names the window after its tab, for the system's list of windows. */
export function useWindowName(name: string): void {
  useEffect(() => useTabTitle.setState(name), [name])
}

/** Takes the tab back to where it came from, which closes its window. */
export function putBack(): void {
  const { own } = useTabWindows.getState()
  if (own) window.kettu.tabWindows?.putBack(tabWindowKey(own))
}

/** The tab's session, or null for an artifact that was open in the main area. */
export function useTabSession() {
  const sessionId = ownTab()?.sessionId ?? null
  return useSessionsStore((s) => (sessionId === null ? null : (s.byId[sessionId] ?? null)))
}

/** Show session, and for a terminal or a page a mention of it in that session's composer. */
export function useSessionItems(): MenuItem[] {
  const { t } = useTranslation('shell')
  return [
    {
      label: t('tabWindow.showSession'),
      icon: Message01Icon,
      onSelect: () => window.kettu.tabWindows?.showSession(),
    },
    {
      label: t('surfaces.reference'),
      icon: MessageAdd01Icon,
      onSelect: () => void composeInSession(null),
    },
  ]
}

/** What every tab's window does as a window: back where it came from, pinned, closed. */
export function useWindowItems(): MenuItem[] {
  const { t } = useTranslation('shell')
  const pinned = useOwnTabWindow()?.pinned === true
  return [
    {
      label: t('tabWindow.putBack'),
      icon: PictureInPictureExitIcon,
      divider: true,
      onSelect: putBack,
    },
    {
      label: t('tabWindow.pin'),
      icon: PinIcon,
      checked: pinned || undefined,
      onSelect: pinOwnTabWindow,
    },
    {
      label: t('tabWindow.close'),
      icon: Cancel01Icon,
      shortcut: formatShortcut('Mod+W'),
      onSelect: () => window.kettu.app.closeWindow(),
    },
  ]
}
