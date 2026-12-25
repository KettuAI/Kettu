// Around the page of one thing: the way back, and what stands in its place while it is read, when it
// is gone and when it could not be read.

import type { ReactNode } from 'react'
import { Alert02Icon, PackageIcon, WifiDisconnected01Icon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { cn } from '@renderer/lib/utils'
import { BackLink, MarketButton, MarketEmpty } from './market-ui'
import { MarketAway } from './parts'

export interface ItemBack {
  label: string
  onBack: () => void
}

/** The way back, and the line that says the computer the page is about is offline. */
export function ItemFrame({ back, children }: { back: ItemBack; children: ReactNode }) {
  return (
    <>
      <BackLink {...back} />
      <MarketAway>{children}</MarketAway>
    </>
  )
}

/** The page while the thing is read. */
export function ItemBones() {
  return (
    <div className="mkt-item mkt-bones mkt-item--bones" aria-hidden>
      <div className="mkt-item__top">
        <header className="mkt-hero">
          <i className="mkt-bones__tile" />
          <div>
            <i style={{ width: '44%', height: 18 }} />
            <i style={{ width: '26%', marginTop: 10 }} />
          </div>
        </header>
        <i style={{ width: '72%', marginTop: 24 }} />
      </div>
      <aside className="mkt-side">
        <div className="mkt-side__a">
          <i className="mkt-bones__go" />
          <i style={{ marginTop: 22 }} />
          <i style={{ marginTop: 22 }} />
          <i style={{ marginTop: 22, width: '70%' }} />
        </div>
      </aside>
      <div className="mkt-main">
        <i className="mkt-bones__box" />
        <i className="mkt-bones__box" />
      </div>
    </div>
  )
}

/** What the page says when there is no such thing, or it could not be read, and the ways out. */
export function ItemGone({
  icon = PackageIcon,
  title,
  line,
  children,
}: {
  icon?: IconSvgElement
  title: ReactNode
  line?: ReactNode
  children?: ReactNode
}) {
  return (
    <MarketEmpty icon={icon} title={title} line={line}>
      {children}
    </MarketEmpty>
  )
}

/** A page that could not be read, with another try. */
export function ItemUnread({
  title,
  error,
  retry,
}: {
  title: string
  error: string
  retry: () => void
}) {
  const { t } = useTranslation('common')
  return (
    <ItemGone icon={WifiDisconnected01Icon} title={title} line={error}>
      <MarketButton onClick={retry}>{t('actions.retry')}</MarketButton>
    </ItemGone>
  )
}

/** Over what the thing is: something went wrong with the copy here, with what mends it. */
export function ItemAlert({
  title,
  line,
  tone = 'amber',
  children,
}: {
  title: ReactNode
  line?: ReactNode
  tone?: 'amber' | 'red'
  children?: ReactNode
}) {
  return (
    <div className="k-alert" data-tone={tone} role="status">
      <Icon icon={Alert02Icon} size={16} />
      <div className="k-alert__body">
        <b>{title}</b>
        {line && <small data-selectable="">{line}</small>}
      </div>
      {children}
    </div>
  )
}

/** Over what the thing is: a newer version, or something else worth a look. */
export function ItemNotice({
  icon,
  title,
  line,
  warn = false,
  children,
}: {
  icon: IconSvgElement
  title: ReactNode
  line?: ReactNode
  /** Whether it waits for the user to decide. */
  warn?: boolean
  children?: ReactNode
}) {
  return (
    <div className={cn('mkt-notice', warn && 'mkt-notice--w')} role="status">
      <Icon icon={icon} size={16} />
      <div>
        <b>{title}</b>
        {line && <small>{line}</small>}
      </div>
      {children}
    </div>
  )
}
