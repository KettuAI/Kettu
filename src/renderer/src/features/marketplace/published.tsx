// Marketplace > Published: the signed-out showcase, the failed-read note, the loading skeleton and
// the small parts the listing page shares (session link, review pill, visibility, more menu).

import { useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  ChartIncreaseIcon,
  LockIcon,
  MoreHorizontalIcon,
  RefreshIcon,
  Upload04Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MineListing } from '@shared/market-publish'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { isWeb } from '@renderer/lib/platform'
import { cancelSignIn, signIn, useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import type { PublishedStoreHook } from '@renderer/stores/market-published'
import { openSettingsRow } from '@renderer/stores/view'
import { knownSession, openKnownSession, VISIBILITY_ICON } from './published-model'
import { QuietNote } from './rows'
import './published.css'

export function PublishedSignedOut() {
  const { t } = useTranslation(['marketplace', 'settings'])
  const { hostId } = useHostScope()
  const cloudOff = useCloudOffHere()
  const status = useAccountStore((s) => s.status)
  const here = hostId === null && !isWeb
  const cards = [
    {
      icon: Upload04Icon,
      title: t('marketplace:redesign.signedOut.card1Title'),
      body: t('marketplace:redesign.signedOut.card1Body'),
    },
    {
      icon: LockIcon,
      title: t('marketplace:redesign.signedOut.card2Title'),
      body: t('marketplace:redesign.signedOut.card2Body'),
    },
    {
      icon: ChartIncreaseIcon,
      title: t('marketplace:redesign.signedOut.card3Title'),
      body: t('marketplace:redesign.signedOut.card3Body'),
    },
  ]

  return (
    <div className="mx-empty mx-empty--signedout">
      <span className="mx-av" data-size="lg" data-tone="plain" aria-hidden="true">
        <Icon icon={UserIcon} size={26} />
      </span>
      <h2>{t('marketplace:redesign.signedOut.title')}</h2>
      <p>
        {cloudOff
          ? t('marketplace:community.servicesOff')
          : t('marketplace:redesign.signedOut.body')}
      </p>
      <div className="mx-empty__acts">
        {cloudOff ? (
          here && (
            <Button
              size="md"
              variant="primary"
              onClick={() => openSettingsRow('general', null, 'cloud')}
            >
              {t('marketplace:community.openSettings')}
            </Button>
          )
        ) : here && status?.state === 'signing-in' ? (
          <>
            <Button size="md" variant="primary" onClick={() => void signIn()}>
              {t('marketplace:community.openAgain')}
            </Button>
            <Button size="md" variant="secondary" onClick={() => void cancelSignIn()}>
              {t('settings:account.cancel')}
            </Button>
          </>
        ) : here ? (
          <>
            <Button size="md" variant="primary" onClick={() => void signIn()}>
              {t('marketplace:redesign.account.signIn')}
            </Button>
            <Button size="md" variant="secondary" onClick={() => void signIn()}>
              {t('marketplace:redesign.signedOut.createAccount')}
            </Button>
          </>
        ) : null}
      </div>
      <div className="mx-signin">
        {cards.map((card) => (
          <div key={card.title}>
            <Icon icon={card.icon} size={18} />
            <b>{card.title}</b>
            <small>{card.body}</small>
          </div>
        ))}
      </div>
    </div>
  )
}

export function ReadFailed({
  error,
  store,
  quiet,
}: {
  error: string
  store: PublishedStoreHook
  quiet?: boolean
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const [busy, setBusy] = useState(false)
  return (
    <div className={quiet ? 'k-mkt-notes' : 'k-mkt-notes k-pub-failed'}>
      <QuietNote
        action={
          <Button
            size="md"
            variant="ghost"
            loading={busy}
            icon={<Icon icon={RefreshIcon} size={14} />}
            onClick={() => {
              setBusy(true)
              void store
                .getState()
                .load()
                .finally(() => setBusy(false))
            }}
          >
            {t('common:actions.retry')}
          </Button>
        }
      >
        {t('marketplace:published.readFailed', { error })}
      </QuietNote>
    </div>
  )
}

export function PublishedSkeleton() {
  return (
    <div aria-busy className="k-pub-skeleton">
      <Skeleton className="k-pub-skeleton__card" />
      <Skeleton className="k-mkt-skeleton__title" />
      <Skeleton className="k-pub-skeleton__table" />
    </div>
  )
}

/** Shared helpers kept exported for published-listing.tsx. */
export function SessionLink({
  sessionId,
  title,
}: {
  sessionId: string | null | undefined
  title: string
}) {
  if (!knownSession(sessionId)) return <span className="k-pub-session">{title}</span>
  return (
    <button type="button" className="k-pub-link" onClick={() => openKnownSession(sessionId)}>
      {title}
    </button>
  )
}

export function ReviewPill({ held }: { held: boolean }) {
  const { t } = useTranslation('marketplace')
  return held ? (
    <StatePill tone="attention">{t('published.review.waiting')}</StatePill>
  ) : (
    <StatePill tone="danger">
      <Icon icon={Alert02Icon} size={12} />
      {t('published.review.refused')}
    </StatePill>
  )
}

export function Visibility({
  listing,
}: {
  listing: Pick<MineListing, 'visibility' | 'takenDown'>
}) {
  const { t } = useTranslation('marketplace')
  if (listing.takenDown) {
    return (
      <span className="k-pub-vis" data-v="taken-down">
        <Icon icon={Alert02Icon} size={13} />
        {t('published.visibility.takenDown')}
      </span>
    )
  }
  return (
    <span className="k-pub-vis" data-v={listing.visibility}>
      <Icon icon={VISIBILITY_ICON[listing.visibility]} size={13} />
      {t(`published.visibility.${listing.visibility}`)}
    </span>
  )
}

export function MoreMenu({ label, items }: { label: string; items: MenuItem[] }) {
  return (
    <Dropdown
      align="end"
      className="k-mkt-add"
      items={items}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="k-mkt-icon-btn"
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
        >
          <Icon icon={MoreHorizontalIcon} size={16} />
        </button>
      )}
    />
  )
}

export function StatePill({
  tone,
  children,
}: {
  tone?: 'success' | 'danger' | 'attention'
  children: ReactNode
}) {
  return (
    <span className="k-pub-state" data-tone={tone}>
      {children}
    </span>
  )
}
