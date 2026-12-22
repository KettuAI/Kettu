// What a repository needs before it can be published to others, with the way on: Kettu's GitHub App
// installed on it, GitHub connected to the account, or the listing its folder already is.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace, openSettings } from '@renderer/stores/view'
import { INSTALLATIONS_URL, openPage, type GithubNeed } from './github-need-model'
import { usePublishedStore } from './published-hooks'
import { publishedItem } from './published-keys'

/** The button that does what `need` asks for; none when nothing here can. */
export function GithubNeedAction({
  need,
  onOnlyYou,
  onLeave,
}: {
  need: GithubNeed
  /** Publishes it for only the publisher instead, where that can still be picked. */
  onOnlyYou?: () => void
  /** Called before another page opens in place of this one. */
  onLeave: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const store = usePublishedStore()
  const manageUrl = useAccountStore((s) =>
    s.status?.state === 'signed-in' ? s.status.manageUrl : null,
  )
  const [busy, setBusy] = useState(false)
  const openListing = (id: string) => {
    onLeave()
    openMarketplace({ item: publishedItem(id), tab: 'published' })
  }
  const claim = async (id: string) => {
    setBusy(true)
    try {
      const listing = await scope.request('market.claimListing', { id })
      toast(t('githubSource.claimed', { name: listing.name }), undefined, { tone: 'success' })
      await store.getState().load()
      openListing(listing.id)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }
  const { listing, claim: theirs } = need
  const action =
    need.code === 'github_app_not_installed' || need.code === 'github_revoked'
      ? {
          label:
            need.code === 'github_revoked'
              ? t('githubSource.reauthorize')
              : t('githubSource.install'),
          run: () => openPage(need.installUrl ?? INSTALLATIONS_URL),
        }
      : need.code === 'github_not_linked'
        ? {
            label: t('githubSource.connect'),
            run: () => (manageUrl ? openPage(manageUrl) : openSettings('account')),
          }
        : need.code === 'github_permission' && onOnlyYou
          ? { label: t('githubSource.onlyYou'), run: onOnlyYou }
          : listing
            ? { label: t('githubSource.openListing'), run: () => openListing(listing) }
            : theirs
              ? { label: t('githubSource.claim'), run: () => void claim(theirs.listing) }
              : null
  return action ? (
    <Button size="sm" variant="secondary" loading={busy} onClick={action.run}>
      {action.label}
    </Button>
  ) : null
}
