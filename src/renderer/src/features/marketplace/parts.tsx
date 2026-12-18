// The parts every listing shares: its frame with Back/breadcrumb, links, and loading/missing states.

import type { ReactNode } from 'react'
import { ArrowLeft01Icon, LinkSquare02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { AwayContent, WindowHostAway } from '@renderer/features/shell/window-host-away'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostAway } from '@renderer/stores/window-host'

/**
 * What the page shows of its host, greyed and out of reach while that host is offline, under the
 * notice that says whether it is what was last read.
 */
export function MarketAway({ children }: { children: ReactNode }) {
  const { hostId, useMarketplaceStore } = useHostScope()
  const away = useHostAway(hostId) !== null
  const read = useMarketplaceStore(
    (s) => s.catalog !== null || s.skills !== null || s.plugins !== null,
  )
  return (
    <>
      <WindowHostAway hostId={hostId} read={read} className="mb-4" />
      <AwayContent away={away}>{children}</AwayContent>
    </>
  )
}

/** A listing's frame: the column and breadcrumb (< Discover / MCP servers), or a custom banner. */
export function ListingFrame({
  back,
  label,
  crumb,
  onCrumb,
  rise,
  banner,
  children,
}: {
  back: () => void
  label?: string
  /** Optional kind segment shown after `/` in the breadcrumb (e.g. "MCP servers", "Skills"). */
  crumb?: string | null
  /** Clicking the kind segment jumps directly to that kind tab when provided. */
  onCrumb?: () => void
  rise?: boolean
  /** Shown in place of the breadcrumb, with its own way out. */
  banner?: ReactNode
  children: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  return (
    <div
      className={
        rise
          ? 'ui-as-integrations k-mkt-listing mx ui-as-rise'
          : 'ui-as-integrations k-mkt-listing mx'
      }
    >
      {banner ?? (
        <nav className="mx-crumb" aria-label={t('listing.breadcrumb')}>
          <button type="button" className="mx-crumb__btn mx-crumb__btn--back" onClick={back}>
            <Icon icon={ArrowLeft01Icon} size={14} />
            <span>{label ?? t('listing.back')}</span>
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
      )}
      <MarketAway>{children}</MarketAway>
    </div>
  )
}

/** A link shown by its address without the scheme; main opens it in the system browser. */
export function ExternalLink({ href }: { href: string }) {
  const shown = href.replace(/^https?:\/\//, '').replace(/\/$/, '')
  return (
    <a className="k-mkt-link" href={href} target="_blank" rel="noreferrer" title={href}>
      <span>{shown}</span>
      <Icon icon={LinkSquare02Icon} size={12} />
    </a>
  )
}

export function Missing({ back }: { back: () => void }) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="ui-as-empty">
      <b className="ui-as-empty__title">{t('listing.missingTitle')}</b>
      <p className="ui-as-empty__text">{t('listing.missingText')}</p>
      <Button size="md" variant="secondary" onClick={back}>
        {t('listing.backToDirectory')}
      </Button>
    </div>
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
