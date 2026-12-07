import { useCallback, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Add01Icon, Layers01Icon, UnfoldMoreIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import { listed } from '@shared/session-groups'
import { Icon, MenuList, Popover, type MenuItem } from '@renderer/components/affect/app-shell'
import { connectionText, routeName } from '@renderer/features/settings/host-text'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { systemLogoOf } from '@renderer/features/settings/remote-text'
import { formatShortcut, isMod, isWeb, platform } from '@renderer/lib/platform'
import { useClock, useNow } from '@renderer/lib/use-now'
import { switchHost } from '@renderer/stores/host-switch'
import { isAway, useOtherHosts, type OtherHost } from '@renderer/stores/hosts'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { openSettings, THIS_COMPUTER, useViewStore } from '@renderer/stores/view'
import { chosenHost } from './model'
import { useThisComputerName } from './use-account'

type DotState = 'online' | 'connecting'

/**
 * The host this window controls, at the top of the sidebar while there is more than one: App
 * Shell's workspace button, opening the hosts with Mod+1 to Mod+9 while open.
 */
export function HostSwitcher() {
  const hosts = useOtherHosts()
  // The web client controls the one host that serves it.
  if (isWeb || hosts.length === 0) return null
  return <Switcher hosts={hosts} />
}

function Switcher({ hosts }: { hosts: OtherHost[] }) {
  const { t } = useTranslation('sidebar')
  const { t: ts } = useTranslation('settings')
  const filter = useViewStore((s) => s.hostFilter)
  const selfName = useThisComputerName()
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])

  const value = chosenHost(
    filter,
    hosts.map((h) => h.id),
  )
  const host = hosts.find((h) => h.id === value) ?? null
  const away = host !== null && isAway(host.connection)
  const connecting = host?.connection.state === 'connecting'
  const awayText = useClock((now) => (host && away ? connectionText(ts, host, now) : ''))

  const name = value === null ? t('hosts.all') : (host?.name ?? selfName)
  const title =
    value === null
      ? t('account.allHostsLine', { count: hosts.length + 1 })
      : awayText
        ? `${name} · ${awayText}`
        : name
  const note = connecting
    ? ts('hosts.state.connecting')
    : away
      ? ts('hosts.state.offline')
      : undefined
  const tile =
    value === null ? (
      <HostTile icon={<Icon icon={Layers01Icon} size={13} />} />
    ) : (
      <HostTile
        platform={host?.platform ?? platform}
        state={host && !away ? (connecting ? 'connecting' : 'online') : undefined}
      />
    )

  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    if (!open) {
      // Arrow Down or Up on the closed button opens the menu, as Enter and Space do.
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      event.preventDefault()
      setOpen(true)
      return
    }
    if (!isMod(event) || event.shiftKey || event.altKey) return
    const digit = /^Digit([1-9])$/.exec(event.code)?.[1]
    const choice = digit ? [THIS_COMPUTER, ...hosts.map((h) => h.id)][Number(digit) - 1] : undefined
    if (choice === undefined) return
    event.preventDefault()
    event.stopPropagation()
    close()
    choose(choice, hosts)
  }

  return (
    <span
      className="ui-as-anchor kettu-host-switcher"
      data-away={away || undefined}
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
        <span className="ui-as-side__name">{name}</span>
        {note && <span className="kettu-host-switcher__note">{note}</span>}
        <Icon icon={UnfoldMoreIcon} size={14} />
      </button>
      <Popover open={open} onClose={close} className="ui-as-menu kettu-host-menu">
        <HostMenu hosts={hosts} value={value} close={close} />
      </Popover>
    </span>
  )
}

/** The hosts, mounted only while the menu is open, since their lines count every session. */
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
  const counts = useSessionsStore(useShallow((s) => countByHost(s.byId)))
  const now = useNow()
  useOverlayPresence(true, { dismissible: true })

  const pick = (choice: string | null) => () => choose(choice, hosts)
  const items: MenuItem[] = [
    {
      label: selfName,
      description: t('account.hostLine', {
        route: t('hosts.thisComputer'),
        count: counts[SELF] ?? 0,
      }),
      logo: <HostTile platform={platform} />,
      checked: value === THIS_COMPUTER,
      shortcut: formatShortcut('Mod+1'),
      onSelect: pick(THIS_COMPUTER),
    },
    ...hosts.map((host, index): MenuItem => {
      const away = isAway(host.connection)
      const connecting = host.connection.state === 'connecting'
      return {
        label: host.name,
        description:
          away || connecting
            ? connectionText(ts, host, now)
            : t('account.hostLine', { route: routeName(ts, host), count: counts[host.id] ?? 0 }),
        logo: (
          <HostTile
            platform={host.platform}
            state={connecting ? 'connecting' : away ? undefined : 'online'}
            away={away}
          />
        ),
        checked: value === host.id,
        // Mod+N still picks a host away; the row only stops advertising it.
        shortcut:
          index < 8 && !away && !connecting ? formatShortcut(`Mod+${index + 2}`) : undefined,
        onSelect: pick(host.id),
      }
    }),
    {
      label: t('hosts.all'),
      description: t('account.allHostsLine', { count: hosts.length + 1 }),
      logo: <HostTile icon={<Icon icon={Layers01Icon} size={13} />} />,
      checked: value === null,
      divider: true,
      onSelect: pick(null),
    },
    {
      label: t('account.addHost'),
      icon: Add01Icon,
      divider: true,
      onSelect: () => openSettings('hosts'),
    },
  ]
  return (
    <>
      <span className="ui-as-menu__title">{t('account.hosts')}</span>
      <MenuList items={items} onPick={close} />
    </>
  )
}

/** A host's system on App Shell's logo tile, with a dot at its corner while it is reached. */
function HostTile({
  platform: system,
  icon,
  state,
  away,
}: {
  platform?: string
  icon?: ReactNode
  state?: DotState
  away?: boolean
}) {
  return (
    <span
      className="ui-as-side__logo kettu-host-mark kettu-host-tile"
      data-logo={system ? (systemLogoOf(system) ?? undefined) : undefined}
      data-away={away || undefined}
    >
      {icon ?? <HostIcon platform={system ?? platform} />}
      {state && <span aria-hidden className="kettu-host-mark__dot" data-state={state} />}
    </span>
  )
}

function choose(choice: string | null, hosts: readonly OtherHost[]): void {
  const host = hosts.find((h) => h.id === choice)
  switchHost(choice, host?.connection.state === 'connecting')
}

// This computer's sessions have no host.
const SELF = ''

/** The sessions the sidebar lists, by the host they run on. */
function countByHost(byId: Record<string, SessionSummary>): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const summary of Object.values(byId)) {
    if (!listed(summary)) continue
    const key = hostOfSession(summary) ?? SELF
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}
