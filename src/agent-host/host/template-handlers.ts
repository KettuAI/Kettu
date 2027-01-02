// Host RPC handlers for Marketplace Bot templates (`bot-template`) and Role templates (`role`).

import type { HostMethod } from '@shared/agent-host'
import { validateBotTemplateFiles, type BotTemplateFileEntry } from '@shared/bot-templates'
import { listingIdOf } from '@shared/market-community'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { PluginResource } from '@shared/plugins'
import type { ReplyCardMode } from '@shared/reply-cards'
import { validateRoleTemplateFiles, type RoleTemplateFileEntry } from '@shared/role-templates'
import type { BotManager } from '../bots/manager'
import { botTemplateStaticAvatarDataUrl, BotTemplateStore } from '../bots/templates'
import { CommandsService } from '../commands/service'
import { HostError } from '../errors'
import type { MarketCommunityService } from '../marketplace/community'
import type { MarketIcons } from '../marketplace/icons'
import type { PublishStaging } from '../marketplace/publish-staging'
import { CardDrafts } from '../reply-cards/drafts'
import { ReplyCardStore } from '../reply-cards/store'
import { RolesService } from '../roles/service'
import type { Handlers } from '../rpc'
import type { SessionReplyCards } from '../sessions/card-mistakes'
import type { LogFn } from '../storage'
import type { WorkflowLibrary } from '../workflow/library'
import { avatarHandlers } from './avatar-handlers'
import { botGroupHandlers } from './bot-group-handlers'
import { cardHandlers, sessionReplyCards, type CardArtifactHost } from './card-handlers'

const botEntryOf = (file: { path: string; data: Buffer }): BotTemplateFileEntry => ({
  path: file.path,
  bytes: new Uint8Array(file.data),
})

const roleEntryOf = (file: { path: string; data: Buffer }): RoleTemplateFileEntry => ({
  path: file.path,
  bytes: new Uint8Array(file.data),
})

type TemplateMethod =
  Extract<HostMethod, `botTemplates.${string}`> | Extract<HostMethod, `roles.${string}`>

async function resolvePackMarketplaceRef(bots: BotManager, packId: string): Promise<string | null> {
  const packs = await bots.avatarPacks.list()
  const found = packs.find((pack) => pack.id === packId)
  if (!found || found.source.kind !== 'marketplace') return null
  return `@${found.source.handle}/${found.source.slug}`
}

