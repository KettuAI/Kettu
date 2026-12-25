// Publish: everything the account put on the Marketplace and how it is doing, what people say about
// it, and the tips it got.

import { useEffect, useState, type CSSProperties } from 'react'
import { UserIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isPublishedReadyForAccount, type ReadyMarketPublished } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { cancelSignIn, signIn, useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import type { PublishedStoreHook } from '@renderer/stores/market-published'
import { ItemAlert, ItemUnread } from './item-frame'
import { useMyMaker } from './use-my-account'
import { MadeBy } from './market-person'
import { MarketButton, PageHeading } from './market-ui'
import { usePeople } from './people-data'
import { openPublishSheet } from './publish-flow'
import { showPublishTab, usePublishView } from './publish-view'
import { MyFeedback, MyTips } from './publisher-inbox'
import { usePublishedStore } from './published-hooks'
import { Works, WorksBones } from './published-works'
import { MarketAway } from './parts'
import './market-publish.css'

export function YourListingsPage() {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const localAccountKey = useAccountStore((s) =>
    s.status?.state === 'signed-in'
      ? `${s.status.state}:${s.status.account.id}:${s.status.account.email}`
      : (s.status?.state ?? null),
  )
  const store = usePublishedStore()
  const account = store((s) => s.account)
  const published = store((s) => s.published)
  const error = store((s) => s.error)

  const reloadAccountKey = hostId === null ? localAccountKey : null
  useEffect(() => {
    void store.getState().loadAccount()
  }, [store, reloadAccountKey])
  // By who it is: every read answers with an account of its own, which is no reason to read again.
  const accountKey = account ? `${account.email}:${account.name ?? ''}` : null
  useEffect(() => {
    if (accountKey !== null) void store.getState().load()
  }, [store, accountKey])

  const ready = isPublishedReadyForAccount(account, published) ? published : null
  return (
    <MarketAway>
      {account === null ? (
        <SignedOut />
      ) : ready ? (
        <Published published={ready} error={ready.error ?? error} store={store} />
      ) : (
        <>
          <PageHeading title={t('market.publish.title')} />
          {error ? (
            <ItemUnread
              title={t('market.publish.unread')}
              error={error}
              retry={() => void store.getState().load()}
            />
          ) : (
            <WorksBones />
          )}
        </>
      )}
    </MarketAway>
  )
}

/** Publishing is the one thing that takes an account; the page says so and offers to sign in. */
function SignedOut() {
  const { t } = useTranslation(['marketplace', 'settings'])
  const { hostId } = useHostScope()
  const status = useAccountStore((s) => s.status)
  // Another computer's account is signed in to there.
  const here = hostId === null && !isWeb
  const signingIn = here && status?.state === 'signing-in'
  const failure = here && status?.state === 'signed-out' ? status.failure : null
  return (
    <div className="mkt-none mkt-none--t">
      <span
        className="mkt-av"
        style={{ '--av': '40px', '--hue': 'var(--tile-sky)' } as CSSProperties}
        aria-hidden
      >
        <Icon icon={UserIcon} size={20} />
      </span>
      <b>
        {t(
          signingIn
            ? 'marketplace:yourListings.signingInTitle'
            : 'marketplace:market.publish.signedOut',
        )}
      </b>
      <p>
        {t(
          signingIn
            ? 'marketplace:yourListings.signingInBody'
            : 'marketplace:market.publish.signedOutLine',
        )}
      </p>
      {here && (
        <div>
          {signingIn ? (
            <MarketButton onClick={() => void cancelSignIn()}>
              {t('settings:account.cancel')}
            </MarketButton>
          ) : (
            <MarketButton look="main" onClick={() => void signIn()}>
              {t('marketplace:market.publish.signIn')}
            </MarketButton>
          )}
        </div>
      )}
      {failure && (
        <p role="alert" className="mkt-refused">
          {t(`settings:account.failures.${failure}`)}
        </p>
      )}
    </div>
  )
}

function Published({
  published,
  error,
  store,
}: {
  published: ReadyMarketPublished
  error: string | null
  store: PublishedStoreHook
}) {
  const { t } = useTranslation('marketplace')
  const maker = useMyMaker()
  const tab = usePublishView((s) => s.tab)
  const { data: feedback } = usePeople({ do: 'my-issues' })
  const [busy, setBusy] = useState(false)
  const { mine } = published
  const listings = mine?.listings ?? []
  const counted = listings.filter((listing) => listing.visibility !== 'private')
  const installs = counted.reduce((sum, listing) => sum + listing.installs.total, 0)
  const week = counted.reduce((sum, listing) => sum + listing.installs.week, 0)
  const said = (value: number) => value.toLocaleString(currentLocale())
  const unanswered = feedback?.unanswered ?? 0
  const numbers = {
    count: listings.length,
    value: said(listings.length),
    installs: said(installs),
    week: said(week),
  }
  return (
    <>
      <PageHeading
        title={t('market.publish.title')}
        line={
          <>
            <MadeBy maker={maker} size={18} />
            {listings.length > 0 && (
              <>
                <span>·</span>
                <span>
                  {week > 0
                    ? t('market.publish.numbers', numbers)
                    : t('market.publish.numbersPlain', numbers)}
                </span>
              </>
            )}
          </>
        }
        end={
          <MarketButton look="main" className="mkt-b--l" onClick={() => openPublishSheet()}>
            {t('market.publish.new')}
          </MarketButton>
        }
      />
      <div className="mkt-tabs">
        <SegmentedControl
          aria-label={t('market.publish.title')}
          variant="tray"
          kind="tabs"
          value={tab}
          onChange={showPublishTab}
          options={[
            { value: 'works', label: t('market.publish.works') },
            {
              value: 'talk',
              label: [t('market.item.tabFeedback'), unanswered > 0 && said(unanswered)]
                .filter(Boolean)
                .join(' '),
            },
            { value: 'tips', label: t('market.tips.title') },
          ]}
        />
      </div>
      <div className="mkt-list" data-tab={tab}>
        {error && tab === 'works' && (
          <ItemAlert title={t('market.publish.unread')} line={error}>
            <MarketButton
              busy={busy}
              onClick={() => {
                setBusy(true)
                void store
                  .getState()
                  .load()
                  .finally(() => setBusy(false))
              }}
            >
              {t('publishFlow.sheet.error.again')}
            </MarketButton>
          </ItemAlert>
        )}
        {tab === 'works' ? (
          mine && <Works published={published} feedback={feedback?.items ?? []} />
        ) : tab === 'talk' ? (
          <MyFeedback />
        ) : (
          <MyTips />
        )}
      </div>
    </>
  )
}
