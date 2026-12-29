import { useCallback, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { DashboardSquare01Icon, Layers01Icon, UnfoldMoreIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { resolveWorkspaceMemberSummary, workspaceFilterOf } from '@shared/host-workspaces'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { connectionText, routeName } from '@renderer/features/settings/host-text'
import { HostIcon, OnlineDot } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  activityOf,
  useHostActivity,
  waitingElsewhere,
  type HostActivity,
} from '@renderer/features/sidebar/host-activity'
import { HostStateText } from '@renderer/features/sidebar/host-groups'
import { HostRoute } from '@renderer/features/sidebar/host-where'
import { attachGlideFill, supportsFineHover } from '@renderer/lib/glide-fill'
import { hostPlatform, isMod } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { switchHost } from '@renderer/stores/host-switch'
import { shownHosts, useHostsStore, useOtherHosts, type OtherHost } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'
import { THIS_COMPUTER, useViewStore } from '@renderer/stores/view'
import {
  buildDesktopHostMenuPlan,
  resolveDesktopSwitcherState,
  resolveHostConnectionIndicator,
  resolveHostShortcutChoice,
} from './host-switcher-model'
import { useThisComputerName } from './use-account'

function choose(choice: string | null, hosts: readonly OtherHost[]): void {
  const host = hosts.find((h) => h.id === choice)
  switchHost(choice, host?.connection.state === 'connecting')
}

/**
 * The computer bar at the foot of the sidebar, with several computers: which computers the list
 * shows, and a menu that opens upward to pick others. While it shows only one, a button of its own
 * goes back to all of them. The same in both arrangements and both sidebar styles; with one
 * computer there is none.
 */
export function HostFootBar() {
  const hosts = useOtherHosts()
  const visible = useSettingsStore((s) => s.settings.appearance.sidebarHostBar)
  if (!visible || hosts.length === 0) return null
  return <FootBar hosts={hosts} />
}

function FootBar({ hosts }: { hosts: OtherHost[] }) {
  const { t } = useTranslation('sidebar')
  const filter = useViewStore((s) => s.hostFilter)
  const workspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const selfName = useThisComputerName()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const activity = useHostActivity()

  const state = resolveDesktopSwitcherState({
    hosts,
    filter,
    workspaces,
    selfName,
    localPlatform: hostPlatform(),
    allHostsLabel: t('hosts.all'),
    onlineHostsLabel: (count) => t('hosts.onlineCount', { count }),
  })
  const aggregate =
    state.isAllSelected || state.isOnlineSelected || state.selectedWorkspace !== null
  const shownId = aggregate ? undefined : state.selectedRemote ? state.selectedRemote.id : null
  // While one computer is shown, another online one's waiting work still gets a dot on the arrows.
  const nudge = shownId !== undefined && waitingElsewhere(activity, hosts, shownId)

  const onlyOne = shownHosts(hosts, filter, [], workspaces).length === 1

  const status = state.selectedWorkspace ? (
    t('hostBar.count', { count: state.workspaceMemberNames.length })
  ) : state.isAllSelected ? (
    t('hostBar.count', { count: hosts.length + 1 })
  ) : state.isOnlineSelected ? null : state.selectedRemote ? null : (
    <HostRoute hostId={null} />
  )
  const label = aggregate
    ? t('hostBar.labelAll', { name: state.name })
    : t('hostBar.labelOne', { name: state.name })

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!isMod(event) || event.shiftKey || event.altKey) return
    const choice = resolveHostShortcutChoice(event.code, hosts)
    if (choice === undefined) return
    event.preventDefault()
    event.stopPropagation()
    setOpen(false)
    choose(choice, hosts)
  }

  return (
    <div className="kettu-host-foot">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              ref={trigger}
              type="button"
              className="kettu-host-bar"
              aria-haspopup="menu"
              aria-label={nudge ? `${label}${t('hostBar.nudge')}` : label}
              title={label}
              data-away={state.indicator.away || undefined}
              data-only-one={onlyOne || undefined}
            />
          }
        >
          <span className="kettu-host-bar__icon" aria-hidden>
            {aggregate ? (
              <Glyph icon={Layers01Icon} size={15} />
            ) : (
              <HostIcon platform={state.platform ?? hostPlatform()} className="size-3.5 shrink-0" />
            )}
          </span>
          <span className="kettu-host-bar__name">{state.name}</span>
          <span className="kettu-host-bar__state">
            <span className="kettu-host-bar__route">
              {status ??
                (state.selectedRemote ? <HostStateText host={state.selectedRemote} /> : null)}
            </span>
          </span>
          {/* Holds the place of the button below, which cannot be inside this one. */}
          {onlyOne && (
            <span className="kettu-host-bar__all" aria-hidden>
              {t('hostBar.showAll')}
            </span>
          )}
          <span className="kettu-host-bar__chev" aria-hidden>
            <Glyph icon={UnfoldMoreIcon} size={13} />
            {nudge && <i className="kettu-host-bar__nudge" />}
          </span>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          sideOffset={6}
          className="kettu-host-menu-pop w-(--anchor-width) min-w-60 gap-0 p-0"
          onKeyDown={onKeyDown}
        >
          <HostMenu
            hosts={hosts}
            value={state.value}
            activity={activity}
            close={() => setOpen(false)}
          />
        </PopoverContent>
      </Popover>
      {onlyOne && (
        <button
          type="button"
          className="kettu-host-bar__all"
          onClick={() => {
            // This button goes away with the filter, so the focus stays on the bar.
            trigger.current?.focus()
            choose(null, hosts)
          }}
        >
          {t('hostBar.showAll')}
        </button>
      )}
    </div>
  )
}

