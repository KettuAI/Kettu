// Remote Desktop's rows on Settings' Remote access page, as the settings catalog lists them.

import { REMOTE_DESKTOP_QUALITIES, type RemoteDesktopQuality } from './remote-desktop'
import type { CatalogContext, CatalogEntry, SettingOption } from './settings-catalog'

const base = {
  section: 'remote',
  group: 'remote.remoteDesktop.group',
  part: 'desktop',
} as const

/** Only a Mac or a Windows computer can be controlled. */
const sharesScreen = (ctx: CatalogContext): boolean =>
  ctx.desktop && (ctx.platform === 'darwin' || ctx.platform === 'win32')
const onMac = (ctx: CatalogContext): boolean => ctx.desktop && ctx.platform === 'darwin'

function words(key: string): Pick<CatalogEntry, 'name' | 'description' | 'keywords'> {
  const at = `remote.remoteDesktop.${key}`
  return { name: `${at}.name`, description: `${at}.description`, keywords: `${at}.keywords` }
}

/** `onOff` is the catalog's words for a switch. */
export const remoteDesktopEntries = (onOff: readonly SettingOption[]) =>
  ({
    'remote.remote-desktop': {
      ...base,
      row: 'remote-desktop',
      name: 'remote.remoteDesktop.name',
      description: 'remote.remoteDesktop.description',
      keywords: 'remote.remoteDesktop.keywords',
      // Only the user turns it on, at the computer itself.
      kind: 'info',
      get: (file) => file.remoteDesktop.enabled,
      on: sharesScreen,
    },
    'remote.remote-desktop-screen-recording': {
      ...base,
      ...words('screenRecording'),
      row: 'remote-desktop-screen-recording',
      kind: 'action',
      on: onMac,
    },
    'remote.remote-desktop-accessibility': {
      ...base,
      ...words('accessibility'),
      row: 'remote-desktop-accessibility',
      kind: 'action',
      on: onMac,
    },
    'remote.remote-desktop-quality': {
      ...base,
      ...words('quality'),
      row: 'remote-desktop-quality',
      kind: 'choice',
      access: 'change',
      plugins: 'closed',
      on: sharesScreen,
      options: REMOTE_DESKTOP_QUALITIES.map((value) => ({
        value,
        label: { key: `remote.remoteDesktop.quality.${value}` },
      })),
      get: (file) => file.remoteDesktop.defaultQuality,
      patch: (value) => ({ remoteDesktop: { defaultQuality: value as RemoteDesktopQuality } }),
    },
    'remote.remote-desktop-lock': {
      ...base,
      ...words('lock'),
      row: 'remote-desktop-lock',
      kind: 'switch',
      options: onOff,
      // Off leaves the computer open to whoever sits at it once a session ends.
      access: 'ask',
      plugins: 'closed',
      on: sharesScreen,
      get: (file) => file.remoteDesktop.autoLockOnDisconnect,
      patch: (value) => ({ remoteDesktop: { autoLockOnDisconnect: value === true } }),
    },
    'remote.remote-desktop-clipboard': {
      ...base,
      ...words('clipboard'),
      row: 'remote-desktop-clipboard',
      kind: 'switch',
      options: onOff,
      access: 'change',
      plugins: 'closed',
      on: sharesScreen,
      get: (file) => file.remoteDesktop.shareClipboard,
      patch: (value) => ({ remoteDesktop: { shareClipboard: value === true } }),
    },
    'remote.remote-desktop-modifiers': {
      ...base,
      ...words('modifiers'),
      row: 'remote-desktop-modifiers',
      kind: 'switch',
      options: onOff,
      access: 'change',
      plugins: 'closed',
      on: sharesScreen,
      get: (file) => file.remoteDesktop.smartModifierMap,
      patch: (value) => ({ remoteDesktop: { smartModifierMap: value === true } }),
    },
  }) as const satisfies Record<string, CatalogEntry>
