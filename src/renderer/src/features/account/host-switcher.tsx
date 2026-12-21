import { useCallback, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Add01Icon, Layers01Icon, Settings02Icon, UnfoldMoreIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import { workspaceFilterOf } from '@shared/host-workspaces'
import { listed } from '@shared/session-groups'
import { Icon, MenuList, Popover, type MenuItem } from '@renderer/components/affect/app-shell'
import { connectionText, routeName } from '@renderer/features/settings/host-text'
import {
  openHostWorkspacesSettings,
  openNewHostWorkspaceSettings,
} from '@renderer/features/settings/host-workspaces-nav'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { systemLogoOf } from '@renderer/features/settings/remote-text'
import { formatShortcut, isHosted, isMod, isWeb, platform } from '@renderer/lib/platform'
import { useClock, useNow } from '@renderer/lib/use-now'
import { switchHost } from '@renderer/stores/host-switch'
import { useHostsStore, useOtherHosts, type OtherHost } from '@renderer/stores/hosts'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { ONLINE_HOSTS, openSettings, THIS_COMPUTER, useViewStore } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import {
  buildDesktopHostMenuPlan,
  resolveDesktopSwitcherState,
  resolveHostedHostBadge,
  resolveHostShortcutChoice,
  resolveHostSwitcherMode,
  type HostDotState,
  type HostNoteKind,
} from './host-switcher-model'
import { useThisComputerName } from './use-account'

/**
 * 侧边栏顶部的主机标识与切换入口：
 * - 桌面端常驻显示（单机展示轻量本机栏，展开可看本机状态并进入添加电脑；多机提供完整切换与 Mod+1..9 快捷键）；
 * - 托管 Web 端常驻只读主机标识（当前所连主机名 + OS 图标 + 连接态）；
 * - 直连 / 自托管中继 Web 端已在左下角显示主机名，顶部保持隐藏避免重复。
 */
export function HostSwitcher() {
  const mode = resolveHostSwitcherMode({ isWeb, isHosted, otherHostCount: 0 })
  if (mode === 'hidden') return null
  if (mode === 'hosted-readonly') return <HostedHostBadge />
  return <DesktopHostSwitcher />
}

/** 托管 Web 端顶部常驻的只读主机标识：展示当前所连远端主机的系统图标、主机名与连接态。 */
function HostedHostBadge() {
  const { t: ts } = useTranslation('settings')
  const webHost = useWebHostStore((s) => s.host)
  const fallbackName = useThisComputerName()
  const statusText = useClock((now) => (webHost ? connectionText(ts, webHost, now) : ''))

  const badge = resolveHostedHostBadge({
    host: webHost,
    fallbackName,
    statusText,
  })
  const note = noteTextOf(ts, badge.indicator.noteKind)

  return (
    <span
      className="ui-as-anchor kettu-host-switcher"
      data-readonly=""
      data-away={badge.indicator.away || undefined}
    >
      <div className="ui-as-side__workspace" title={badge.title}>
        <HostTile
          platform={badge.platform}
          state={badge.indicator.dotState}
          away={badge.indicator.away}
        />
        <span className="ui-as-side__name">{badge.name}</span>
        {note && <span className="kettu-host-switcher__note">{note}</span>}
        {!note && statusText && <span className="sr-only">{statusText}</span>}
      </div>
    </span>
  )
}

/** 桌面端顶部 HostSwitcher：单机轻量态与多机完整态共用同一按钮槽位，添加主机时布局零跳变。 */
function DesktopHostSwitcher() {
  const hosts = useOtherHosts()
  return <Switcher hosts={hosts} />
}

function Switcher({ hosts }: { hosts: OtherHost[] }) {
  const { t } = useTranslation('sidebar')
  const { t: ts } = useTranslation('settings')
  const filter = useViewStore((s) => s.hostFilter)
  const workspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const selfName = useThisComputerName()
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])

  const state = resolveDesktopSwitcherState({
    hosts,
    filter,
    workspaces,
    selfName,
    localPlatform: platform,
    allHostsLabel: t('hosts.all'),
    onlineHostsLabel: (count) => t('hosts.onlineCount', { count }),
  })
  const { selectedRemote, selectedWorkspace, indicator } = state
  const awayText = useClock((now) =>
    selectedRemote && indicator.away ? connectionText(ts, selectedRemote, now) : '',
  )
  const memberSep = t('account.workspaceMemberSep')

  const title = selectedWorkspace
    ? state.workspaceMemberNames.length > 0
      ? t('account.workspaceTooltip', {
          label: state.name,
          names: state.workspaceMemberNames.join(memberSep),
        })
      : state.name
    : state.isAllSelected
      ? t('account.allHostsLine', { count: hosts.length + 1 })
      : state.isOnlineSelected
        ? t('account.onlineHostsTooltip', {
            label: state.name,
            names: state.onlineHostNames.join(' · '),
          })
        : awayText
          ? `${state.name} · ${awayText}`
          : state.name
  const note = noteTextOf(ts, indicator.noteKind)
  const tile = selectedWorkspace ? (
    <HostTile icon={<Icon icon={Layers01Icon} size={13} />} workspace />
  ) : state.isAllSelected || state.isOnlineSelected ? (
    <HostTile icon={<Icon icon={Layers01Icon} size={13} />} state={indicator.dotState} />
  ) : (
    <HostTile platform={state.platform ?? platform} state={indicator.dotState} />
  )

  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    if (!open) {
      // 关闭态按上下方向键与回车/空格一样展开菜单。
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      event.preventDefault()
      setOpen(true)
      return
    }
    if (!state.isMultiHost || !isMod(event) || event.shiftKey || event.altKey) return
    const choice = resolveHostShortcutChoice(event.code, hosts)
    if (choice === undefined) return
    event.preventDefault()
    event.stopPropagation()
    close()
    choose(choice, hosts)
  }

  return (
    <span
      className="ui-as-anchor kettu-host-switcher"
      data-away={indicator.away || undefined}
      onKeyDown={onKeyDown}
    >
      <button
        type="button"
        className="ui-as-side__workspace"
        aria-haspopup="menu"
        aria-expanded={open}
        title={title}
        onClick={() => setOpen((o) => !o)}
      >
        {tile}
        <span className="ui-as-side__name">{state.name}</span>
        {note && <span className="kettu-host-switcher__note">{note}</span>}
        <Icon icon={UnfoldMoreIcon} size={14} />
      </button>
      <Popover open={open} onClose={close} className="ui-as-menu kettu-host-menu">
        <HostMenu hosts={hosts} value={state.value} close={close} />
      </Popover>
    </span>
  )
}

