// The updates Marketplace > Installed can apply in one go, for one computer: what is out of date
// across every kind, and a runner that applies them and tells the person how it went.

import { installedTextOf, type InstalledText } from './installed-text'
import { cardName, type InstalledCard } from '@shared/market-cards'
import { listingIdOf, type CommunityStanding } from '@shared/market-community'
import { type MarketServer, type MarketSkill, type SkillUpdateInfo } from '@shared/marketplace'
import {
  executeBatchUpdates,
  isSkippedUpdateVersion,
  mapThemeMarketplaceUpdateOutcome,
  skillUpdateTargetVersion,
  type BatchUpdateOutcome,
  type MarketplaceUpdateKind,
} from '@shared/marketplace-updates'
import { nativePluginLocaleText, type NativePluginRecord } from '@shared/native-plugins'
import type { InstalledKettuPlugin } from '@shared/plugins'
import type { InstalledTheme } from '@shared/themes'
import type { WireWorkflowEntry } from '@shared/workflow'
import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { ComputerFacts, ComputerThing } from '@shared/marketplace-computers'
import { toast } from '@renderer/components/ui/toast'
import type { useReason } from '@renderer/features/settings/theme-reason'
import { requestThemeReplace } from '@renderer/features/settings/theme-replace-store'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import {
  installMarketplaceThemeOnHost,
  replaceThemeOnHost,
  type HostScope,
} from '@renderer/stores/host-scope'
import { installCard, NO_CARDS, useMarketCardsStore } from '@renderer/stores/market-cards'
import { openMarketplace } from '@renderer/stores/view'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'
import { updateCommunityServer, updateCommunitySkill, updateManagedSkill } from './actions'
import { updateKeyOf, type ThingRead } from './computer-things'
import { type MarketplaceT } from './installed-common'
import { asksFirst, keptItemKey, updateFor } from './model'
import { readScope } from './multi-host'
import { useNativePluginsStore } from './native-plugin-hooks'
import { applyAvailablePluginUpdate } from './plugin-actions'
import { readSkippedUpdates } from './skipped-updates-store'

/** One update that Update all can apply. */
export interface UpdateCandidate {
  key: string
  kind: MarketplaceUpdateKind
  name: string
  /** The version that is here and the one it would become, where its source has versions. */
  from?: string | null
  to?: string | null
  /** Opaque target version token used to persist "skip this version" (including commit SHAs). */
  skipVersion?: string | null
  run: () => Promise<BatchUpdateOutcome>
}

/** What a computer has installed and what it knows of newer versions. */
export interface UpdateSources {
  scope: HostScope
  locale: string
  t: MarketplaceT
  /** Spread into the link that opens a page, so it opens that computer's copy. */
  pinHost?: { hostId?: string | null }
  standings: Readonly<Record<string, CommunityStanding>> | undefined
  nativeInstalled: readonly NativePluginRecord[]
  plugins: readonly InstalledKettuPlugin[] | null
  skills: readonly MarketSkill[]
  skillUpdates: Readonly<Record<string, SkillUpdateInfo>>
  servers: readonly MarketServer[]
  texts: InstalledText
  workflows: readonly WireWorkflowEntry[]
  cards: readonly InstalledCard[]
  /** Themes follow the account, so a list across computers leaves them out. */
  themes?: readonly InstalledTheme[]
  /** When provided, only active themes are included in Update all and the Todo panel. */
  activeThemeIds?: ReadonlySet<string> | readonly string[] | null
  /** Skipped update target versions keyed by canonical update key. */
  skippedUpdates?: Readonly<Record<string, string>> | null
  cloudOff?: boolean
  themeReason?: ReturnType<typeof useReason>
}

/** Builds a theme update candidate for an installed Marketplace theme, or null if up to date. */
export function buildThemeUpdateCandidate(
  src: Pick<UpdateSources, 'scope' | 'standings' | 'texts' | 't' | 'cloudOff' | 'themeReason'>,
  theme: InstalledTheme,
): UpdateCandidate | null {
  if (src.cloudOff || !src.themeReason) return null
  const listingId = theme.marketplace?.listingId
  if (!listingId) return null
  const nextVer = updateFor(src.standings?.[listingId], theme.marketplace!.version)
  if (!nextVer) return null
  const { scope, texts, themeReason } = src
  return {
    key: `theme:${theme.id}`,
    kind: 'themes',
    name: texts.theme(theme).name,
    from: theme.marketplace!.version,
    to: nextVer,
    skipVersion: nextVer,
    run: async () => {
      const warn = (error: string) =>
        toast(
          src.t('marketplace:toast.updateFailed', { name: texts.theme(theme).name, error }),
          undefined,
          { tone: 'warning' },
        )
      const result = await installMarketplaceThemeOnHost(scope.hostId, listingId, {
        update: true,
      })
      const outcome = mapThemeMarketplaceUpdateOutcome(result.status)
      if (result.status === 'installed') {
        void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
      } else if (result.status === 'conflict') {
        // The theme here was changed or came from elsewhere: replacing it is asked first.
        requestThemeReplace(result, (token) => {
          replaceThemeOnHost(scope.hostId, token)
            .then((replaced) => {
              if (replaced.status === 'installed') {
                void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
              } else if (replaced.status === 'failed') {
                warn(themeReason(replaced.error))
              }
            })
            .catch((error: unknown) => warn(errorMessage(error)))
        })
      } else if (result.status === 'failed') {
        warn(themeReason(result.error))
      }
      return outcome
    },
  }
}

