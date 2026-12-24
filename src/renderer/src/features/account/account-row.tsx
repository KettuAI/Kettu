import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { useEffect } from 'react'
import { Settings01Icon, UserIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon, type AppShellProps } from '@renderer/components/affect/app-shell'
import { InsecureMark } from '@renderer/features/sidebar/insecure-card'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { ThemedControl } from '@renderer/features/theme-components/themed-control'
import { useCloudOff } from '@renderer/lib/cloud'
import { isHosted, isWeb } from '@renderer/lib/platform'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { useAccountStore } from '@renderer/stores/account'
import { useSettingsStore } from '@renderer/stores/settings'
import { setSettingsDot } from '@renderer/stores/updates'
import { openSettings, useViewStore } from '@renderer/stores/view'
import { LockButton } from './lock-button'
import { RemoteButton } from './remote-button'
import { identityOf } from './model'
import { PlanRing } from './plan-ring'
import { useSettingsAttention, useThisComputerName } from './use-account'

const AccountMenu = lazySoon(() =>
  import('./account-menu').then((module) => ({ default: module.AccountMenu })),
)

/**
 * The sidebar's account row for App Shell: who you are on one line, which opens the account menu,
 * then the plan ring, remote access and the Settings gear, each with its own click. The host this
 * window controls is the switcher's at the sidebar's top.
 */
export function useAccountShell(): Pick<
  AppShellProps,
  'user' | 'userMenu' | 'userAction' | 'userTools'
> {
  const { t } = useTranslation('sidebar')
  const status = useAccountStore((s) => s.status)
  const identity = identityOf(status)
  const hidden = useSettingsStore((s) => s.settings.privacy.hideAccount)
  const self = useThisComputerName()
  const attention = useSettingsAttention()
  const cloudOff = useCloudOff()
  const settingsOpen = useViewStore((s) => s.settings.open)
  // Opening Settings is looking at what its dot pointed to.
  useEffect(() => {
    if (settingsOpen) setSettingsDot(false)
  }, [settingsOpen])

  // The served web client signs in to no account, so it names the host it shows; Local mode,
  // signing-in, and signed-out each read their own state directly on the row.
  const plain = isWeb && !isHosted
  const signingIn = !plain && !cloudOff && status?.state === 'signing-in'
  const name = plain
    ? self
    : cloudOff
      ? t('account.selfHosted')
      : signingIn
        ? t('account.signingInShort')
        : !identity.name
          ? t('account.signedOut')
          : hidden
            ? MASK
            : identity.name
  const person = plain || cloudOff || signingIn || !identity.name || hidden
  const settingsShortcut = useFormattedShortcut('settings')
  const themed = useThemeComponent('sidebar.account')
  const state = plain
    ? 'host'
    : cloudOff
      ? 'self-hosted'
      : signingIn
        ? 'signing-in'
        : identity.name
          ? 'signed-in'
          : 'signed-out'

  return {
    user: {
      name,
      avatar: !person && identity.avatar ? identity.avatar : undefined,
      highlighted: signingIn || undefined,
      mark: signingIn ? (
        <span className="ui-as-user__initials">
          <span className="ui-as-user__spin" aria-hidden="true" />
        </span>
      ) : person ? (
        <span className="ui-as-user__initials">
          <Icon icon={UserIcon} size={12} />
        </span>
      ) : undefined,
      draw: themed
        ? (row, { picture, open }) => (
            <ThemedControl
              of={themed}
              control={row}
              data={{ name, state, hidden: state === 'signed-in' && hidden, open }}
              parts={{ picture: <span className="kettu-user-picture">{picture}</span> }}
            />
          )
        : undefined,
    },
    userMenu: (close) => (
      <PartBoundary>
        <AccountMenu identity={identity} close={close} />
      </PartBoundary>
    ),
    userAction: {
      icon: Settings01Icon,
      label: attention ? t('account.settingsAttention') : t('account.settings'),
      shortcut: settingsShortcut,
      onClick: () => openSettings(),
      dot: attention,
    },
    userTools: USER_TOOLS,
  }
}

const USER_TOOLS = (
  <>
    <InsecureMark />
    <LockButton />
    <PlanRing />
    <RemoteButton />
  </>
)

// A hidden account's name, as the masked values elsewhere show it.
const MASK = '•'.repeat(8)
