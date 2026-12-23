// The parts every listing shares: its frame with Back/breadcrumb, links, and loading/missing states.

import type { ReactNode } from 'react'
import {
  ArrowLeft01Icon,
  LinkSquare02Icon,
  WifiDisconnected01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { EmptyNote } from '@renderer/components/ui/empty'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { HostAwayAction } from '@renderer/features/shell/host-away-action'
import { mediumAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostAway } from '@renderer/stores/window-host'
import { MarketRailToggleButton } from './market-rail'

/**
 * Notice shown at the top of a Marketplace page when the chosen computer is offline. The computer
 * stays chosen and pages remain readable while install and write actions are disabled.
 */
export function MarketAway({ children }: { children: ReactNode }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const host = useHostAway(hostId)
  const now = useNow()
  return (
    <>
      {host && (
        <div role="status" className="mk4-offline-bar">
          <Icon icon={WifiDisconnected01Icon} size={15} />
          <span className="mk4-offline-bar__text">
            {host.lastOnlineAt !== null
              ? t('computers.offline.barSince', {
                  name: host.name,
                  time: mediumAgo(host.lastOnlineAt, now),
                })
              : t('computers.offline.bar', { name: host.name })}
          </span>
          <HostAwayAction
            connection={host.connection}
            hostId={host.id}
            isWsl={host.wsl !== undefined}
            className="shrink-0"
          />
        </div>
      )}
      {children}
    </>
  )
}

/** A listing's frame: the column and breadcrumb (< Plugins / Telegram Bot), or a custom banner. */
export function ListingFrame({
  back,
  label,
  crumb,
  onCrumb,
  rise,
  banner,
  preserveLabel = false,
  children,
}: {
  back: () => void
  label?: string
  /** Optional item name segment shown after `/` in the breadcrumb (e.g. "Telegram Bot", "GitHub"). */
  crumb?: string | null
  /** Clicking the trailing segment when navigable. */
  onCrumb?: () => void
  rise?: boolean
  /** Shown in place of the breadcrumb, with its own way out. */
  banner?: ReactNode
  /** Keep explicit `label` even if a search query is active in the rail. */
  preserveLabel?: boolean
  children: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const searching = useMarketplaceStore((s) => s.query.trim().length > 0)
  const resolvedLabel =
    searching && !preserveLabel ? t('rail.searchPlaceholder') : (label ?? t('listing.back'))

  return (
    <div
      className={
        rise
          ? 'ui-as-integrations k-mkt-listing mx ui-as-rise'
          : 'ui-as-integrations k-mkt-listing mx'
      }
    >
      {banner ?? (
        <div className="mx-crumb-row">
          <MarketRailToggleButton />
          <nav className="mx-crumb" aria-label={t('listing.breadcrumb')}>
            <button type="button" className="mx-crumb__btn mx-crumb__btn--back" onClick={back}>
              <Icon icon={ArrowLeft01Icon} size={14} />
              <span>{resolvedLabel}</span>
            </button>
            {crumb && (
              <>
                <span className="mx-crumb__sep" aria-hidden="true">
                  /
                </span>
                {onCrumb ? (
                  <button type="button" className="mx-crumb__btn" onClick={onCrumb}>
                    {crumb}
                  </button>
                ) : (
                  <span className="mx-crumb__label">{crumb}</span>
                )}
              </>
            )}
          </nav>
        </div>
      )}
      <MarketAway>{children}</MarketAway>
    </div>
  )
}

/** A link shown by its address without the scheme, which opens as links elsewhere do. */
export function ExternalLink({ href, label }: { href: string; label?: string }) {
  const shown = href.replace(/^https?:\/\//, '').replace(/\/$/, '')
  return (
    <a className="k-mkt-link" {...sessionLinkProps(href, null)} title={href}>
      <span>{label ?? shown}</span>
      <Icon icon={LinkSquare02Icon} size={12} />
    </a>
  )
}

export function Missing({ back }: { back: () => void }) {
  const { t } = useTranslation('marketplace')
  return (
    <EmptyNote title={t('listing.missingTitle')} text={t('listing.missingText')}>
      <Button size="md" variant="secondary" onClick={back}>
        {t('listing.backToDirectory')}
      </Button>
    </EmptyNote>
  )
}

export function ListingSkeleton() {
  return (
    <div aria-hidden>
      <div className="k-mkt-head">
        <Skeleton className="k-mkt-skeleton__big" />
        <span className="k-mkt-head__title">
          <Skeleton className="k-mkt-skeleton__heading" />
          <Skeleton className="k-mkt-skeleton__line" />
        </span>
      </div>
      <div className="k-mkt-facts">
        <Skeleton className="k-mkt-skeleton__line" />
      </div>
    </div>
  )
}