/** The routine updates across every kind that Update all applies, each once. */
export function collectUpdateCandidates(src: UpdateSources): UpdateCandidate[] {
  const { scope, texts, skippedUpdates } = src
  const standings = src.standings
  const activeThemes = src.activeThemeIds
    ? src.activeThemeIds instanceof Set
      ? src.activeThemeIds
      : new Set(src.activeThemeIds)
    : null
  const list: UpdateCandidate[] = []
  const seen = new Set<string>()

  for (const native of src.nativeInstalled) {
    if (
      !native.enabled ||
      native.installState !== 'installed' ||
      !native.updateAvailable ||
      native.updateDeferred
    ) {
      continue
    }
    const key = `native:${native.id}`
    const targetVer = native.latestVersion ?? native.manifest.version
    if (isSkippedUpdateVersion(skippedUpdates, key, targetVer)) continue
    if (!seen.has(key)) {
      seen.add(key)
      const nativeText = nativePluginLocaleText(native.manifest, src.locale)
      list.push({
        key,
        kind: 'plugins',
        name: nativeText.title,
        from: native.installedVersion ?? null,
        to: targetVer,
        skipVersion: targetVer,
        run: async () => {
          if ((native.activeSessionCount ?? 0) > 0) {
            await window.kettu.nativePlugins.deferUpdate(native.id, true)
            return 'deferred'
          }
          await window.kettu.nativePlugins.update(native.id)
          return 'updated'
        },
      })
    }
  }

  for (const plugin of src.plugins ?? []) {
    if (!plugin.enabled || plugin.held || !plugin.availableUpdate) continue
    const key = `plugin:${plugin.id}`
    if (!seen.has(key)) {
      seen.add(key)
      list.push({
        key,
        kind: 'plugins',
        name: texts.plugin(plugin).name,
        from: plugin.contents.version,
        to: plugin.availableUpdate.version,
        skipVersion: plugin.availableUpdate.version ?? plugin.availableUpdate.revision,
        run: () => applyAvailablePluginUpdate(scope, plugin, undefined, { silentSuccess: true }),
      })
    }
  }

  for (const skill of src.skills) {
    if (!skill.on) continue
    const targetVer = skillUpdateTargetVersion(skill, src.skillUpdates[skill.id], standings)
    if (!targetVer) continue
    const key = `skill:${skill.id}`
    if (isSkippedUpdateVersion(skippedUpdates, key, targetVer)) continue
    const listingId = skill.source === 'kettu' ? listingIdOf(skill.id) : null
    const communityVer = listingId ? updateFor(standings?.[listingId], skill.version) : null
    if (!seen.has(key)) {
      seen.add(key)
      list.push({
        key,
        kind: 'skills',
        name: texts.skill(skill).name,
        // A skill of a repository is known by its commit, which says nothing to a reader.
        from: communityVer ? skill.version : null,
        to: communityVer,
        skipVersion: targetVer,
        run: () =>
          skill.source === 'kettu'
            ? updateCommunitySkill(scope, skill, { silentSuccess: true })
            : updateManagedSkill(scope, skill, { silentSuccess: true }),
      })
    }
  }

  for (const server of src.servers) {
    if (!server.on || server.source !== 'kettu') continue
    const listingId = listingIdOf(server.id)
    const nextVer = listingId ? updateFor(standings?.[listingId], server.version) : null
    if (!nextVer || !listingId) continue
    const key = `mcp:${server.id}`
    if (isSkippedUpdateVersion(skippedUpdates, key, nextVer)) continue
    if (!seen.has(key)) {
      seen.add(key)
      list.push({
        key,
        kind: 'mcp',
        name: texts.server(server).name,
        from: server.version,
        to: nextVer,
        skipVersion: nextVer,
        run: async () => {
          const page = await scope.request('market.communityListing', {
            id: listingId,
            textOnly: true,
          })
          if (page.state === 'listed' && page.server && !asksFirst(page.server.spec)) {
            return updateCommunityServer(scope, server, page.server, {}, { silentSuccess: true })
          }
          openMarketplace({ item: keptItemKey('mcp', server.id), tab: 'installed', ...src.pinHost })
          return 'needs-review'
        },
      })
    }
  }

  for (const card of src.cards) {
    if (!card.enabled || card.source.kind !== 'marketplace') continue
    const listingId = card.source.listingId
    const nextVer = updateFor(standings?.[listingId], card.version)
    if (!nextVer) continue
    const key = `card:${card.ref}`
    if (isSkippedUpdateVersion(skippedUpdates, key, nextVer)) continue
    if (!seen.has(key)) {
      seen.add(key)
      list.push({
        key,
        kind: 'cards',
        name: cardName(card, src.locale),
        from: card.version,
        to: nextVer,
        skipVersion: nextVer,
        run: async () => {
          await installCard(scope.hostId, listingId)
          void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
          return 'updated'
        },
      })
    }
  }

  // A workflow's new version is never part of Update all: each one is approved on its own page.

  for (const theme of src.themes ?? []) {
    if (activeThemes !== null && !activeThemes.has(theme.id)) continue
    const candidate = buildThemeUpdateCandidate(src, theme)
    if (!candidate) continue
    if (isSkippedUpdateVersion(skippedUpdates, candidate.key, candidate.skipVersion)) continue
    if (!seen.has(candidate.key)) {
      seen.add(candidate.key)
      list.push(candidate)
    }
  }

  return list
}

