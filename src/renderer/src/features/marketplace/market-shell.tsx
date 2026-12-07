// Page header, top-right @handle chip (D1), and the two-space Discover / Installed segmented bar.

import { useEffect, type ReactNode } from 'react'
import { UserCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { reviewVersions } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { identityOf } from '@renderer/features/account/model'
import { useAccountStore } from '@renderer/stores/account'
import { useSettingsStore } from '@renderer/stores/settings'
import { setMarketplaceTab } from '@renderer/stores/view'
import { useAttentionSummary } from './hooks'
import { usePublishedStore } from './published-hooks'

export type MarketSpace = 'discover' | 'installed' | 'you'

/** Top-right @handle chip when signed in (with orange dot when something needs you), else Sign in. */
export function AccountChip({ active }: { active: boolean }) {
  const { t } = useTranslation('marketplace')
  const accountStatus = useAccountStore((s) => s.status)
  const hideAccount = useSettingsStore((s) => s.settings.privacy.hideAccount)
  const publishedStore = usePublishedStore()
  const hostAccount = publishedStore((s) => s.account)
  const published = publishedStore((s) => s.published)

  useEffect(() => {
    const state = publishedStore.getState()
    if (state.account === undefined) void state.loadAccount()
    else if (state.account && !state.published && !state.loading) void state.load()
  }, [publishedStore, hostAccount])

  const identity = identityOf(accountStatus)
  const signedIn = identity.signedIn || Boolean(hostAccount)

  // Orange dot when a published version was refused or an agent prepared a draft to review.
  const needsYou = (() => {
    if (!published) return false
    if (published.drafts.length > 0) return true
    const listings = published.mine?.listings ?? []
    return listings.some((listing) => reviewVersions(listing).some((v) => v.status === 'refused'))
  })()

  if (!signedIn) {
    return (
      <button
        type="button"
        className="mx-me"
        aria-current={active ? 'page' : undefined}
        onClick={() => setMarketplaceTab('published')}
      >
        <span className="mx-av" data-tone="plain" aria-hidden="true">
          <Icon icon={UserCircleIcon} size={14} />
        </span>
        <span className="mx-me__label">{t('redesign.account.signIn')}</span>
      </button>
    )
  }

  const handle = published?.mine?.publisher?.handle
  const label = hideAccount
    ? t('redesign.account.you')
    : handle
      ? `@${handle}`
      : hostAccount?.name?.trim() ||
        identity.name ||
        hostAccount?.email.split('@')[0] ||
        t('redesign.account.you')
  const initial = (
    handle?.charAt(0) ||
    identity.initial ||
    hostAccount?.name?.trim().charAt(0) ||
    hostAccount?.email.charAt(0) ||
    '?'
  ).toUpperCase()

  return (
    <button
      type="button"
      className="mx-me"
      aria-current={active ? 'page' : undefined}
      aria-label={
        needsYou
          ? t('redesign.account.openNeedsYou', { label })
          : t('redesign.account.open', { label })
      }
      onClick={() => setMarketplaceTab('published')}
    >
      <span className="mx-av" aria-hidden="true">
        {identity.avatar && !hideAccount ? (
          <img src={identity.avatar} alt="" draggable={false} />
        ) : (
          initial
        )}
      </span>
      <span className="mx-me__label">{label}</span>
      {needsYou && <span className="mx-dot" aria-hidden="true" />}
    </button>
  )
}

/** Marketplace title row + sticky two-space Discover / Installed bar. */
export function MarketShellHeader({ space, end }: { space: MarketSpace; end?: ReactNode }) {
  const { t } = useTranslation('marketplace')
  const attention = useAttentionSummary()
  const count = attention.needsAttention

  return (
    <>
      <div className="mx-head">
        <h1 className="ui-as-page-title">{t('page.title')}</h1>
        <AccountChip active={space === 'you'} />
      </div>
      <div className="mx-bar">
        <div className="mx-seg" role="tablist" aria-label={t('page.title')}>
          <button
            type="button"
            role="tab"
            aria-selected={space === 'discover'}
            onClick={() => {
              if (space !== 'discover') setMarketplaceTab('all')
            }}
          >
            {t('v2.spaces.discover')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={space === 'installed'}
            onClick={() => setMarketplaceTab('installed')}
          >
            <span>{t('v2.spaces.installed')}</span>
            {count > 0 && (
              <span
                className="mx-count"
                aria-label={t('redesign.installed.needsAttentionCount', { count })}
              >
                {count}
              </span>
            )}
          </button>
        </div>
        {end && <div className="mx-bar__end">{end}</div>}
      </div>
    </>
  )
}
