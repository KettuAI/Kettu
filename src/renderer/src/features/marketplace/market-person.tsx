// Who made something: a round picture for a person, a rounded square for a company, and the name
// beside it, which opens everything they made.

import type { CSSProperties } from 'react'
import { CheckmarkBadge01Icon, UserIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { BrandIcon } from '@renderer/components/brand'
import { cn } from '@renderer/lib/utils'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { usePersonPicture } from './people-data'
import { tileColorFor } from './tile-art'
import { ItemTile } from './tiles'
import type { Maker } from './makers'

/** Their picture, their company's mark, or the first letter of the name on a color of their own. */
export function MakerAvatar({ maker, size = 16 }: { maker: Maker; size?: number }) {
  const picture = usePersonPicture(maker.avatar ?? null)
  const style = {
    '--av': `${size}px`,
    '--hue': tileColorFor(maker.key ?? maker.name),
  } as CSSProperties
  return (
    <span
      className="mkt-av"
      data-org={maker.shape === 'org' ? '' : undefined}
      data-mark={maker.kettu ? 'kettu' : maker.mark ? '' : undefined}
      data-picture={picture ? '' : undefined}
      style={style}
      aria-hidden
    >
      {maker.kettu ? (
        <BrandIcon icon="kettu" size={Math.ceil(size * 1.07)} />
      ) : picture ? (
        <img src={picture} alt="" draggable={false} />
      ) : maker.mark ? (
        <ItemTile subject={maker.mark} />
      ) : (
        (Array.from(maker.name.trim())[0] ?? '?').toUpperCase()
      )}
    </span>
  )
}

/** Someone who gave or wrote without their name. */
export function NobodyAvatar({ size = 16 }: { size?: number }) {
  return (
    <span
      className="mkt-av"
      style={{ '--av': `${size}px`, '--hue': 'var(--tile-slate)' } as CSSProperties}
      aria-hidden
    >
      <Icon icon={UserIcon} size={Math.round(size * 0.56)} />
    </span>
  )
}

export function MakerName({ maker, badge = 13 }: { maker: Maker; badge?: number }) {
  const { t } = useTranslation('marketplace')
  return (
    <>
      {maker.name}
      {maker.verified && (
        <i title={t('market.person.verified')}>
          <Icon icon={CheckmarkBadge01Icon} size={badge} />
        </i>
      )}
    </>
  )
}

/** The line saying who made something; it opens everything they made. */
export function MadeBy({
  maker,
  tab,
  size = 16,
  className,
}: {
  maker: Maker | null
  tab?: MarketplaceTab
  size?: number
  className?: string
}) {
  const { t } = useTranslation('marketplace')
  if (!maker) return null
  const inside = (
    <>
      <MakerAvatar maker={maker} size={size} />
      <span className="mkt-by-name">
        <MakerName maker={maker} />
      </span>
    </>
  )
  const { page } = maker
  if (page === null) return <span className={cn('mkt-by', className)}>{inside}</span>
  return (
    <button
      type="button"
      className={cn('mkt-by', className)}
      title={t('market.person.seeWorks', { name: maker.name })}
      onClick={(event) => {
        event.stopPropagation()
        openMarketplace({ item: page, tab })
      }}
    >
      {inside}
    </button>
  )
}