/**
 * Applies updates one after another and says how it went: a warning for each that failed and one
 * summary of the rest.
 */
export async function runUpdates(
  items: readonly UpdateCandidate[],
  t: MarketplaceT,
): Promise<void> {
  const { toast: summaryToast } = await executeBatchUpdates(items, (item, err) => {
    toast(
      t('marketplace:toast.updateFailed', { name: item.name, error: errorMessage(err) }),
      undefined,
      { tone: 'warning' },
    )
  })
  if (!summaryToast) return
  switch (summaryToast.kind) {
    case 'updatedAndDeferred':
      toast(
        t('marketplace:updates.batchUpdatedAndDeferred', {
          updated: summaryToast.updated,
          deferred: summaryToast.deferred,
        }),
        undefined,
        { tone: summaryToast.tone },
      )
      break
    case 'updatedAndReview':
      toast(
        t('marketplace:updates.batchUpdatedAndReview', {
          updated: summaryToast.updated,
          review: summaryToast.review,
        }),
        undefined,
        { tone: summaryToast.tone },
      )
      break
    case 'updatedAll':
      toast(
        t('marketplace:redesign.installed.updatedAll', { count: summaryToast.count }),
        undefined,
        { tone: summaryToast.tone },
      )
      break
    case 'deferredOnly':
      toast(t('marketplace:updates.batchDeferredOnly', { count: summaryToast.count }), undefined, {
        tone: summaryToast.tone,
      })
      break
    case 'reviewOnly':
      toast(t('marketplace:updates.batchReviewOnly', { count: summaryToast.count }), undefined, {
        tone: summaryToast.tone,
      })
      break
  }
}

/**
 * What a computer has installed and knows of newer versions, read from its stores now rather than
 * through hooks, for Update all across computers. Null for a computer not read yet.
 */
export function readUpdateSources(
  hostId: string | null,
  locale: string,
  t: MarketplaceT,
): UpdateSources | null {
  const scope = readScope(hostId)
  if (!scope) return null
  const kept = scope.useSettingsStore.getState().settings.marketplace
  const market = scope.useMarketplaceStore.getState()
  const native =
    hostId === null && !isWeb
      ? useNativePluginsStore
          .getState()
          .plugins.filter((plugin) => plugin.installState !== 'not-installed')
      : []
  return {
    scope,
    locale,
    t,
    pinHost: { hostId },
    standings: market.communityInstalled?.standings,
    nativeInstalled: native,
    plugins: market.plugins,
    skills: kept.skills,
    skillUpdates: market.skillUpdates,
    servers: kept.mcp,
    texts: installedTextOf(scope, locale),
    cards: useMarketCardsStore.getState().byHost[hostId ?? 'local']?.cards ?? NO_CARDS,
    workflows: useWorkflowsStore.getState().byHost[workflowsKey(hostId)]?.entries ?? [],
    skippedUpdates: readSkippedUpdates(hostId),
  }
}

/**
 * The updates each computer that is online can apply now, and a way to apply the one of a thing.
 * `update` says false when Update all has nothing to run for the thing, such as a plugin that
 * asks for new permissions first, so the caller opens its page instead.
 */
export function useComputerUpdates(
  computers: readonly ComputerFacts[],
  things: ReadonlyMap<string | null, readonly ComputerThing[]>,
) {
  const { t } = useTranslation(['marketplace', 'common'])
  const locale = currentLocale()
  const candidates = useMemo(() => {
    const byComputer = new Map<string | null, UpdateCandidate[]>()
    for (const computer of computers) {
      if (!computer.online || !computer.owned) continue
      const sources = readUpdateSources(computer.id, locale, t)
      if (sources) byComputer.set(computer.id, collectUpdateCandidates(sources))
    }
    return byComputer
    // What a computer can update changes exactly when its things do.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [computers, things, locale, t])
  const update = useCallback(
    async (read: ThingRead, hostId: string | null): Promise<boolean> => {
      const key = updateKeyOf(read.source)
      const candidate = candidates.get(hostId)?.find((item) => item.key === key)
      if (!candidate) return false
      await runUpdates([candidate], t)
      return true
    },
    [candidates, t],
  )
  return { candidates, update }
}