export function templateHandlers(
  botTemplates: BotTemplateStore,
  bots: BotManager,
  roles: RolesService,
  market: MarketCommunityService,
  staging: PublishStaging,
): Pick<Handlers, TemplateMethod> {
  return {
    'botTemplates.list': async () => ({ templates: await botTemplates.list() }),
    'botTemplates.preview': async ({ id }) => {
      const { listing, files } = await market.download(id, 'bot-template')
      const entries = files.map(botEntryOf)
      const checked = validateBotTemplateFiles(entries)
      if (!checked.ok) {
        throw new HostError(
          'invalid_params',
          checked.problems[0]?.message ?? 'Invalid Bot template package.',
        )
      }
      const staticAvatarDataUrl =
        checked.manifest.identity?.avatar?.mode === 'static'
          ? botTemplateStaticAvatarDataUrl(entries, checked.manifest.identity.avatar.idle)
          : null
      return {
        version: listing.version,
        manifest: checked.manifest,
        roleMarkdown: checked.roleMarkdown,
        hasDeliveryRule: checked.hasDeliveryRule,
        ...(staticAvatarDataUrl ? { staticAvatarDataUrl } : {}),
      }
    },
    'botTemplates.installMarketplace': async ({ id }) => {
      const { listing, files } = await market.download(id, 'bot-template')
      const outcome = await botTemplates.install(
        files.map(botEntryOf),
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
        throw new HostError(
          'invalid_params',
          outcome.problems[0]?.message ?? 'Invalid Bot template package.',
        )
      }
      await market.count(listing.id, listing.version, 'install')
      return { template: outcome.template }
    },
    'botTemplates.installFolder': ({ path }) => botTemplates.installFolder(path),
    'botTemplates.remove': ({ id }) => botTemplates.remove(id),
    'botTemplates.exportFromBot': async ({ botId, targetDir }) => {
      const bot = await bots.get(botId)
      const packRef =
        bot.avatar.kind === 'pack' ? await resolvePackMarketplaceRef(bots, bot.avatar.packId) : null
      return botTemplates.exportFromBot(bot, targetDir, packRef)
    },
    'botTemplates.preparePublishFromBot': async ({ botId }) => {
      const bot = await bots.get(botId)
      const packRef =
        bot.avatar.kind === 'pack' ? await resolvePackMarketplaceRef(bots, bot.avatar.packId) : null
      return botTemplates.stagePublishFromBot(bot, staging, packRef)
    },
    'roles.list': async () => ({ roles: await roles.list() }),
    'roles.listEditable': async () => {
      const [all, occupiedSlugs] = await Promise.all([
        roles.listEditable(),
        roles.listOccupiedUserSlugs(),
      ])
      return { roles: all, rolesDir: roles.userDir, occupiedSlugs }
    },
    'roles.save': async (params) => ({ role: await roles.save(params) }),
    'roles.delete': ({ slug }) => roles.delete(slug),
    'roles.listMarket': async () => ({ roles: await roles.listMarket() }),
    'roles.previewMarketplace': async ({ id }) => {
      const { listing, files } = await market.download(id, 'role')
      const checked = validateRoleTemplateFiles(files.map(roleEntryOf))
      if (!checked.ok) {
        throw new HostError(
          'invalid_params',
          checked.problems[0]?.message ?? 'Invalid role template package.',
        )
      }
      return {
        version: listing.version,
        manifest: checked.manifest,
        rawMarkdown: checked.rawMarkdown,
      }
    },
    'roles.installMarketplace': async ({ id }) => {
      const { listing, files } = await market.download(id, 'role')
      const outcome = await roles.installMarket(
        files.map(roleEntryOf),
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
        throw new HostError(
          'invalid_params',
          outcome.problems[0]?.message ?? 'Invalid role template package.',
        )
      }
      await market.count(listing.id, listing.version, 'install')
      return { role: outcome.role }
    },
    'roles.installFolder': ({ path }) => roles.installFolder(path),
    'roles.setMarketEnabled': ({ id, enabled }) => roles.setMarketEnabled(id, enabled),
    'roles.uninstallMarket': ({ id }) => roles.uninstallMarket(id),
    'roles.preparePublish': ({ slug }) => roles.preparePublish(slug, staging),
  }
}

/** ExtensionTools callbacks for Marketplace Bot templates and Role templates. */
export function templateExtensionDeps(
  get: () => {
    botTemplates: BotTemplateStore
    bots: BotManager
    roles: RolesService
    market: MarketCommunityService
  },
) {
  return {
    listBotTemplates: () => get().botTemplates.list(),
    installMarketplaceBotTemplate: async (listingId: string) => {
      const { botTemplates, market } = get()
      const { listing, files } = await market.download(listingId, 'bot-template')
      const outcome = await botTemplates.install(
        files.map(botEntryOf),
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
        throw new Error(outcome.problems[0]?.message ?? 'Invalid Bot template package.')
      }
      await market.count(listing.id, listing.version, 'install')
      return outcome.template
    },
    removeBotTemplate: (id: string) => get().botTemplates.remove(id),
    listBots: async () => (await get().bots.list()).bots,
    listMarketRoles: () => get().roles.listMarket(),
    installMarketplaceRole: async (listingId: string) => {
      const { roles, market } = get()
      const { listing, files } = await market.download(listingId, 'role')
      const outcome = await roles.installMarket(
        files.map(roleEntryOf),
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
        throw new Error(outcome.problems[0]?.message ?? 'Invalid role template package.')
      }
      await market.count(listing.id, listing.version, 'install')
      return outcome.role
    },
    setMarketRoleEnabled: (id: string, enabled: boolean) =>
      get().roles.setMarketEnabled(id, enabled),
    uninstallMarketRole: (id: string) => get().roles.uninstallMarket(id),
  }
}

