// The add dialog of a Bot's skills and MCP page: the Marketplace's skills and servers, and what
// the computer has while the Bot leaves that out. It installs through the Marketplace's own flows.

import { useEffect, useMemo, useState } from 'react'
import { Folder02Icon, ServerStack01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { botToolOf, isForChosenBots } from '@shared/bot-tools'
import type { BotView } from '@shared/bots'
import { kettuId } from '@shared/market-community'
import { displayTitle, type CatalogServer } from '@shared/marketplace'
import { summarizeListDescription } from '@shared/marketplace-discover'
import { Icon } from '@renderer/components/affect/app-shell'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { Dialog } from '@renderer/components/ui/dialog'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { RingSpinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { installServer } from '@renderer/features/marketplace/actions'
import {
  buildSearchBuckets,
  communityEntry,
  entryDescription,
  mcpEntry,
  skillEntry,
  type DiscoverEntry,
  type DiscoverSources,
} from '@renderer/features/marketplace/discover-model'
import { useDiscoverSources } from '@renderer/features/marketplace/discover-sources'
import { giveToBot } from '@renderer/features/marketplace/for-bot'
import { useBusy, useConnectFlow } from '@renderer/features/marketplace/hooks'
import {
  asksFirst,
  catalogServers,
  matchesText,
  oauthFlow,
} from '@renderer/features/marketplace/model'
import {
  catalogSkillGet,
  getSkill,
  listingSkillGet,
} from '@renderer/features/marketplace/skill-get'
import { SkillSheetHost } from '@renderer/features/marketplace/skill-sheet'
import { ItemTile } from '@renderer/features/marketplace/tiles'
import { FindField, SetButton } from '@renderer/features/settings/controls'
import {
  SettingsDialogContent,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { busyKey, SEARCH_MAX, SEARCH_MIN } from '@renderer/stores/marketplace'
import { useHostAway } from '@renderer/stores/window-host'
import { useFoundTools, type FoundTool } from './bot-tools-found'
import {
  allTools,
  isForEveryone,
  keptTool,
  toolKey,
  useKeptToolText,
  useToolLibrary,
  type KeptTool,
  type ToolText,
} from './bot-tools-model'

const McpInstallDialog = lazyPart(() =>
  import('@renderer/features/marketplace/install-dialogs').then((module) => ({
    default: module.McpInstallDialog,
  })),
)
const BundleInstallFlow = lazyPart(() =>
  import('@renderer/features/marketplace/bundle-install').then((module) => ({
    default: module.BundleInstallFlow,
  })),
)
const McpAddDialog = lazyPart(() =>
  import('@renderer/features/marketplace/mcp-review').then((module) => ({
    default: module.McpAddDialog,
  })),
)
const LocalSkillPreviewDialog = lazyPart(() =>
  import('@renderer/features/marketplace/local-skill-dialog').then((module) => ({
    default: module.LocalSkillPreviewDialog,
  })),
)

const SEARCH_DELAY_MS = 260
/** As many as a person looks through; the rest is a search away. */
const SHOWN = 60

interface Offer extends ToolText {
  key: string
  /** The id it has in the library, once there. */
  id: string
  from: { kept: KeptTool } | { entry: DiscoverEntry } | { found: FoundTool }
  blocked?: string | null
}

const isTool = (entry: DiscoverEntry): boolean =>
  entry.kind === 'mcp' ||
  entry.kind === 'skill' ||
  (entry.kind === 'community' && (entry.item.kind === 'skill' || entry.item.kind === 'mcp-server'))

/** What the Marketplace shows first: the picked ones, then skills and servers in turn. */
function browse(src: DiscoverSources): DiscoverEntry[] {
  const picked = (src.featuredPicks ?? []).map((item) => item.id)
  const listed = Object.values(src.communityPages).flatMap((page) => page.items)
  const community = [...(src.featuredPicks ?? []), ...listed]
    .filter((item) => item.kind === 'skill' || item.kind === 'mcp-server')
    .filter((item) => picked.includes(item.id) || item.official)
  const skills = (src.skills?.catalog ?? []).map(skillEntry)
  const servers = catalogServers(src.catalog).map(mcpEntry)
  const out = community.map((item) => communityEntry(item))
  for (let i = 0; out.length < SHOWN * 2 && (i < skills.length || i < servers.length); i++) {
    if (skills[i]) out.push(skills[i]!)
    if (servers[i]) out.push(servers[i]!)
  }
  return out
}

function useOffers(bot: BotView, query: string) {
  const { t, i18n } = useTranslation('bots')
  const { useMarketplaceStore } = useHostScope()
  const src = useDiscoverSources()
  const library = useToolLibrary()
  const keptText = useKeptToolText()
  // What was there as the dialog opened keeps its section, so nothing moves once it is added.
  const [before] = useState(
    () => new Set(allTools(library).map((tool) => toolKey(tool.kind, tool.kept.id))),
  )
  const [had] = useState(() => new Set(bot.ownTools?.map((item) => toolKey(item.kind, item.id))))
  const found = useFoundTools(bot.agentId)
  const registry = query.length >= SEARCH_MIN ? query.slice(0, SEARCH_MAX) : null

  useEffect(() => {
    const store = useMarketplaceStore.getState()
    if (registry === null) store.clearSearch()
    else void store.find(registry)
    if (query) store.ensureCommunity({ q: query.slice(0, SEARCH_MAX) })
    else store.clearCommunitySearch()
  }, [query, registry, useMarketplaceStore])

  const buckets = useMemo(
    () => (query ? buildSearchBuckets(src, query, registry, i18n.language) : null),
    [src, query, registry, i18n.language],
  )
  const entries = useMemo(
    () => (buckets ? buckets.all.filter(isTool) : browse(src)),
    [buckets, src],
  )

  // One the computer no longer has can be installed again.
  const own = new Set(
    (bot.ownTools ?? [])
      .filter((item) => keptTool(item, library) !== null)
      .map((item) => toolKey(item.kind, item.id)),
  )
  const leaves = bot.installedTools === false
  const keptOffers: Offer[] = allTools(library)
    .filter((tool) => before.has(toolKey(tool.kind, tool.kept.id)))
    .map((tool) => ({
      ...keptText(tool),
      key: toolKey(tool.kind, tool.kept.id),
      id: tool.kept.id,
      from: { kept: tool },
    }))
    .filter(
      (offer) =>
        !query ||
        matchesText(
          [
            offer.title,
            offer.line,
            'kept' in offer.from ? offer.from.kept.kept.name : null,
            ...('kept' in offer.from && offer.from.kept.kind === 'skill'
              ? [
                  displayTitle(offer.from.kept.kept.name),
                  offer.from.kept.kept.displayName,
                  offer.from.kept.kept.description,
                ]
              : []),
          ],
          query,
        ),
    )
  const foundOffers: Offer[] = found
    .map((tool) => ({
      ...tool,
      key: tool.addedAs ?? tool.key,
      id: tool.key,
      from: { found: tool },
    }))
    .filter(
      (offer) => !query || matchesText([offer.title, displayTitle(offer.title), offer.line], query),
    )
  // What the Bot does not have although the computer does: all of it, or what other Bots have.
  const apart = (offer: Offer) => leaves || (isChosenOnly(offer) && !had.has(offer.key))
  const carried = keptOffers.filter((offer) => !apart(offer))
  // Without a search, what the Bot has stays where the Marketplace lists it.
  const inPlace = new Map(
    query ? [] : carried.filter((offer) => had.has(offer.key)).map((offer) => [offer.key, offer]),
  )
  const seen = new Set<string>()
  const market: Offer[] = []
  for (const entry of entries) {
    const offer = offerOf(entry, i18n.language, (text) => t('tools.mcpLine', { text }))
    if (!offer || seen.has(offer.key)) continue
    const kept = inPlace.get(offer.key)
    if (before.has(offer.key) && !kept) continue
    seen.add(offer.key)
    market.push(kept ?? offer)
    if (market.length === SHOWN) break
  }
  return {
    installed: [...(leaves ? foundOffers : []), ...keptOffers.filter(apart)],
    // With what is installed coming along, a search also finds that, and says so.
    market: query ? [...carried, ...market] : market,
    pending: buckets ? buckets.pending : src.skillsPending || src.catalogPending,
    failed: buckets
      ? buckets.registry === 'failed' || buckets.communityError !== null
      : !src.skills && !src.catalog,
    own,
  }
}

const isChosenOnly = (offer: Offer): boolean =>
  'kept' in offer.from && isForChosenBots(offer.from.kept.kept)

function offerOf(
  entry: DiscoverEntry,
  locale: string,
  mcpLine: (text: string) => string,
): Offer | null {
  const text = summarizeListDescription(entryDescription(entry, locale)) ?? ''
  const base = { title: entry.title, subject: entry.subject, from: { entry } }
  if (entry.kind === 'skill') {
    const { id, blocked } = entry.skill
    return { ...base, key: toolKey('skill', id), id, line: blocked ?? text, blocked }
  }
  if (entry.kind === 'mcp') {
    const { id } = entry.server
    return { ...base, key: toolKey('mcp', id), id, line: mcpLine(text) }
  }
  if (entry.kind !== 'community') return null
  const id = kettuId(entry.item.id)
  return entry.item.kind === 'skill'
    ? { ...base, key: toolKey('skill', id), id, line: text }
    : { ...base, key: toolKey('mcp', id), id, line: mcpLine(text) }
}

type Asking = { server: CatalogServer } | { bundle: string; name: string }

export function BotToolsAddDialog({
  bot,
  initialQuery = '',
  onClose,
}: {
  bot: BotView
  initialQuery?: string
  onClose: () => void
}) {
  const { t } = useTranslation('bots')
  const scope = useHostScope()
  const [query, setQuery] = useState(initialQuery)
  const [settled, setSettled] = useState(initialQuery.trim())
  const [asking, setAsking] = useState<Asking | null>(null)
  const [folder, setFolder] = useState<string | null>(null)
  const [byHand, setByHand] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(query.trim()), SEARCH_DELAY_MS)
    return () => clearTimeout(timer)
  }, [query])
  useEffect(
    () => () => {
      scope.useMarketplaceStore.getState().clearSearch()
      scope.useMarketplaceStore.getState().clearCommunitySearch()
    },
    [scope],
  )
  const offers = useOffers(bot, settled)
  const none = offers.installed.length + offers.market.length === 0
  const card = (offer: Offer) => (
    <OfferCard
      key={offer.key}
      bot={bot}
      offer={offer}
      own={offers.own.has(offer.key)}
      ask={setAsking}
    />
  )
  const chooseFolder = async () => {
    const path = await scope.api.dialogs.openProject()
    if (path) setFolder(path)
  }
  const retry = () => {
    const store = scope.useMarketplaceStore.getState()
    if (settled) void store.find(settled.slice(0, SEARCH_MAX))
    void store.loadSkills(true)
    void store.loadCatalog(true)
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <SettingsDialogContent className="kbt-dialog">
        <SettingsDialogHeader title={t('tools.addTitle', { name: bot.name })} />
        <div className="kbt-find">
          <FindField
            value={query}
            onChange={setQuery}
            label={t('tools.search')}
            clearLabel={t('tools.clearSearch')}
            autoFocus
            deferComposing
          />
        </div>
        <div className="kbt-offers">
          {offers.installed.length > 0 && (
            <section aria-label={t('tools.onComputer')}>
              <h3>{t('tools.onComputer')}</h3>
              <div className="kbt-cards">{offers.installed.map(card)}</div>
            </section>
          )}
          {(offers.market.length > 0 || none || offers.pending) && (
            <section aria-label={t('tools.fromMarket')} aria-busy={offers.pending || undefined}>
              <h3>{t('tools.fromMarket')}</h3>
              {offers.market.length > 0 ? (
                <div className="kbt-cards">{offers.market.map(card)}</div>
              ) : offers.pending ? (
                <div className="kbt-cards" aria-hidden>
                  {Array.from({ length: 6 }, (_, i) => (
                    <div key={i} className="kbt-card">
                      <Skeleton className="kbt-card__tile" />
                      <span className="kbt-card__text">
                        <Skeleton className="h-3 w-2/5" />
                        <Skeleton className="mt-2 h-3 w-4/5" />
                      </span>
                    </div>
                  ))}
                </div>
              ) : offers.failed ? (
                <p className="kbt-none" role="alert">
                  {t('tools.marketFailed')}
                  <SetButton size="sm" onClick={retry}>
                    {t('tools.retry')}
                  </SetButton>
                </p>
              ) : (
                <p className="kbt-none">
                  {settled ? t('tools.noMatch', { query: settled }) : t('tools.marketEmpty')}
                </p>
              )}
            </section>
          )}
        </div>
        <footer className="kbt-foot">
          <SetButton
            variant="ghost"
            icon={<Icon icon={Folder02Icon} size={15} />}
            onClick={() => void chooseFolder()}
          >
            {t('tools.fromFolder')}
          </SetButton>
          <SetButton
            variant="ghost"
            icon={<Icon icon={ServerStack01Icon} size={15} />}
            onClick={() => setByHand(true)}
          >
            {t('tools.byHand')}
          </SetButton>
        </footer>
        {/* Inside the dialog, so each opens over it and gives the focus back to it. */}
        <SkillSheetHost />
        <PartBoundary>
          {asking && 'server' in asking && (
            <McpInstallDialog
              server={asking.server}
              open
              onOpenChange={(open) => !open && setAsking(null)}
            />
          )}
          {asking && 'bundle' in asking && (
            <BundleInstallFlow
              id={asking.bundle}
              name={asking.name}
              onDone={() => setAsking(null)}
            />
          )}
          {byHand && <McpAddDialog open onOpenChange={setByHand} onAdded={() => {}} />}
          {folder !== null && (
            <LocalSkillPreviewDialog folders={[folder]} onClose={() => setFolder(null)} />
          )}
        </PartBoundary>
      </SettingsDialogContent>
    </Dialog>
  )
}

