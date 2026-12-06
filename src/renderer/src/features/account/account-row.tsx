import { useEffect } from 'react'
import { Layers01Icon, Settings01Icon, UserIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon, type AppShellProps } from '@renderer/components/affect/app-shell'
import { connectionText, routeName } from '@renderer/features/settings/host-text'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { systemLogoOf } from '@renderer/features/settings/remote-text'
import { InsecureMark } from '@renderer/features/sidebar/insecure-card'
import { useCloudOff } from '@renderer/lib/cloud'
import { formatShortcut, hostPlatform, isHosted, isWeb, platform } from '@renderer/lib/platform'
import { useClock } from '@renderer/lib/use-now'
import { useAccountStore } from '@renderer/stores/account'
import { otherHosts, useHostsStore, useOtherHost } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'
import { setSettingsDot } from '@renderer/stores/updates'
import { openSettings, THIS_COMPUTER, useViewStore } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import { AccountMenu } from './account-menu'
import { RemoteButton } from './remote-button'
import { identityOf, resolveAccountHostMeta, type AccountHostDotState } from './model'
import { PlanRing } from './plan-ring'
import { useSettingsAttention, useThisComputerName } from './use-account'

/** 构造侧边栏左下角次行的操作系统图标，附带按品牌微调光学比例的标识。 */
function renderHostMetaIcon(hostSystem: string) {
  const logo = systemLogoOf(hostSystem)
  return (
    <span className="kettu-user-meta-icon" data-logo={logo ?? undefined} aria-hidden="true">
      <HostIcon platform={hostSystem} className="size-3" />
    </span>
  )
}

/** 构造侧边栏左下角次行的主机连接状态小圆点（绿在线 / 灰离线 / 橙连接中 / 红异常）。 */
function renderHostStatusDot(state: AccountHostDotState) {
  return <span className="kettu-user-meta-dot" data-state={state} aria-hidden="true" />
}

/**
 * The sidebar's account row for App Shell: who you are over the host this window controls, which
 * open the account menu, then remote access and the Settings gear, each with its own click.
 */
export function useAccountShell(): Pick<
  AppShellProps,
  'user' | 'userMenu' | 'userAction' | 'userTools'
> {
  const { t } = useTranslation('sidebar')
  const { t: ts } = useTranslation('settings')
  const identity = identityOf(useAccountStore((s) => s.status))
  const hidden = useSettingsStore((s) => s.settings.privacy.hideAccount)
  const filter = useViewStore((s) => s.hostFilter)
  const remoteHost = useOtherHost(filter === null || filter === THIS_COMPUTER ? null : filter)
  const otherHostCount = useHostsStore((s) => otherHosts(s).length)
  const webPlatform = useWebHostStore((s) => s.host?.platform ?? '')
  const self = useThisComputerName()
  const attention = useSettingsAttention()
  const cloudOff = useCloudOff()
  const settingsOpen = useViewStore((s) => s.settings.open)
  // Opening Settings is looking at what its dot pointed to.
  useEffect(() => {
    if (settingsOpen) setSettingsDot(false)
  }, [settingsOpen])

  // 仅在选中非在线远端主机时按需计算悬停详情文案，避免其余场景受时钟 tick 触发重渲染。
  const remoteDetail = useClock((now) => {
    if (!remoteHost) return ''
    if (remoteHost.connection.state === 'online') return routeName(ts, remoteHost)
    return connectionText(ts, remoteHost, now)
  })

  // The served web client signs in to no account, so it names the host it shows; the hosted one
  // names the account over the host. Self-hosted, this computer stands in for the account.
  const plain = isWeb && !isHosted
  const localPlatform = isWeb ? webPlatform || hostPlatform() : platform
  const hostMeta = resolveAccountHostMeta({
    plain,
    isHosted,
    cloudOff,
    filter,
    otherHostCount,
    selfName: self,
    localPlatform,
    allHostsLabel: t('hosts.all'),
    selfHostedLabel: t('account.selfHosted'),
    onlineLabel: ts('hosts.state.online'),
    remoteHost,
    remoteDetail,
  })

  const name =
    plain || cloudOff
      ? self
      : !identity.name
        ? t('account.signedOut')
        : hidden
          ? MASK
          : identity.name
  const person = plain || cloudOff || !identity.name || hidden

  const meta = hostMeta.kind === 'none' ? undefined : hostMeta.label
  const metaTitle = hostMeta.kind === 'none' ? undefined : hostMeta.title
  const metaIcon =
    hostMeta.kind === 'host' ? (
      renderHostMetaIcon(hostMeta.platform)
    ) : hostMeta.kind === 'all' ? (
      <span className="kettu-user-meta-icon" aria-hidden="true">
        <Icon icon={Layers01Icon} size={12} />
      </span>
    ) : undefined
  const metaEnd =
    hostMeta.kind === 'host' && hostMeta.dotState
      ? renderHostStatusDot(hostMeta.dotState)
      : undefined

  return {
    user: {
      name,
      meta,
      metaTitle,
      metaIcon,
      metaEnd,
      avatar: !person && identity.avatar ? identity.avatar : undefined,
      mark: person ? (
        <span className="ui-as-user__initials">
          <Icon icon={UserIcon} size={12} />
        </span>
      ) : undefined,
    },
    userMenu: (close) => <AccountMenu identity={identity} close={close} />,
    userAction: {
      icon: Settings01Icon,
      label: attention ? t('account.settingsAttention') : t('account.settings'),
      shortcut: formatShortcut('Mod+,'),
      onClick: () => openSettings(),
      dot: attention,
    },
    userTools: (
      <>
        <InsecureMark />
        <PlanRing />
        <RemoteButton />
      </>
    ),
  }
}

// A hidden account's name, as the masked values elsewhere show it.
const MASK = '•'.repeat(8)