export interface MarketArtifactStores {
  replyCards: ReplyCardStore
  cardDrafts: CardDrafts
  botTemplates: BotTemplateStore
  sessionReplyCards(mode: ReplyCardMode | undefined, sessionId: string): SessionReplyCards
}

/** Opens reply-card and Bot-template stores with change broadcasts wired. */
export function openMarketArtifactStores(
  userDataPath: string,
  log: LogFn,
  broadcast: (event: { type: 'cards.changed' } | { type: 'botTemplates.changed' }) => void,
): MarketArtifactStores {
  const replyCards = ReplyCardStore.open(userDataPath, log)
  const cardsChanged = () => broadcast({ type: 'cards.changed' })
  replyCards.onChange = cardsChanged
  const cardDrafts = new CardDrafts(replyCards, cardsChanged)
  const botTemplates = BotTemplateStore.open(userDataPath, log)
  botTemplates.onChange = () => broadcast({ type: 'botTemplates.changed' })
  return {
    replyCards,
    cardDrafts,
    botTemplates,
    sessionReplyCards: (mode, sessionId) =>
      sessionReplyCards(replyCards, cardDrafts, mode, sessionId),
  }
}

/** Opens RolesService and CommandsService with Marketplace role change broadcasts wired. */
export function openRoleAndCommandServices(deps: {
  userDataPath: string
  pluginResources(kind: 'roles' | 'commands'): Promise<PluginResource[]>
  kept(): { skills: readonly MarketSkill[]; mcp: readonly MarketServer[] }
  onRolesChanged(): void
  log: LogFn
}): { roles: RolesService; commands: CommandsService } {
  const roles = new RolesService({
    userDataPath: deps.userDataPath,
    plugins: () => deps.pluginResources('roles'),
    kept: deps.kept,
    changed: deps.onRolesChanged,
    log: deps.log,
  })
  const commands = new CommandsService({
    userDataPath: deps.userDataPath,
    plugins: () => deps.pluginResources('commands'),
    kept: deps.kept,
    log: deps.log,
  })
  return { roles, commands }
}

/** Collects every installed Marketplace listing id across skills, MCP, workflows, cards, and templates. */
export function collectKeptMarketListingIds(
  marketplace: { skills: readonly MarketSkill[]; mcp: readonly MarketServer[] },
  workflows: Pick<WorkflowLibrary, 'listingIds'>,
  stores: Pick<MarketArtifactStores, 'replyCards' | 'botTemplates'>,
  roles: Pick<RolesService, 'listingIds'>,
): string[] {
  return [
    ...[...marketplace.skills, ...marketplace.mcp].flatMap((item) => listingIdOf(item.id) ?? []),
    ...workflows.listingIds(),
    ...stores.replyCards.listingIds(),
    ...stores.botTemplates.listingIds(),
    ...roles.listingIds(),
  ]
}

/** Combines Bot group, avatar, reply-card, and Bot/Role template RPC handlers for Host. */
export function marketArtifactHandlers(
  bots: BotManager,
  stores: MarketArtifactStores,
  roles: RolesService,
  commands: CommandsService,
  market: MarketCommunityService,
  icons: MarketIcons,
  staging: PublishStaging,
  cardHost: CardArtifactHost,
) {
  return {
    'commands.list': async () => ({ commands: await commands.list() }),
    ...botGroupHandlers(bots.groups),
    ...avatarHandlers(bots, market, icons),
    ...cardHandlers(stores.replyCards, stores.cardDrafts, market, cardHost),
    ...templateHandlers(stores.botTemplates, bots, roles, market, staging),
  }
}