/** 仅在菜单展开时挂载的主机列表，避免常态下重复统计全量会话数。 */
function HostMenu({
  hosts,
  value,
  close,
}: {
  hosts: OtherHost[]
  value: string | null
  close: () => void
}) {
  const { t } = useTranslation('sidebar')
  const { t: ts } = useTranslation('settings')
  const selfName = useThisComputerName()
  const workspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const relayNodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const counts = useSessionsStore(useShallow((s) => countByHost(s.byId)))
  const now = useNow()
  useOverlayPresence(true, { dismissible: true })

  const memberSep = t('account.workspaceMemberSep')
  const pick = (choice: string | null) => () => choose(choice, hosts)
  const plan = buildDesktopHostMenuPlan({ hosts, value, workspaces, selfName })
  const items: MenuItem[] = plan.map((entry): MenuItem => {
    switch (entry.kind) {
      case 'self':
        return {
          label: selfName,
          description: t('account.hostLine', {
            route: t('hosts.thisComputer'),
            count: counts[SELF] ?? 0,
          }),
          logo: <HostTile platform={platform} />,
          checked: entry.checked,
          shortcut: entry.shortcut ? formatShortcut(entry.shortcut) : undefined,
          onSelect: entry.selectable ? pick(THIS_COMPUTER) : undefined,
        }
      case 'remote': {
        const { host, indicator } = entry
        return {
          label: host.name,
          description:
            indicator.away || indicator.connecting
              ? connectionText(ts, host, now)
              : t('account.hostLine', {
                  route: routeName(ts, host, relayNodes),
                  count: counts[host.id] ?? 0,
                }),
          logo: (
            <HostTile platform={host.platform} state={indicator.dotState} away={indicator.away} />
          ),
          checked: entry.checked,
          shortcut: entry.shortcut ? formatShortcut(entry.shortcut) : undefined,
          onSelect: pick(host.id),
        }
      }
      case 'workspaces-heading':
        return {
          label: t('account.workspaces'),
          heading: true,
          divider: entry.divider,
        }
      case 'workspace':
        return {
          label: entry.workspace.name,
          description:
            entry.memberNames.length > 0
              ? entry.memberNames.join(memberSep)
              : t('account.workspaceEmptyMembers'),
          logo: <HostTile icon={<Icon icon={Layers01Icon} size={13} />} workspace />,
          checked: entry.checked,
          disabled: entry.disabled,
          onSelect: entry.disabled ? undefined : pick(workspaceFilterOf(entry.workspace.id)),
        }
      case 'manage-workspaces':
        return {
          label: t('account.manageWorkspaces'),
          icon: Settings02Icon,
          divider: entry.divider,
          onSelect: () => openHostWorkspacesSettings(),
        }
      case 'new-workspace':
        return {
          label: t('account.newWorkspace'),
          icon: Layers01Icon,
          divider: entry.divider,
          onSelect: () => openNewHostWorkspaceSettings(),
        }
      case 'all':
        return {
          label: t('hosts.all'),
          description: t('account.allHostsLine', { count: entry.totalHosts }),
          logo: <HostTile icon={<Icon icon={Layers01Icon} size={13} />} />,
          checked: entry.checked,
          divider: entry.divider,
          onSelect: pick(null),
        }
      case 'online':
        return {
          label: t('hosts.onlineCount', { count: entry.onlineHosts }),
          description: t('account.onlineHostsLine'),
          logo: <HostTile icon={<Icon icon={Layers01Icon} size={13} />} state="online" />,
          checked: entry.checked,
          divider: entry.divider,
          onSelect: pick(ONLINE_HOSTS),
        }
      case 'add':
        return {
          label: t('account.addHost'),
          icon: Add01Icon,
          divider: entry.divider,
          onSelect: () => openSettings('hosts'),
        }
    }
  })

  return (
    <>
      <span className="ui-as-menu__title">{t('account.hosts')}</span>
      <MenuList items={items} onPick={close} restOnChecked />
    </>
  )
}

