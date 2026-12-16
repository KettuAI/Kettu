// Shared multi-host UI building blocks for Marketplace:
// - HostGlyph: OS icon inside a compact tile with remote online/offline status dot.
// - MultiHostInstallAction: direct-pick install menu on Discover cards and detail heroes.
// - ItemHostsSection: "Installed on computers" card on item detail pages in multi-host mode.

import { Layers01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketplaceTargetHost, MultiHostInstallSummary } from '@shared/marketplace-multi-host'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { mediumAgo } from '@renderer/lib/format'
import { formatHostList } from './multi-host'

/** 24px host OS icon tile with online/offline dot for remote computers. */
export function HostGlyph({ host }: { host: MarketplaceTargetHost }) {
  return (
    <span className="mx-mh-icon" aria-hidden="true">
      <HostIcon platform={host.platform} className="size-[13.5px]" />
      {host.remote && (
        <span
          className="mx-mh-icon__dot"
          data-away={host.away || host.connecting ? '' : undefined}
        />
      )}
    </span>
  )
}

/**
 * Aggregated multi-host action button + lightweight direct-pick install popover menu.
 * Single click on a computer installs immediately (or opens the targeted install dialog);
 * when > 1 online computer still lacks a one-click item, offers "Install on all online computers".
 */
