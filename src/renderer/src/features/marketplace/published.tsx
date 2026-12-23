// Marketplace > Published: the signed-out showcase, the failed-read note, the loading skeleton and
// the small parts the listing page shares (session link, review pill, visibility, more menu).

import { useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  CheckListIcon,
  Folder01Icon,
  Globe02Icon,
  MoreHorizontalIcon,
  RefreshIcon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MineListing } from '@shared/market-publish'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { RingSpinner } from '@renderer/components/ui/spinner'
import { isWeb } from '@renderer/lib/platform'
import { cancelSignIn, signIn, useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import type { PublishedStoreHook } from '@renderer/stores/market-published'
import { knownSession, openKnownSession, VISIBILITY_ICON } from './published-model'
import { QuietNote } from './rows'
import './published.css'

export function PublishedSignedOut() {
  const { t } = useTranslation(['marketplace', 'settings'])
  const { hostId } = useHostScope()
  const status = useAccountStore((s) => s.status)
  const here = hostId === null && !isWeb
  const signingIn = here && status?.state === 'signing-in'
  const failure = here && status?.state === 'signed-out' ? status.failure : null
  const steps = [
    {
      icon: Folder01Icon,
      title: t('marketplace:yourListings.step1Title'),
      body: t('marketplace:yourListings.step1Body'),
    },
    {
      icon: CheckListIcon,
      title: t('marketplace:yourListings.step2Title'),
      body: t('marketplace:yourListings.step2Body'),
    },
    {
      icon: Globe02Icon,
      title: t('marketplace:yourListings.step3Title'),
      body: t('marketplace:yourListings.step3Body'),
    },
  ]

  return (
    <>
      <section className="mk4-acct-sec">
        <div className="mk4-acct" data-signing={signingIn ? '' : undefined}>
          <span className="mk4-acct__av" aria-hidden="true">
            {signingIn ? (
              <RingSpinner className="size-[15px] border-[1.8px] border-current/25 border-t-current" />
            ) : (
              <Icon icon={UserIcon} size={18} />
            )}
          </span>
          <div className="mk4-acct__body">
            <b>
              {signingIn
                ? t('marketplace:yourListings.signingInTitle')
                : t('marketplace:yourListings.accountCardTitle')}
            </b>
            <small>
              {signingIn
                ? t('marketplace:yourListings.signingInBody')
                : t('marketplace:yourListings.accountCardBody')}
            </small>
          </div>
          {here && (
            <span className="mk4-acct__end">
              {signingIn ? (
                <Button size="md" variant="secondary" onClick={() => void cancelSignIn()}>
                  {t('settings:account.cancel')}
                </Button>
              ) : (
                <Button size="md" variant="primary" onClick={() => void signIn()}>
                  {t('marketplace:redesign.account.signIn')}
                </Button>
              )}
            </span>
          )}
        </div>
        {failure && (
          <p role="alert" className="mk4-acct-error">
            {t(`settings:account.failures.${failure}`)}
          </p>
        )}
      </section>

      <section className="mk4-steps-sec">
        <div className="mk4-gh">
          <h2>{t('marketplace:yourListings.howTitle')}</h2>
        </div>
        <div className="mk4-steps">
          {steps.map((step) => (
            <div key={step.title} className="mk4-step">
              <span className="mk4-step__ic" aria-hidden="true">
                <Icon icon={step.icon} size={15} />
              </span>
              <b>{step.title}</b>
              <p>{step.body}</p>
            </div>
          ))}
        </div>
      </section>
    </>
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
