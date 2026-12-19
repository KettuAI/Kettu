// The updates Marketplace > Installed can apply in one go, for one computer: what is out of date
// across every kind, and a runner that applies them and tells the person how it went.

import { listingIdOf, type CommunityStanding } from '@shared/market-community'
import {
  displayTitle,
  type MarketServer,
  type MarketSkill,
  type SkillUpdateInfo,
} from '@shared/marketplace'
import {
  executeBatchUpdates,
  mapThemeMarketplaceUpdateOutcome,
  type BatchUpdateOutcome,
  type MarketplaceUpdateKind,
  type WorkflowUpdateRisk,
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
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { installMarketplaceThemeOnHost, type HostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'
import { updateCommunityServer, updateCommunitySkill, updateManagedSkill } from './actions'
import { updateKeyOf, type ThingRead } from './computer-things'
import { type MarketplaceT } from './installed-common'
import { asksFirst, keptItemKey, updateFor } from './model'
import { readScope } from './multi-host'
import { useNativePluginsStore } from './native-plugin-hooks'
import { applyAvailablePluginUpdate } from './plugin-actions'
import { pluginTitle } from './plugin-model'
import { addCommunityWorkflow, inspectCommunityWorkflowUpdate } from './workflow-actions'
import { listingOrigin, workflowName, workflowState } from './workflow-model'

/** One update that Update all can apply. */
export interface UpdateCandidate {
  key: string
  kind: MarketplaceUpdateKind
  name: string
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
  workflows: readonly WireWorkflowEntry[]
  workflowUpdateRisks: Readonly<Record<string, WorkflowUpdateRisk>>
  /** Themes follow the account, so a list across computers leaves them out. */
  themes?: readonly InstalledTheme[]
  cloudOff?: boolean
  themeReason?: ReturnType<typeof useReason>
}

/** The routine updates across every kind that Update all applies, each once. */
export function collectUpdateCandidates(src: UpdateSources): UpdateCandidate[] {
  const { scope } = src
  const standings = src.standings
  const list: UpdateCandidate[] = []
  const seen = new Set<string>()

  for (const native of src.nativeInstalled) {
    if (native.installState !== 'installed' || !native.updateAvailable || native.updateDeferred) {
      continue
    }
    const key = `native:${native.id}`
    if (!seen.has(key)) {
      seen.add(key)
      const texts = nativePluginLocaleText(native.manifest, src.locale)
      list.push({
        key,
        kind: 'plugins',
        name: texts.title,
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
    if (plugin.held || !plugin.availableUpdate) continue
    const key = `plugin:${plugin.id}`
    if (!seen.has(key)) {
      seen.add(key)
      list.push({
        key,
        kind: 'plugins',
        name: pluginTitle(plugin.contents, src.locale),
        run: () => applyAvailablePluginUpdate(scope, plugin, undefined, { silentSuccess: true }),
      })
    }
  }

  for (const skill of src.skills) {
    const hasSkillUpdate = src.skillUpdates[skill.id]?.hasUpdate
    const listingId = skill.source === 'kettu' ? listingIdOf(skill.id) : null
    const communityVer = listingId ? updateFor(standings?.[listingId], skill.version) : null
    if (hasSkillUpdate || communityVer) {
      const key = `skill:${skill.id}`
      if (!seen.has(key)) {
        seen.add(key)
        list.push({
          key,
          kind: 'skills',
          name: displayTitle(skill.name),
          run: () =>
            skill.source === 'kettu'
              ? updateCommunitySkill(scope, skill, { silentSuccess: true })
              : updateManagedSkill(scope, skill, { silentSuccess: true }),
        })
      }
    }
  }

  for (const server of src.servers) {
    if (server.source !== 'kettu') continue
    const listingId = listingIdOf(server.id)
    const nextVer = listingId ? updateFor(standings?.[listingId], server.version) : null
    if (!nextVer || !listingId) continue
    const key = `mcp:${server.id}`
    if (!seen.has(key)) {
      seen.add(key)
      list.push({
        key,
        kind: 'mcp',
        name: server.title,
        run: async () => {
          const page = await scope.request('market.communityListing', { id: listingId })
          if (page.state === 'listed' && page.server && !asksFirst(page.server.spec)) {
            return updateCommunityServer(scope, server, page.server, {}, { silentSuccess: true })
          }
          openMarketplace({ item: keptItemKey('mcp', server.id), tab: 'installed', ...src.pinHost })
          return 'needs-review'
        },
      })
    }
  }

  for (const entry of src.workflows) {
    if (workflowState(entry) !== 'ready') continue
    const origin = listingOrigin(entry)
    if (!origin) continue
    const nextVer = updateFor(standings?.[origin.listingId], origin.version)
    if (!nextVer) continue
    if (src.workflowUpdateRisks[entry.id] === 'review') continue
    const key = `wf:${entry.id}`
    if (!seen.has(key)) {
      seen.add(key)
      const name = workflowName(entry, src.locale)
      list.push({
        key,
        kind: 'workflows',
        name,
        run: async () => {
          const inspected = await inspectCommunityWorkflowUpdate(scope, entry)
          if ('error' in inspected) {
            toast(
              src.t('marketplace:toast.updateFailed', { name, error: inspected.error }),
              undefined,
              { tone: 'warning' },
            )
            return 'failed'
          }
          if (inspected.risk === 'review') return 'needs-review'
          return addCommunityWorkflow(
            scope,
            { id: origin.listingId, name },
            { update: true, approve: true, stay: true, tab: 'installed', silentSuccess: true },
          )
        },
      })
    }
  }

  const { themeReason } = src
  if (!src.cloudOff && themeReason) {
    for (const theme of src.themes ?? []) {
      const listingId = theme.marketplace?.listingId
      if (!listingId) continue
      const nextVer = updateFor(standings?.[listingId], theme.marketplace!.version)
      if (!nextVer) continue
      const key = `theme:${theme.id}`
      if (!seen.has(key)) {
        seen.add(key)
        list.push({
          key,
          kind: 'themes',
          name: theme.theme.name,
          run: async () => {
            const result = await installMarketplaceThemeOnHost(scope.hostId, listingId, {
              update: true,
            })
            const outcome = mapThemeMarketplaceUpdateOutcome(result.status)
            if (result.status === 'installed') {
              void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
            } else if (result.status === 'failed') {
              toast(
                src.t('marketplace:toast.updateFailed', {
                  name: theme.theme.name,
                  error: themeReason(result.error),
                }),
                undefined,
                { tone: 'warning' },
              )
            }
            return outcome
          },
        })
      }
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
    workflows: useWorkflowsStore.getState().byHost[workflowsKey(hostId)]?.entries ?? [],
    workflowUpdateRisks: market.workflowUpdateRisks,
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
