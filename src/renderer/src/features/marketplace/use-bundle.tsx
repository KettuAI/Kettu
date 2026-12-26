// The Install and the Update of a server that comes as a bundle, with the dialog each may open.

import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { communityName, kettuId, type BundlePlan } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import type { MarketServer } from '@shared/marketplace'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { installServer, updateCommunityServer } from './actions'
import { useInstalling } from './hooks'
import { EMPTY_BUNDLE_KEYS, notDownloaded, commit, cancel } from './bundle-stage'
import { BundleDialog } from './bundle-install'

export interface BundleJob {
  /** What it is doing now, in a word; null while there is nothing under way. */
  busy: 'checking' | 'installing' | null
  start: () => void
  dialog: ReactNode
}

/** A bundle listing's Install: staged on the host for review before installing. */
export function useBundleInstall(listing: MarketListing, tile?: ReactNode): BundleJob {
  const { t, i18n } = useTranslation('marketplace')
  const name = communityName(listing, i18n.language)
  const scope = useHostScope()
  const installing = useInstalling(kettuId(listing.id))
  const [preparing, setPreparing] = useState(false)
  const [plan, setPlan] = useState<BundlePlan | null>(null)
  const start = async () => {
    setPreparing(true)
    try {
      setPlan(await scope.request('market.bundlePrepare', { id: listing.id }))
    } catch (e) {
      notDownloaded(t('toast.installFailed', { name, error: errorMessage(e) }), e, start)
    } finally {
      setPreparing(false)
    }
  }
  return {
    busy: preparing ? 'checking' : installing ? 'installing' : null,
    start: () => void start(),
    dialog: plan && (
      <BundleDialog
        plan={plan}
        tile={tile}
        onClose={() => {
          cancel(scope, plan)
          setPlan(null)
        }}
        onDone={(values) => {
          setPlan(null)
          void commit(scope, plan, values).then(
            (made) => made && installServer(scope, made.server, 'all', made.env),
          )
        }}
      />
    ),
  }
}

/**
 * A kept bundle server's Update: the new version is staged, and installed at once with the
 * values it took before unless it asks for a new one, which the dialog then asks for.
 */
export function useBundleUpdate(kept: MarketServer, tile?: ReactNode): BundleJob {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const keys = scope.useMarketplaceStore((s) => s.keys?.[kept.id] ?? EMPTY_BUNDLE_KEYS)
  const listingId = kept.id.slice('kettu:'.length)
  const [busy, setBusy] = useState<BundleJob['busy']>(null)
  const [plan, setPlan] = useState<BundlePlan | null>(null)
  const finish = async (staged: BundlePlan, values: Record<string, string>) => {
    setBusy('installing')
    try {
      const done = await commit(scope, staged, values)
      if (done) await updateCommunityServer(scope, kept, done.server, done.env)
    } finally {
      setBusy(null)
    }
  }
  const start = async () => {
    setBusy('checking')
    let staged: BundlePlan
    try {
      staged = await scope.request('market.bundlePrepare', { id: listingId })
    } catch (e) {
      const message = t('toast.updateFailed', { name: kept.title, error: errorMessage(e) })
      notDownloaded(message, e, start)
      setBusy(null)
      return
    }
    setBusy(null)
    if (staged.blocked) return setPlan(staged)
    const values = { ...staged.previous }
    const asks = staged.inputs.some((input) =>
      input.env
        ? input.required && !keys.includes(input.env)
        : input.required && !values[input.key]?.trim() && !input.default,
    )
    if (asks) setPlan(staged)
    else await finish(staged, values)
  }
  return {
    busy,
    start: () => void start(),
    dialog: plan && (
      <BundleDialog
        plan={plan}
        tile={tile}
        keptKeys={keys}
        onClose={() => {
          cancel(scope, plan)
          setPlan(null)
        }}
        onDone={(values) => {
          setPlan(null)
          void finish(plan, values)
        }}
      />
    ),
  }
}