function OfferCard({
  bot,
  offer,
  own,
  ask,
}: {
  bot: BotView
  offer: Offer
  own: boolean
  ask: (asking: Asking) => void
}) {
  const { t } = useTranslation('bots')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const [working, setWorking] = useState(false)
  const skillBusy = useBusy(busyKey('skill', offer.id))
  const serverBusy = useBusy(busyKey('mcp', offer.id))
  const flow = useConnectFlow(offer.id)
  const busy = working || skillBusy || serverBusy || (flow !== null && flow.phase !== 'failed')
  const { from } = offer
  const everyones = 'kept' in from && bot.installedTools !== false && isForEveryone(from.kept, bot)

  const getServer = async (server: CatalogServer) => {
    scope.useMarketplaceStore.getState().rememberServer(server)
    if (oauthFlow(server.spec) || asksFirst(server.spec)) ask({ server })
    else await installServer(scope, server, [], {})
  }
  const get = async () => {
    if ('kept' in from) {
      const { kind, kept } = from.kept
      const via = isForChosenBots(kept) ? undefined : 'computer'
      await giveToBot(scope, [botToolOf(kind, kept, via)])
      return
    }
    if ('found' in from) {
      await from.found.add()
      return
    }
    const { entry } = from
    if (entry.kind === 'skill') await getSkill(scope, catalogSkillGet(entry.skill))
    else if (entry.kind === 'mcp') await getServer(entry.server)
    else if (entry.kind === 'community' && entry.item.kind === 'skill') {
      await getSkill(scope, listingSkillGet(entry.item))
    } else if (entry.kind === 'community') {
      const page = await scope.request('market.communityListing', {
        id: entry.item.id,
        textOnly: true,
      })
      if (page.state !== 'listed') throw new Error(t('tools.marketFailed'))
      if (page.server) await getServer(page.server)
      else ask({ bundle: entry.item.id, name: offer.title })
    }
  }
  const add = async () => {
    if (busy) return
    setWorking(true)
    try {
      await get()
    } catch (error) {
      toast(t('tools.failed', { error: errorMessage(error) }), undefined, { tone: 'warning' })
    } finally {
      setWorking(false)
    }
  }

  return (
    <div className="kbt-card">
      <span className="kbt-card__tile">
        <ItemTile subject={offer.subject} />
      </span>
      <span className="kbt-card__text">
        <b title={offer.title}>{offer.title}</b>
        <small title={offer.line}>{offer.line}</small>
      </span>
      {busy ? (
        <span className="kbt-card__state" role="status" aria-label={t('tools.adding')}>
          <RingSpinner aria-hidden />
        </span>
      ) : own || everyones ? (
        <span className="kbt-card__state" role="status">
          <Icon icon={Tick02Icon} size={13} />
          {own ? t('tools.addedMark') : t('tools.carried')}
        </span>
      ) : (
        <SetButton
          size="sm"
          aria-label={t('tools.addNamed', { name: offer.title })}
          disabled={offline || Boolean(offer.blocked)}
          onClick={() => void add()}
        >
          {t('tools.add')}
        </SetButton>
      )}
    </div>
  )
}
