// The host's reply-card subsystem: stored cards, waiting drafts, plugin cards, automatic
// drawing-only updates, agent tools, and RPC handlers.

import type { HostMethod } from '@shared/agent-host'
import { validateCardFiles, type CardFileEntry } from '@shared/market-cards'
import type { CommunityInstalled } from '@shared/market-community'
import { HostError } from '../errors'
import type { MarketCommunityService } from '../marketplace/community'
import type { PluginsService } from '../plugins/service'
import { CardDrafts } from '../reply-cards/drafts'
import { pluginCardsOf } from '../reply-cards/plugin-cards'
import { pageOf, ReplyCardStore } from '../reply-cards/store'
import { CardTools } from '../reply-cards/tools'
import { CardUpdates } from '../reply-cards/updates'
import type { Handlers } from '../rpc'
import type { LogFn } from '../storage'

const entryOf = (file: { path: string; data: Buffer }): CardFileEntry => ({
  path: file.path,
  bytes: new Uint8Array(file.data),
})

export function cardHandlers(
  cards: ReplyCardStore,
  drafts: CardDrafts,
  market: MarketCommunityService,
): Pick<Handlers, Extract<HostMethod, `cards.${string}`>> {
  return {
    'cards.list': async () => ({ cards: await cards.list(), waiting: await drafts.list() }),
    'cards.page': ({ ref, waiting }) => (waiting ? drafts.page(ref) : cards.page(ref)),
    'cards.keep': ({ ref, ...words }) => drafts.keep(ref, words),
    'cards.drop': ({ ref }) => drafts.drop(ref),
    'cards.preview': async ({ id }) => {
      const files = (await market.download(id, 'card')).files.map(entryOf)
      const checked = validateCardFiles(files)
      if (!checked.ok) {
        throw new HostError('invalid_params', checked.problems[0]?.message ?? 'Not a card.')
      }
      return {
        version: checked.manifest.version,
        page: pageOf(checked.page, files),
        sample: checked.sample,
      }
    },
    'cards.installFolder': ({ path }) => cards.installFolder(path),
    'cards.installMarketplace': async ({ id }) => {
      const { listing, files } = await market.download(id, 'card')
      const outcome = await cards.install(
        files.map(entryOf),
        {
          kind: 'marketplace',
          listingId: listing.id,
          handle: listing.handle,
          slug: listing.slug,
          version: listing.version,
        },
        { version: listing.version },
      )
      if (!outcome.ok) {
        throw new HostError('invalid_params', outcome.problems[0]?.message ?? 'Not a card.')
      }
      await market.count(listing.id, listing.version, 'install')
      return { card: outcome.card }
    },
    'cards.setEnabled': ({ ref, enabled }) => cards.setEnabled(ref, enabled),
    'cards.remove': ({ ref }) => cards.remove(ref),
  }
}

export interface HostCards {
  readonly store: ReplyCardStore
  readonly drafts: CardDrafts
  tools(on: () => boolean): CardTools
  attach(
    plugins: Pick<PluginsService, 'list' | 'packageDirOf'>,
    market: MarketCommunityService,
    settings: () => { autoUpdateSafeExtensions?: boolean },
  ): void
  start(): void
  stop(): void
  syncPlugins(): void
  forgetPlugin(pluginId: string): void
  communityInstalled(refresh: boolean): Promise<CommunityInstalled>
  handlers(): Pick<Handlers, Extract<HostMethod, `cards.${string}`>>
}

export function createHostCards(userDataPath: string, changed: () => void, log: LogFn): HostCards {
  const warn = (what: string) => (error: unknown) => log('warn', `${what}: ${String(error)}`)
  const store = new ReplyCardStore(userDataPath, log)
  store.onChange = changed
  const drafts = new CardDrafts(store, changed)
  let attachedPlugins: Pick<PluginsService, 'list' | 'packageDirOf'> | null = null
  let attachedMarket: MarketCommunityService | null = null
  let updates: CardUpdates | null = null
  let pluginsReady = false
  const marketOf = (): MarketCommunityService => {
    if (!attachedMarket) throw new Error('HostCards is not attached to MarketCommunityService.')
    return attachedMarket
  }
  return {
    store,
    drafts,
    tools: (on) => new CardTools(drafts, on),
    attach: (plugins, market, settings) => {
      attachedPlugins = plugins
      attachedMarket = market
      updates = new CardUpdates({
        cards: store,
        standings: async () => (await market.installed(false)).standings,
        download: (id) => market.download(id, 'card'),
        count: (id, version, reason) => market.count(id, version, reason),
        autoUpdateSafeExtensions: () => settings().autoUpdateSafeExtensions !== false,
        log,
      })
      // Preload only standalone disk cards here; plugin cards attach in start() after recalls run.
      void store.list().catch(warn('Could not read the cards'))
    },
    start: () => {
      pluginsReady = true
      if (attachedPlugins) {
        const plugins = attachedPlugins
        store.setPluginCards(() => pluginCardsOf(plugins))
      }
      void store.syncPlugins().catch(warn('Could not sync plugin reply cards'))
      updates?.start()
    },
    stop: () => {
      pluginsReady = false
      updates?.stop()
    },
    syncPlugins: () => {
      if (!pluginsReady) return
      void store.syncPlugins().catch(warn('Could not sync plugin reply cards'))
    },
    forgetPlugin: (pluginId) =>
      void store.forgetPlugin(pluginId).catch(warn(`Could not forget reply cards of ${pluginId}`)),
    communityInstalled: async (refresh) => {
      const market = marketOf()
      await store.list().catch(warn('Could not read reply cards before listing check'))
      const installed = await market.installed(refresh)
      if (updates) {
        const run = updates
          .checkUpdates(installed.standings)
          .catch(warn('Could not check reply card updates'))
        if (refresh) await run
      }
      return installed
    },
    handlers: () => cardHandlers(store, drafts, marketOf()),
  }
}
