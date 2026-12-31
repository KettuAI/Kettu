// Everything one maker has in the Marketplace: what a publisher listed there, and what Kettu lists
// of a company that has no account.

import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { CommunityItem } from '@shared/market-community'
import type { MarketAuthor } from '@shared/market-people'
import type { SortableMarketCategory } from '@shared/marketplace-discover'
import { useHostScope } from '@renderer/stores/host-scope'
import { communityScopeKey, withWorkflowTexts } from '@renderer/stores/marketplace'
import {
  communityEntry,
  entryPublisherLabel,
  listedWorkflows,
  mcpEntry,
  nativePluginEntry,
  skillEntry,
  type DiscoverEntry,
  type DiscoverSources,
} from './discover-model'
import { entryCount } from './kind-model'
import { isLinked } from './service-site'
import {
  KETTU_HANDLE,
  KETTU_MAKER,
  listingMaker,
  personMaker,
  type Maker,
  entryMaker,
} from './makers'
import { catalogServers } from './model'
import { usePeople } from './people-data'

/** An account's handle, or the name of a company or repository owner Kettu lists. */
export type MakerKey = { handle: string } | { name: string }

export interface MakerWorks {
  /** Null when nobody goes by that handle or name. */
  maker: Maker | null
  author: MarketAuthor | null
  /** The best known first. */
  entries: DiscoverEntry[]
  /** How often all of it was got, and in which way; null while nobody counts. */
  got: { count: number; how: 'installs' | 'connections' | 'both' } | null
  pending: boolean
  error: string | null
  reload: () => void
}

const KIND_OF: Record<CommunityItem['kind'], SortableMarketCategory> = {
  'mcp-server': 'mcp',
  skill: 'skills',
  workflow: 'workflow',
  plugin: 'plugins',
  'agent-plugin': 'plugins',
  theme: 'themes',
  'avatar-pack': 'themes',
  card: 'themes',
  'bot-template': 'templates',
  role: 'templates',
}

/** The kind's page something is on. */
export function entryKind(entry: DiscoverEntry): SortableMarketCategory {
  if (entry.kind === 'community') return KIND_OF[entry.item.kind]
  if (entry.kind === 'skill') return 'skills'
  return entry.kind === 'native' ? 'plugins' : entry.kind
}

const linked = (entry: DiscoverEntry): boolean =>
  entry.kind === 'mcp'
    ? isLinked(entry.server.spec)
    : entry.kind === 'community' && entry.item.kind === 'mcp-server'

function ofCatalog(src: DiscoverSources, name: string): DiscoverEntry[] {
  return [
    ...catalogServers(src.catalog).map(mcpEntry),
    ...(src.skills?.catalog ?? []).map(skillEntry),
  ].filter((entry) => entryPublisherLabel(entry) === name)
}

export function useMakerWorks(who: MakerKey | null, src: DiscoverSources): MakerWorks {
  const { t, i18n } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const off = src.catalogOff === true
  const handle = !off && who && 'handle' in who ? who.handle : null
  const name = !off && who && 'name' in who ? who.name : null
  const answer = usePeople(handle ? { do: 'author', handle } : null)
  const { data: counted } = usePeople(who && !off ? { do: 'counts' } : null)

  // A service that has no publishers' pages still lists what each published.
  const scope = useMemo(
    () => (handle && answer.absent ? { publisher: handle } : null),
    [handle, answer.absent],
  )
  useEffect(() => {
    if (scope) useMarketplaceStore.getState().ensureCommunity(scope)
  }, [scope, useMarketplaceStore])
  const listed = useMarketplaceStore((s) =>
    scope ? s.communityPages[communityScopeKey(scope)] : undefined,
  )

  const counts = counted?.counts ?? null
  const own = answer.data?.listings
  useEffect(() => {
    if (own) void useMarketplaceStore.getState().readWorkflowTexts(own)
  }, [own, useMarketplaceStore])
  const texts = useMarketplaceStore((s) => s.workflowTexts)
  const items = useMemo(
    () => (own ? withWorkflowTexts(own, texts) : listed?.items),
    [own, texts, listed?.items],
  )
  const locale = i18n.language
  const entries = useMemo(() => {
    const found = new Map<string, DiscoverEntry>()
    const add = (entry: DiscoverEntry): void => void found.set(entry.key, entry)
    for (const item of listedWorkflows(src, items ?? [])) {
      // Packages for one agent are no longer offered.
      if (item.kind !== 'plugin') add(communityEntry(item, locale))
    }
    const kettu = handle === KETTU_HANDLE
    if (kettu) {
      for (const plugin of src.nativePlugins) {
        if (plugin.manifest.official) add(nativePluginEntry(plugin, locale))
      }
    }
    for (const entry of name || kettu ? ofCatalog(src, name ?? KETTU_MAKER.name) : []) add(entry)
    const all = [...found.values()]
    const of = new Map(all.map((entry) => [entry, entryCount(entry, counts) ?? -1]))
    return all.sort((a, b) => of.get(b)! - of.get(a)!)
  }, [src, items, handle, name, counts, locale])

  const got = useMemo((): MakerWorks['got'] => {
    const known = entries.filter((entry) => (entryCount(entry, counts) ?? 0) > 0)
    if (known.length === 0) return null
    const links = known.filter(linked).length
    return {
      count: known.reduce((sum, entry) => sum + entryCount(entry, counts)!, 0),
      how: links === 0 ? 'installs' : links === known.length ? 'connections' : 'both',
    }
  }, [entries, counts])

  const author = answer.data?.author ?? null
  const maker =
    handle === KETTU_HANDLE
      ? KETTU_MAKER
      : author
        ? personMaker(author, t('market.person.someone'))
        : handle
          ? listed?.items[0]
            ? listingMaker(listed.items[0])
            : null
          : (entries.map(entryMaker).find((one) => one?.mark) ?? entries.map(entryMaker)[0] ?? null)
  const reading = handle
    ? answer.pending || (scope !== null && (!listed || (listed.loading && !listed.at)))
    : Boolean(name) && ((!src.catalog && src.catalogPending) || (!src.skills && src.skillsPending))
  return {
    maker,
    author,
    entries,
    got,
    pending: reading && entries.length === 0,
    error: handle ? (answer.error ?? listed?.error ?? null) : null,
    reload: () => {
      if (scope) void useMarketplaceStore.getState().loadCommunity(scope, true)
      else answer.reload()
    },
  }
}