/** 渲染 App Shell 槽位内的主机系统图标，以及可选的在线/连接中角标圆点。 */
function HostTile({
  platform: system,
  icon,
  state,
  away,
  workspace,
}: {
  platform?: string
  icon?: ReactNode
  state?: HostDotState
  away?: boolean
  workspace?: boolean
}) {
  return (
    <span
      className="ui-as-side__logo kettu-host-mark kettu-host-tile"
      data-logo={system ? (systemLogoOf(system) ?? undefined) : undefined}
      data-away={away || undefined}
      data-workspace={workspace || undefined}
    >
      {icon ?? <HostIcon platform={system ?? ''} />}
      {state && <span aria-hidden className="kettu-host-mark__dot" data-state={state} />}
    </span>
  )
}

function noteTextOf(
  ts: ReturnType<typeof useTranslation<'settings'>>['t'],
  kind: HostNoteKind | undefined,
): string | undefined {
  if (kind === 'connecting') return ts('hosts.state.connecting')
  if (kind === 'offline') return ts('hosts.state.offline')
  return undefined
}

function choose(choice: string | null, hosts: readonly OtherHost[]): void {
  const host = hosts.find((h) => h.id === choice)
  switchHost(choice, host?.connection.state === 'connecting')
}

// 本机会话没有远端 hostId。
const SELF = ''

/** 按所属主机统计侧边栏可见会话数。 */
function countByHost(byId: Record<string, SessionSummary>): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const summary of Object.values(byId)) {
    if (!listed(summary)) continue
    const key = hostOfSession(summary) ?? SELF
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}