export function MultiHostInstallAction({
  itemName,
  hosts,
  summary,
  busy = false,
  size = 'sm',
  heroPrimary = false,
  allowInstallAllOnline = true,
  hostReason,
  onInstallHost,
  onInstallAllOnline,
}: {
  itemName: string
  hosts: readonly MarketplaceTargetHost[]
  summary: MultiHostInstallSummary
  busy?: boolean
  size?: 'sm' | 'md'
  heroPrimary?: boolean
  allowInstallAllOnline?: boolean
  hostReason?: (hostId: string | null) => string | null
  onInstallHost: (hostId: string | null) => void
  onInstallAllOnline?: (hostIds: (string | null)[]) => void
}) {
  const { t } = useTranslation('marketplace')
  const installedSet = new Set(summary.installedHostIds)
  const remainingHosts = summary.remainingOnlineHostIds
    .map((id) => hosts.find((h) => h.id === id))
    .filter((h): h is MarketplaceTargetHost => h !== undefined)
  const showInstallAll =
    allowInstallAllOnline && summary.canInstallAllOnline && Boolean(onInstallAllOnline)

  const triggerNode = (() => {
    if (summary.state === 'all') {
      return (
        <button
          type="button"
          className={size === 'md' ? 'mx-mh-done-btn mx-mh-done-btn--md' : 'mx-mh-done-btn'}
          aria-label={t('row.action', { action: t('listing.installed'), name: itemName })}
        >
          <Icon icon={Tick02Icon} size={13} />
          <span>{t('listing.installed')}</span>
        </button>
      )
    }
    if (summary.state === 'partial') {
      const label = t('multiHost.partialAction', {
        installed: summary.installedOnlineCount,
        total: summary.onlineCount,
      })
      return (
        <button
          type="button"
          className={
            size === 'md' ? 'mx-mh-partial-btn mx-mh-partial-btn--md' : 'mx-mh-partial-btn'
          }
          disabled={busy}
          aria-label={t('row.action', { action: label, name: itemName })}
        >
          <Icon icon={Tick02Icon} size={13} />
          <span>{label}</span>
        </button>
      )
    }
    return (
      <Button
        size={size}
        variant={heroPrimary ? 'primary' : 'secondary'}
        loading={busy}
        aria-label={t('row.action', { action: t('row.install'), name: itemName })}
      >
        {t('row.install')}
      </Button>
    )
  })()

  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={triggerNode} />
      <DropdownMenuContent
        align="end"
        sideOffset={6}
        className="mx-mh-menu"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className="mx-mh-menu__heading">
            {t('multiHost.menu.installOn', { name: itemName })}
          </DropdownMenuLabel>
          {hosts.map((host) => {
            const installed = installedSet.has(host.id)
            const reason = !installed && host.online ? (hostReason?.(host.id) ?? null) : null
            const disabled = host.away || host.connecting || installed || Boolean(reason)
            const desc = host.away
              ? t('multiHost.status.offlineCannotInstall')
              : host.connecting
                ? t('multiHost.status.connecting')
                : installed
                  ? t('listing.installed')
                  : reason
                    ? reason
                    : !host.remote
                      ? t('multiHost.status.thisComputer')
                      : t('multiHost.status.online')
            return (
              <DropdownMenuItem
                key={host.id ?? 'local'}
                disabled={disabled}
                className="mx-mh-menu__item"
                onClick={() => {
                  if (!disabled) onInstallHost(host.id)
                }}
              >
                <HostGlyph host={host} />
                <span className="mx-mh-menu__body">
                  <span className="mx-mh-menu__name">
                    {host.name}
                    {!host.remote ? t('multiHost.thisComputerTag') : ''}
                  </span>
                  <span className="mx-mh-menu__desc">{desc}</span>
                </span>
                {installed && (
                  <span className="mx-mh-menu__tail">
                    <Icon icon={Tick02Icon} size={12} />
                    {t('multiHost.status.installedShort')}
                  </span>
                )}
              </DropdownMenuItem>
            )
          })}
        </DropdownMenuGroup>

        {showInstallAll && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="mx-mh-menu__item"
              onClick={() => onInstallAllOnline?.(summary.remainingOnlineHostIds)}
            >
              <span className="mx-mh-icon" aria-hidden="true">
                <Icon icon={Layers01Icon} size={13} />
              </span>
              <span className="mx-mh-menu__body">
                <span className="mx-mh-menu__name">{t('multiHost.menu.installAllOnline')}</span>
                <span className="mx-mh-menu__desc">
                  {t('multiHost.menu.installAllOnlineDesc', {
                    hosts: formatHostList(remainingHosts.map((h) => h.name)),
                    count: remainingHosts.length,
                  })}
                </span>
              </span>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Per-computer installation status card displayed on item detail pages in multi-host mode.
 * Lists every visible host with OS icon, live connection/installed status, inline install button,
 * and an optional Manage action for hosts where the item is already installed.
 */
export function ItemHostsSection({
  hosts,
  isHostInstalled,
  isHostBusy,
  hostReason,
  installedSubtitle,
  onInstallHost,
  onManageHost,
}: {
  hosts: readonly MarketplaceTargetHost[]
  isHostInstalled: (hostId: string | null) => boolean
  isHostBusy?: (hostId: string | null) => boolean
  hostReason?: (hostId: string | null) => string | null
  installedSubtitle?: (hostId: string | null) => string | null
  onInstallHost: (hostId: string | null) => void
  onManageHost?: (hostId: string | null) => void
}) {
  const { t } = useTranslation('marketplace')
  if (hosts.length <= 1) return null

  return (
    <section className="mx-hosts-card" aria-label={t('multiHost.detail.heading')}>
      <h3>{t('multiHost.detail.heading')}</h3>
      <div className="mx-hosts-list">
        {hosts.map((host) => {
          const installed = isHostInstalled(host.id)
          const busy = isHostBusy?.(host.id) ?? false
          const reason = !installed && host.online ? (hostReason?.(host.id) ?? null) : null
          const subtitle = host.away
            ? host.lastOnlineAt
              ? t('multiHost.detail.offlineLastSeen', { time: mediumAgo(host.lastOnlineAt) })
              : t('multiHost.status.offline')
            : host.connecting
              ? t('multiHost.status.connecting')
              : installed
                ? (installedSubtitle?.(host.id) ?? t('multiHost.detail.installedReady'))
                : reason
                  ? reason
                  : t('multiHost.detail.notInstalled')

          return (
            <div key={host.id ?? 'local'} className="mx-hosts-row">
              <div className="mx-hosts-row__left">
                <HostGlyph host={host} />
                <div className="mx-hosts-row__text">
                  <span className="mx-hosts-row__name">
                    {host.name}
                    {!host.remote ? t('multiHost.thisComputerTag') : ''}
                  </span>
                  <span className="mx-hosts-row__desc">{subtitle}</span>
                </div>
              </div>
              <div className="mx-hosts-row__end">
                {host.away ? (
                  <span className="mx-host-tag" data-tone="away">
                    {t('multiHost.status.offline')}
                  </span>
                ) : host.connecting ? (
                  <span className="mx-host-tag">{t('multiHost.status.connecting')}</span>
                ) : installed ? (
                  <>
                    <span className="mx-mh-done-pill">
                      <Icon icon={Tick02Icon} size={13} />
                      <span>{t('listing.installed')}</span>
                    </span>
                    {onManageHost && (
                      <Button size="sm" variant="ghost" onClick={() => onManageHost(host.id)}>
                        {t('multiHost.detail.manage')}
                      </Button>
                    )}
                  </>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={busy}
                    disabled={Boolean(reason)}
                    onClick={() => onInstallHost(host.id)}
                  >
                    {t('multiHost.detail.installHere')}
                  </Button>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
