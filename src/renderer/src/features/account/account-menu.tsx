import {
  Book02Icon,
  HelpCircleIcon,
  KeyboardIcon,
  Login01Icon,
  Logout01Icon,
  News01Icon,
  Settings01Icon,
  SquareLock02Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { RELEASES_URL, resolveUpdateStatusReleaseNotesTarget } from '@shared/updates'
import { Icon } from '@renderer/components/affect/app-shell'
import { ProfileMenu, type ProfileMenuItem } from '@renderer/components/affect/profile-menu'
import { connectionText } from '@renderer/features/settings/host-text'
import { useCloudOff } from '@renderer/lib/cloud'
import { formatShortcut, isHosted, isWeb } from '@renderer/lib/platform'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { useAppInfo } from '@renderer/lib/use-app-info'
import { useClock } from '@renderer/lib/use-now'
import { cancelSignIn, signIn, signOut, useAccountStore } from '@renderer/stores/account'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { useSettingsStore } from '@renderer/stores/settings'
import { openReleaseNotes, useUpdatesStore } from '@renderer/stores/updates'
import { openSettings, showShortcuts } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import { triggerWebLock, useWebLockStore } from '@renderer/stores/web-lock'
import { systemName, type Identity } from './model'
import { useMenuClose } from './menu-close'
import { useThisComputerName } from './use-account'
import { useStarMenuItem } from '@renderer/features/github-star/use-star'

const DOCS_URL = 'https://github.com/KettuAI/Kettu#readme'

/** An http(s) page in the system browser, as the app opens every outside link. */
function openPage(url: string): void {
  window.open(url, '_blank', 'noreferrer')
}

/**
 * The account menu on affectUI's Profile Menu, opened from the account row: who you are, which
 * edits the profile, adding a host, then color mode, Settings, Help on a second card, and signing
 * in or out. The hosts are the switcher's at the sidebar's top; the plan limits the ring's.
 */
export function AccountMenu({ identity, close }: { identity: Identity; close: () => void }) {
  const { t } = useTranslation('sidebar')
  const { t: ts } = useTranslation('settings')
  const status = useAccountStore((s) => s.status)
  const webLockEnabled = useWebLockStore((s) => s.enabled)
  const hidden = useSettingsStore((s) => s.settings.privacy.hideAccount)
  const cloudOff = useCloudOff()
  const selfName = useThisComputerName()
  // The served web client signs in to no account: the card names the host it shows, as the row does.
  const plain = isWeb && !isHosted
  const webHost = useWebHostStore((s) => s.host)
  const connection = useClock((now) => (webHost ? connectionText(ts, webHost, now) : ''))
  const info = useAppInfo()
  const help = useHelpItems(close)
  useOverlayPresence(true, { dismissible: true })
  useMenuClose(close)

  const then = (run: () => void) => () => {
    close()
    run()
  }
  const manageUrl = status?.state === 'signed-in' ? status.manageUrl : null
  // The header edits the profile; not while signed out, self-hosted or with the account hidden.
  const editProfile =
    manageUrl && !cloudOff && !hidden ? then(() => openPage(manageUrl)) : undefined
  const account: ProfileMenuItem[] =
    plain || cloudOff || !status
      ? []
      : status.state === 'signed-in'
        ? [
            {
              id: 'sign-out',
              label: t(isHosted ? 'account.signOutHosted' : 'account.signOut'),
              icon: <MenuIcon icon={Logout01Icon} />,
              divider: true,
              onSelect: then(() => void signOut()),
            },
          ]
        : [
            {
              id: 'sign-in',
              label:
                status.state === 'signing-in' ? t('account.cancelSignIn') : t('account.signIn'),
              icon: <MenuIcon icon={Login01Icon} />,
              divider: true,
              onSelect: then(
                () => void (status.state === 'signing-in' ? cancelSignIn() : signIn()),
              ),
            },
          ]

  const lockItems: ProfileMenuItem[] =
    isWeb && webLockEnabled
      ? [
          {
            id: 'web-lock',
            label: t('account.lockWeb'),
            icon: <MenuIcon icon={SquareLock02Icon} />,
            shortcut: formatShortcut('Mod+Shift+L'),
            divider: true,
            onSelect: then(() => triggerWebLock()),
          },
        ]
      : []

  const settingsShortcut = useFormattedShortcut('settings')
  const items: ProfileMenuItem[] = [
    {
      id: 'settings',
      label: t('account.settings'),
      icon: <MenuIcon icon={Settings01Icon} />,
      shortcut: settingsShortcut,
      onSelect: then(() => openSettings()),
    },
    {
      id: 'help',
      label: t('account.help'),
      icon: <MenuIcon icon={HelpCircleIcon} />,
      submenu: help,
    },
    ...lockItems,
    ...account,
  ]

  const email = identity.email
    ? hidden
      ? '•'.repeat(8)
      : identity.email
    : status?.state === 'signing-in'
      ? t('account.signingIn')
      : t('account.signedOutLine')

  // Self-hosted, the card names this computer and its system in place of the account.
  const selfHosted = info
    ? t('account.selfHostedLine', { system: systemName(info.system) })
    : t('account.selfHosted')

  return (
    <div role="presentation" className="kettu-account">
      <ProfileMenu
        className="kettu-account__card"
        name={
          plain || cloudOff
            ? selfName
            : !identity.name
              ? t('account.signedOut')
              : hidden
                ? '•'.repeat(8)
                : identity.name
        }
        email={plain ? connection : cloudOff ? selfHosted : email}
        avatar={<Avatar identity={identity} hidden={hidden} />}
        items={items}
        labels={{ menu: t('account.menuLabel') }}
        onUser={editProfile}
        userLabel={t('account.editProfile')}
      />
    </div>
  )
}

function MenuIcon({ icon }: { icon: Parameters<typeof Icon>[0]['icon'] }) {
  return <Icon icon={icon} size={16} />
}

/** The account's picture or initial, or a person while signed out or hidden. */
function Avatar({ identity, hidden }: { identity: Identity; hidden: boolean }) {
  if (identity.avatar && !hidden) return <img src={identity.avatar} alt="" draggable={false} />
  return (
    <span className="kettu-account__avatar">
      {identity.initial && !hidden ? identity.initial : <Icon icon={UserIcon} size={18} />}
    </span>
  )
}

/** Help's card: the keyboard shortcuts, what's new, the docs, and the version and computer. */
function useHelpItems(close: () => void): ProfileMenuItem[] {
  const { t } = useTranslation('sidebar')
  const status = useUpdatesStore((s) => s.status)
  const info = useAppInfo()
  const name = useThisComputerName()
  const state = status?.state
  const latest = state && 'version' in state ? state.version : (status?.current ?? null)
  const star = useStarMenuItem()
  const showShortcutsKey = useFormattedShortcut('showShortcuts')
  return [
    {
      id: 'shortcuts',
      label: t('account.shortcuts'),
      icon: <MenuIcon icon={KeyboardIcon} />,
      shortcut: showShortcutsKey,
      onSelect: () => {
        close()
        showShortcuts(true)
      },
    },
    {
      id: 'whats-new',
      label: t('account.whatsNew'),
      icon: <MenuIcon icon={News01Icon} />,
      shortcut: latest ?? undefined,
      onSelect: () => {
        close()
        const target = resolveUpdateStatusReleaseNotesTarget(status)
        if (target) {
          openReleaseNotes(target)
        } else {
          openPage(RELEASES_URL)
        }
      },
    },
    {
      id: 'docs',
      label: t('account.docs'),
      icon: <MenuIcon icon={Book02Icon} />,
      onSelect: () => {
        close()
        openPage(DOCS_URL)
      },
    },
    star,
    ...(info
      ? [
          {
            id: 'version',
            label: `Kettu ${info.version} · ${name} · ${systemName(info.system)}`,
            heading: true,
            divider: true,
          },
        ]
      : []),
  ]
}
