// The parts every listing shares: its frame with Back, links, and its loading and missing states.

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

/** A listing's frame: the column, and Back to the directory, or to `label` when given. */
export function ListingFrame({
  back,
  label,
  rise,
  banner,
  children,
}: {
  back: () => void
  label?: string
  rise?: boolean
  /** Shown in place of Back, with its own way out. */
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
        <button type="button" className="mx-back" onClick={back}>
          <Icon icon={ArrowLeft01Icon} size={14} />
          {label ?? t('listing.back')}
        </button>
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
