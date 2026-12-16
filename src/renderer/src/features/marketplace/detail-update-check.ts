// On-demand, cache-bypassing update checks for installed Marketplace item detail pages.

import { listingIdOf } from '@shared/market-community'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import type { HostScope } from '@renderer/stores/host-scope'
import { updateFor } from './model'

const t = i18n.getFixedT(null, 'marketplace')

export type DetailUpdateCheckOutcome =
  'update-available' | 'up-to-date' | 'cloud-off' | 'not-marketplace' | 'failed'

/**
 * Re-queries a Kettu Marketplace listing and its standing bypassing host caches, updates store
 * state in place so Update buttons surface immediately, and reports the result via toast.
 */
export async function checkCommunityListingUpdate({
  scope,
  listingId,
  installedVersion,
  name,
  cloudOff,
}: {
  scope: HostScope
  listingId: string
  installedVersion: string | null
  name: string
  cloudOff: boolean
}): Promise<DetailUpdateCheckOutcome> {
  if (cloudOff) {
    toast(t('updates.cloudOff'), undefined, { tone: 'warning' })
    return 'cloud-off'
  }
  const market = scope.useMarketplaceStore
  await Promise.all([
    market.getState().loadCommunityInstalled(true),
    market.getState().loadCommunityListing(listingId, true),
  ])
  const state = market.getState()
  const standing = state.communityInstalled?.standings[listingId]
  const page = state.communityListings[listingId]

  if (standing?.state === 'taken-down' || page?.listing?.state === 'taken-down') {
    toast(t('community.takenDown'), undefined, { tone: 'warning' })
    return 'failed'
  }
  if (standing?.state === 'gone' || page?.listing?.state === 'gone') {
    toast(t('community.gone'), undefined, { tone: 'warning' })
    return 'failed'
  }
  if (standing?.state === 'unknown' && standing.error) {
    toast(t('updates.checkFailed', { name, error: standing.error }), undefined, {
      tone: 'warning',
    })
    return 'failed'
  }
  if (!standing && page?.error) {
    toast(t('updates.checkFailed', { name, error: page.error }), undefined, {
      tone: 'warning',
    })
    return 'failed'
  }

  const effectiveStanding =
    standing && standing.state !== 'unknown'
      ? standing
      : page?.listing?.state === 'listed'
        ? {
            state: 'listed' as const,
            current: page.listing.listing.version,
            versions: page.listing.listing.versions,
          }
        : undefined
  const nextVersion = updateFor(effectiveStanding, installedVersion)
  if (nextVersion) {
    toast(t('updates.foundVersion', { name, version: nextVersion }), undefined, {
      tone: 'success',
    })
    return 'update-available'
  }
  toast(t('updates.upToDate', { name }))
  return 'up-to-date'
}

/** Checks an installed skill against its upstream source (Kettu Marketplace, catalog, or GitHub). */
export async function checkInstalledSkillUpdate({
  scope,
  skill,
  name,
  cloudOff,
}: {
  scope: HostScope
  skill: MarketSkill
  name: string
  cloudOff: boolean
}): Promise<DetailUpdateCheckOutcome> {
  if (skill.source === 'local' || skill.source === 'plugin') {
    toast(t('updates.notFromMarketplace'))
    return 'not-marketplace'
  }
  const market = scope.useMarketplaceStore
  if (skill.source === 'kettu') {
    if (cloudOff) {
      toast(t('updates.cloudOff'), undefined, { tone: 'warning' })
      return 'cloud-off'
    }
    const listingId = listingIdOf(skill.id)
    await Promise.all([
      market.getState().checkSkillUpdates([skill.id]),
      market.getState().loadCommunityInstalled(true),
      ...(listingId ? [market.getState().loadCommunityListing(listingId, true)] : []),
    ])
    const state = market.getState()
    const info = state.skillUpdates[skill.id]
    const standing = listingId ? state.communityInstalled?.standings[listingId] : undefined
    if (info?.error) {
      toast(t('updates.checkFailed', { name, error: info.error }), undefined, {
        tone: 'warning',
      })
      return 'failed'
    }
    const nextVersion =
      (listingId ? updateFor(standing, skill.version) : null) ??
      (info?.hasUpdate ? info.latest : null)
    if (nextVersion) {
      toast(t('updates.foundVersion', { name, version: nextVersion }), undefined, {
        tone: 'success',
      })
      return 'update-available'
    }
    toast(t('updates.upToDate', { name }))
    return 'up-to-date'
  }

  await market.getState().checkSkillUpdates([skill.id])
  const info = market.getState().skillUpdates[skill.id]
  if (info?.error) {
    toast(t('updates.checkFailed', { name, error: info.error }), undefined, {
      tone: 'warning',
    })
    return 'failed'
  }
  if (info?.hasUpdate) {
    toast(
      info.latest
        ? t('updates.foundVersion', { name, version: info.latest.slice(0, 7) })
        : t('updates.found', { name }),
      undefined,
      { tone: 'success' },
    )
    return 'update-available'
  }
  toast(t('updates.upToDate', { name }))
  return 'up-to-date'
}

/** Checks an installed MCP server against its source (Kettu Marketplace or MCP registry). */
export async function checkInstalledMcpUpdate({
  scope,
  server,
  cloudOff,
}: {
  scope: HostScope
  server: MarketServer
  cloudOff: boolean
}): Promise<DetailUpdateCheckOutcome> {
  if (server.source === 'kettu') {
    const listingId = listingIdOf(server.id)
    if (listingId) {
      return checkCommunityListingUpdate({
        scope,
        listingId,
        installedVersion: server.version,
        name: server.title,
        cloudOff,
      })
    }
  }
  if (server.source === 'registry') {
    const market = scope.useMarketplaceStore
    await market.getState().loadCatalog(true)
    const state = market.getState()
    if (state.catalogError) {
      toast(
        t('updates.checkFailed', { name: server.title, error: state.catalogError }),
        undefined,
        {
          tone: 'warning',
        },
      )
      return 'failed'
    }
    const fresh = state.catalog?.sections
      .flatMap((section) => section.items)
      .find((item) => item.id === server.id)
    if (fresh?.version && server.version && fresh.version !== server.version) {
      toast(t('updates.foundVersion', { name: server.title, version: fresh.version }), undefined, {
        tone: 'success',
      })
      return 'update-available'
    }
    toast(t('updates.upToDate', { name: server.title }))
    return 'up-to-date'
  }
  toast(t('updates.notFromMarketplace'))
  return 'not-marketplace'
}