const HOST_MENU_GLIDE = {
  resolve: (target: Element) => {
    const row = target.closest('.kettu-host-menu__item')
    if (row) return row.matches(':disabled') ? null : row
    return undefined
  },
  rest: () => null,
  followFocus: true,
}

function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const items = [
    ...event.currentTarget.querySelectorAll<HTMLElement>('.kettu-host-menu__item:not(:disabled)'),
  ]
  if (items.length === 0) return
  event.preventDefault()
  const at = items.indexOf(document.activeElement as HTMLElement)
  const next =
    at < 0
      ? event.key === 'ArrowDown'
        ? 0
        : items.length - 1
      : (at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
  items[next]?.focus()
}

function HostMenu({
  hosts,
  value,
  activity,
  close,
}: {
  hosts: OtherHost[]
  value: string | null
  activity: ReadonlyMap<string, HostActivity>
  close: () => void
}) {
  const { t } = useTranslation('sidebar')
  const { t: ts } = useTranslation('settings')
  const selfName = useThisComputerName()
  const workspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const relayNodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const now = useNow()
  const memberSep = t('account.workspaceMemberSep')
  const plan = buildDesktopHostMenuPlan({ hosts, value, workspaces, selfName })
  const pick = (choice: string | null) => () => {
    close()
    choose(choice, hosts)
  }
  const attach = useCallback((el: HTMLDivElement | null) => {
    if (!el || !supportsFineHover()) return
    const list = el
    return attachGlideFill(list, {
      ...HOST_MENU_GLIDE,
      rest: () => list.querySelector('.kettu-host-menu__item[aria-checked="true"]'),
    })
  }, [])

  const acts = (hostId: string | null): ReactNode => {
    const { waiting, running } = activityOf(activity, hostId)
    if (waiting === 0 && running === 0) return null
    return (
      <span className="kettu-host-menu__acts">
        {waiting > 0 && (
          <span className="kettu-host-menu__act" data-tone="wait">
            <i aria-hidden />
            {t('hostBar.waiting', { count: waiting })}
          </span>
        )}
        {running > 0 && (
          <span className="kettu-host-menu__act" data-tone="run">
            <TurnDots phase="working" />
            {t('hostBar.running', { count: running })}
          </span>
        )}
      </span>
    )
  }

  const rows: ReactNode[] = []
  const all = plan.find((entry) => entry.kind === 'all')
  rows.push(
    <MenuRow
      key="all"
      icon={<Glyph icon={Layers01Icon} size={15} />}
      name={t('hosts.all')}
      end={t('hostBar.count', { count: hosts.length + 1 })}
      checked={Boolean(all?.checked)}
      onSelect={pick(null)}
    />,
    <span key="sep-all" className="kettu-host-menu__sep" role="separator" />,
  )
  let workspaceLabelShown = false
  for (const entry of plan) {
    if (entry.kind === 'self') {
      rows.push(
        <MenuRow
          key="self"
          icon={<HostIcon platform={hostPlatform()} className="size-3.5 shrink-0" />}
          name={selfName}
          end={acts(null) ?? <HostRoute hostId={null} />}
          checked={entry.checked}
          onSelect={pick(THIS_COMPUTER)}
        />,
      )
    } else if (entry.kind === 'remote') {
      const { host } = entry
      const indicator = resolveHostConnectionIndicator(host.connection)
      const end = indicator.away ? (
        connectionText(ts, host, now)
      ) : indicator.connecting ? (
        <span className="kettu-host-menu__route">
          <i aria-hidden className="kettu-host-menu__conn" />
          {ts('hosts.state.connecting')}
        </span>
      ) : (
        (acts(host.id) ?? (
          <span className="kettu-host-menu__route">
            <OnlineDot />
            {routeName(ts, host, relayNodes)}
          </span>
        ))
      )
      rows.push(
        <MenuRow
          key={host.id}
          icon={<HostIcon platform={host.platform} className="size-3.5 shrink-0" />}
          name={host.name}
          end={end}
          checked={entry.checked}
          away={indicator.away}
          onSelect={pick(host.id)}
        />,
      )
    } else if (entry.kind === 'workspace') {
      if (!workspaceLabelShown) {
        workspaceLabelShown = true
        rows.push(
          <span key="ws-label" className="kettu-host-menu__label" role="presentation">
            {t('account.workspaces')}
          </span>,
        )
      }
      const memberSummary = resolveWorkspaceMemberSummary(entry.memberNames, memberSep)
      const endText =
        memberSummary.kind === 'empty'
          ? t('account.workspaceEmptyMembers')
          : memberSummary.kind === 'names'
            ? memberSummary.text
            : t('hostBar.count', { count: memberSummary.count })
      const tooltip =
        entry.memberNames.length > 0
          ? t('account.workspaceTooltip', {
              label: entry.workspace.name,
              names: entry.memberNames.join(memberSep),
            })
          : entry.workspace.name
      rows.push(
        <MenuRow
          key={`ws-${entry.workspace.id}`}
          icon={<Glyph icon={DashboardSquare01Icon} size={15} />}
          name={entry.workspace.name}
          end={endText}
          title={tooltip}
          truncateEnd
          checked={entry.checked}
          disabled={entry.disabled}
          onSelect={pick(workspaceFilterOf(entry.workspace.id))}
        />,
      )
    }
  }

  return (
    <div
      ref={attach}
      role="menu"
      aria-label={t('account.hosts')}
      className="kettu-host-menu"
      onKeyDown={moveFocus}
    >
      {rows}
    </div>
  )
}

function MenuRow({
  icon,
  name,
  end,
  title,
  truncateEnd = false,
  checked,
  away = false,
  faint = false,
  disabled = false,
  onSelect,
}: {
  icon: ReactNode
  name: string
  end?: ReactNode
  title?: string
  truncateEnd?: boolean
  checked?: boolean
  away?: boolean
  faint?: boolean
  disabled?: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      role={checked === undefined ? 'menuitem' : 'menuitemradio'}
      aria-checked={checked}
      disabled={disabled}
      title={title}
      data-away={away || undefined}
      data-faint={faint || undefined}
      className="kettu-host-menu__item"
      onClick={onSelect}
    >
      <span className="kettu-host-menu__icon" aria-hidden>
        {icon}
      </span>
      <span className="kettu-host-menu__name">{name}</span>
      {end && (
        <span
          className={
            truncateEnd
              ? 'kettu-host-menu__end kettu-host-menu__end--truncate'
              : 'kettu-host-menu__end'
          }
        >
          {end}
        </span>
      )}
    </button>
  )
}
