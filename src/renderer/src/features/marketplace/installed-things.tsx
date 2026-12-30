// Everything that is installed on the computer shown, whatever its kind, in one shape: its name,
// its tile, who made it and the page it opens. Installed, its panel and the search all read it.

import { useMemo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { InstalledAvatarPack } from '@shared/avatar-packs'
import type { InstalledBotTemplate } from '@shared/bot-templates'
import { cardDescription, cardName, type InstalledCard } from '@shared/market-cards'
import type { InstalledMarketRole } from '@shared/role-templates'
import { roleText, templateText } from '@shared/template-view'
import { listingIdOf, type CommunityItem } from '@shared/market-community'
import {
  catalogSkillId,
  displayTitle,
  type MarketServer,
  type MarketSkill,
} from '@shared/marketplace'
import { inferSkillScenario, type SortableMarketCategory } from '@shared/marketplace-discover'
import { nativePluginLocaleText, type NativePluginRecord } from '@shared/native-plugins'
import { pluginItem, type InstalledKettuPlugin } from '@shared/plugins'
import { BUILTIN_THEME_ID, themeVariant, type InstalledTheme } from '@shared/themes'
import type { WireWorkflowEntry } from '@shared/workflow'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import {
  avatarPackHostKey,
  EMPTY_AVATAR_PACKS,
  useAvatarPacksStore,
} from '@renderer/stores/avatar-packs'
import { useHostScope } from '@renderer/stores/host-scope'
import { useCards } from '@renderer/stores/market-cards'
import { useBotTemplates, useMarketRoles } from '@renderer/stores/market-templates'
import type { MarketplaceStore } from '@renderer/stores/marketplace'
import { useThemesStore } from '@renderer/stores/themes'
import { openMarketplace, type MarketplaceInstalledTab } from '@renderer/stores/view'
import { listingOf } from './hooks'
import { useKeptServers } from './kept-servers-hook'
import { openCard } from './installed-card-shown'
import { openPack } from './installed-pack-shown'
import {
  catalogMaker,
  KETTU_HANDLE,
  KETTU_MAKER,
  listingMaker,
  serverMaker,
  type Maker,
} from './makers'
import { BotTemplateTile, PackTile, SwatchTile } from './market-tiles'
import { itemKey, keptItemKey, type Listing } from './model'
import { nativePluginItemKey, useNativePlugins } from './native-plugin-hooks'
import { NativePluginIcon } from './native-plugin-icon'
import { useInstalledPlugins } from './plugin-hooks'
import { openPluginPage } from './plugin-landing'
import { useInstalledThemesForHost } from './theme-hooks'
import {
  cardSubject,
  kettuPluginSubject,
  roleSubject,
  serverSubject,
  skillSubject,
  workflowSubject,
} from './tile-art'
import { ItemTile } from './tiles'
import { useInstalledText } from './use-item-text'
import { useWorkflows } from './workflow-actions'
import { kettuPublisher, listingOrigin } from './workflow-model'

interface ThingBase {
  /** The same as the key of its update and of what it waits for: its kind and its id. */
  key: string
  kind: SortableMarketCategory
  name: string
  /** What it is for, in one line. */
  line: string | null
  /** What else a search finds it by. */
  words: readonly (string | null | undefined)[]
  maker: Maker
  tile: ReactNode
  open: () => void
}

export type HereThing = ThingBase &
  (
    | { is: 'mcp'; server: MarketServer; listing: Listing }
    | { is: 'skill'; skill: MarketSkill }
    | { is: 'workflow'; entry: WireWorkflowEntry }
    | { is: 'plugin'; plugin: InstalledKettuPlugin }
    | { is: 'native'; native: NativePluginRecord }
    /** Kettu's own look, which is there without being installed, has no `theme`. */
    | { is: 'theme'; theme: InstalledTheme | null }
    | { is: 'pack'; pack: InstalledAvatarPack }
    | { is: 'card'; card: InstalledCard }
    | { is: 'botTemplate'; template: InstalledBotTemplate }
    | { is: 'role'; role: InstalledMarketRole }
  )

/** The filter of Installed each kind stands under. */
export const KIND_TAB: Record<SortableMarketCategory, MarketplaceInstalledTab> = {
  mcp: 'mcp',
  skills: 'skills',
  workflow: 'workflows',
  templates: 'templates',
  plugins: 'plugins',
  themes: 'themes',
}

type Pages = Pick<MarketplaceStore, 'communityListings' | 'communityPages'>

/** A listing as last read, for the name and the picture of its publisher. */
function readListing(
  { communityListings, communityPages }: Pages,
  id: string,
): Pick<CommunityItem, 'handle' | 'official' | 'publisher'> | null {
  const page = communityListings[id]
  const read = page?.listing
  if (read?.state === 'listed') return read.listing
  for (const pages of Object.values(communityPages)) {
    const found =
      pages.items.find((item) => item.id === id) ?? pages.yours.find((item) => item.id === id)
    if (found) return found
  }
  return null
}

const handleOf = (origin: string | null | undefined): string | null =>
  /^@([^/]+)/.exec(origin ?? '')?.[1] ?? null

/** Who made something that is here, from its listing where that was read, else from what it kept. */
export function useMakers() {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { useMarketplaceStore } = scope
  const communityListings = useMarketplaceStore((s) => s.communityListings)
  const communityPages = useMarketplaceStore((s) => s.communityPages)
  // Who publishes what the catalogs list, and what a plugin brought along, by the plugin.
  const servers = useMarketplaceStore((s) => s.catalog)
  const catalog = useMarketplaceStore((s) => s.skills?.catalog)
  const plugins = useInstalledPlugins()
  const texts = useInstalledText()
  return useMemo(() => {
    void servers
    const you: Maker = { name: t('market.person.you'), page: null, shape: 'person', key: 'you' }
    const listed = (id: string, handle: string | null, official = false): Maker => {
      const item = readListing({ communityListings, communityPages }, id)
      if (item) return listingMaker(item)
      if (official || handle === KETTU_HANDLE || handle === 'kettu') return KETTU_MAKER
      return handle
        ? listingMaker({ handle, official: false })
        : { name: t('community.source'), page: null, shape: 'org' }
    }
    const repository = (url: string): Maker => {
      const owner = URL.parse(url)?.pathname.split('/')[1]
      return (
        (owner ? catalogMaker(owner, false) : null) ?? {
          name: 'GitHub',
          page: null,
          shape: 'org',
        }
      )
    }
    const plugin = ({ source, contents, origin }: InstalledKettuPlugin): Maker =>
      source.kind === 'kettu'
        ? listed(source.id, handleOf(origin))
        : source.kind === 'github'
          ? repository(source.url)
          : contents.author
            ? { name: contents.author, page: null, shape: 'person' }
            : you
    const bringer = (id: string): Maker | null => {
      const from = pluginItem(id)
      const found = from && plugins?.find((item) => item.id === from.pluginId)
      return found
        ? { name: texts.plugin(found).name, page: null, shape: 'org', key: found.id }
        : null
    }
    const mcp = (server: MarketServer): Maker => {
      if (server.source === 'kettu') return listed(listingIdOf(server.id) ?? '', null)
      if (server.source === 'registry') {
        const space = server.id.split('/')[0]!.split('.').at(-1)!
        return serverMaker(listingOf(scope, server)) ?? { name: space, page: null, shape: 'org' }
      }
      return bringer(server.id) ?? you
    }
    const skill = (item: MarketSkill): Maker => {
      switch (item.source) {
        case 'kettu':
          return listed(listingIdOf(item.id) ?? '', handleOf(item.origin))
        case 'github':
          return repository(item.origin)
        case 'catalog': {
          const from = catalog?.find((one) => one.id === item.id)
          const owner = from?.publisher ?? catalogSkillId(item.id)?.repository.split('/')[0]
          const verified =
            from?.official === true || from?.trust === 'official' || from?.trust === 'verified'
          return catalogMaker(owner ?? null, verified) ?? you
        }
        default:
          return bringer(item.id) ?? you
      }
    }
    const workflow = (entry: WireWorkflowEntry): Maker => {
      const origin = listingOrigin(entry)
      return origin
        ? listed(origin.listingId, origin.handle, origin.official === true)
        : kettuPublisher(entry)
          ? KETTU_MAKER
          : you
    }
    return { you, listed, repository, mcp, skill, workflow, plugin }
  }, [scope, communityListings, communityPages, servers, catalog, plugins, texts, t])
}

/**
 * What the computer shown has, in the order it came. Kettu's own look comes first where `builtIn`
 * asks for it, since nothing was installed for it.
 */
export function useHereThings({ builtIn = false }: { builtIn?: boolean } = {}): HereThing[] {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { hostId, useMarketplaceStore, useSettingsStore } = scope
  const locale = currentLocale()
  const texts = useInstalledText()
  const makers = useMakers()
  const servers = useKeptServers('')
  const skills = useSettingsStore((s) => s.settings.marketplace.skills)
  const catalog = useMarketplaceStore((s) => s.skills?.catalog)
  const plugins = useInstalledPlugins()
  const native = useNativePlugins()
  const { entries } = useWorkflows()
  const localThemes = useThemesStore((s) => s.state.installed)
  const hostThemes = useInstalledThemesForHost(hostId)
  const packs = useAvatarPacksStore(
    (s) => s.packsByHost[avatarPackHostKey(hostId)] ?? EMPTY_AVATAR_PACKS,
  )

  const cards = useCards(hostId)
  const botTemplates = useBotTemplates(hostId)
  const marketRoles = useMarketRoles(hostId)

  return useMemo(() => {
    const things: HereThing[] = []
    for (const { server, listing } of servers) {
      things.push({
        is: 'mcp',
        key: `mcp:${server.id}`,
        kind: 'mcp',
        name: server.title,
        line: listing.description,
        words: [server.name, listing.publisher, listing.description, ...(listing.keywords ?? [])],
        maker: makers.mcp(server),
        tile: <ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />,
        open: () => openMarketplace({ item: keptItemKey('mcp', server.id), tab: 'installed' }),
        server,
        listing,
      })
    }

    const listedSkills = new Map((catalog ?? []).map((skill) => [skill.id, skill]))
    for (const skill of skills) {
      const listed = skill.source === 'catalog' ? listedSkills.get(skill.id) : undefined
      const { name, description } = texts.skill(skill)
      things.push({
        is: 'skill',
        key: `skill:${skill.id}`,
        kind: 'skills',
        name,
        line: description || null,
        words: [
          displayTitle(skill.name),
          skill.name,
          skill.displayName,
          skill.description,
          skill.origin,
        ],
        maker: makers.skill(skill),
        tile: (
          <ItemTile
            subject={skillSubject(skill.name, listed ? inferSkillScenario(listed) : undefined)}
          />
        ),
        open: () => openMarketplace({ item: keptItemKey('skill', skill.id), tab: 'installed' }),
        skill,
      })
    }

    for (const entry of entries) {
      const origin = listingOrigin(entry)
      const { name, description } = texts.workflow(entry)
      things.push({
        is: 'workflow',
        key: `wf:${entry.id}`,
        kind: 'workflow',
        name,
        line: description || null,
        words: [entry.id, description, entry.workflow?.name, origin?.handle],
        maker: makers.workflow(entry),
        tile: <ItemTile subject={workflowSubject(entry)} />,
        open: () =>
          openMarketplace({ item: itemKey({ kind: 'workflow', id: entry.id }), tab: 'installed' }),
        entry,
      })
    }

    if (hostId === null && !isWeb) {
      for (const record of native.plugins) {
        if (record.installState === 'not-installed') continue
        const text = nativePluginLocaleText(record.manifest, locale)
        things.push({
          is: 'native',
          key: `native:${record.id}`,
          kind: 'plugins',
          name: text.title,
          line: text.summary ?? text.description ?? null,
          words: [
            record.manifest.name,
            text.description,
            record.platformLabel,
            record.manifest.publisher,
          ],
          maker: record.manifest.official
            ? KETTU_MAKER
            : (catalogMaker(record.manifest.publisher, false) ?? makers.you),
          tile: <NativePluginIcon id={record.id} size="row" />,
          open: () =>
            openMarketplace({
              item: nativePluginItemKey(record.id),
              tab: 'installed',
              hostId: null,
            }),
          native: record,
        })
      }
    }
    for (const plugin of plugins ?? []) {
      const { contents } = plugin
      const { name, description } = texts.plugin(plugin)
      things.push({
        is: 'plugin',
        key: `plugin:${plugin.id}`,
        kind: 'plugins',
        name,
        line: description || null,
        words: [contents.name, contents.author, description, plugin.origin],
        maker: makers.plugin(plugin),
        tile: (
          <ItemTile subject={kettuPluginSubject({ name: contents.name, icon: contents.icon })} />
        ),
        open: () => openPluginPage(plugin.id),
        plugin,
      })
    }

    if (builtIn && hostId === null) {
      things.push({
        is: 'theme',
        key: `theme:${BUILTIN_THEME_ID}`,
        kind: 'themes',
        name: 'Kettu',
        line: t('market.installed.builtIn'),
        words: ['default'],
        maker: KETTU_MAKER,
        tile: <SwatchTile />,
        open: () =>
          openMarketplace({
            item: itemKey({ kind: 'theme', id: BUILTIN_THEME_ID }),
            tab: 'installed',
          }),
        theme: null,
      })
    }
    for (const theme of hostId === null ? localThemes : hostThemes) {
      const { name, description } = texts.theme(theme)
      const from = theme.marketplace
      things.push({
        is: 'theme',
        key: `theme:${theme.id}`,
        kind: 'themes',
        name,
        line: description || null,
        words: [theme.theme.name, theme.theme.author, description, theme.plugin?.title],
        maker: from
          ? makers.listed(from.listingId, from.handle ?? null, from.official)
          : theme.plugin
            ? { name: theme.plugin.title, page: null, shape: 'org', key: theme.plugin.id }
            : theme.github
              ? makers.repository(theme.github.url)
              : theme.theme.author
                ? { name: theme.theme.author, page: null, shape: 'person' }
                : makers.you,
        tile: (
          <SwatchTile
            light={themeVariant(theme.theme, 'light')?.colors}
            dark={themeVariant(theme.theme, 'dark')?.colors}
          />
        ),
        open: () => {
          // A theme of another computer has the page of its listing alone.
          if (hostId === null) {
            openMarketplace({ item: itemKey({ kind: 'theme', id: theme.id }), tab: 'installed' })
          } else if (from) {
            openMarketplace({
              item: itemKey({ kind: 'community', id: from.listingId }),
              tab: 'installed',
              hostId,
            })
          }
        },
        theme,
      })
    }
    for (const pack of packs) {
      const { name, description } = texts.avatarPack(pack)
      const { source } = pack
      things.push({
        is: 'pack',
        key: `pack:${pack.id}`,
        kind: 'themes',
        name,
        line: description || null,
        words: [pack.name, description, ...pack.avatars.map((avatar) => avatar.name)],
        maker:
          source.kind === 'marketplace'
            ? makers.listed(source.listingId, source.handle)
            : source.kind === 'github'
              ? makers.repository(`https://github.com/${source.repo}`)
              : makers.you,
        tile: <PackTile item={null} pack={pack} />,
        open: () => openPack(pack),
        pack,
      })
    }
    for (const card of cards ?? []) {
      const { source } = card
      const fromPlugin =
        source.kind === 'plugin'
          ? (plugins?.find((item) => item.id === source.pluginId) ?? null)
          : null
      const pluginOrigin =
        source.kind === 'plugin'
          ? {
              name: fromPlugin ? texts.plugin(fromPlugin).name : source.plugin,
              page: null,
              shape: 'org' as const,
              key: source.pluginId,
            }
          : null
      things.push({
        is: 'card',
        key: `card:${card.ref}`,
        kind: 'themes',
        name: cardName(card, locale),
        line: cardDescription(card, locale) || null,
        words: [card.name, card.description, card.author, pluginOrigin?.name],
        maker:
          source.kind === 'marketplace'
            ? makers.listed(source.listingId, source.handle)
            : (pluginOrigin ?? makers.you),
        tile: <ItemTile subject={cardSubject(card.id)} />,
        open: () => openCard(card),
        card,
      })
    }
    for (const template of botTemplates ?? []) {
      const { source } = template
      const text = templateText(template, locale)
      things.push({
        is: 'botTemplate',
        key: `bot-template:${template.id}`,
        kind: 'templates',
        name: text.name,
        line: text.description || null,
        words: [text.name, text.description, template.name, template.slug, template.description],
        maker:
          source.kind === 'marketplace'
            ? makers.listed(source.listingId, source.handle)
            : makers.you,
        tile: (
          <BotTemplateTile
            name={text.name}
            avatar={template.manifest.identity?.avatar}
            staticDataUrl={template.staticAvatarDataUrl ?? null}
          />
        ),
        open: () => {
          if (source.kind === 'marketplace') {
            openMarketplace({
              item: itemKey({ kind: 'community', id: source.listingId }),
              tab: 'installed',
            })
          }
        },
        template,
      })
    }
    for (const role of marketRoles ?? []) {
      const { source } = role
      const text = roleText(role, locale)
      things.push({
        is: 'role',
        key: `role:${role.id}`,
        kind: 'templates',
        name: text.name,
        line: text.description || null,
        words: [text.name, text.description, role.title, role.slug, role.description],
        maker:
          source.kind === 'marketplace'
            ? makers.listed(source.listingId, source.handle)
            : makers.you,
        tile: <ItemTile subject={roleSubject(role.slug)} />,
        open: () => {
          if (source.kind === 'marketplace') {
            openMarketplace({
              item: itemKey({ kind: 'community', id: source.listingId }),
              tab: 'installed',
            })
          }
        },
        role,
      })
    }
    return things
  }, [
    servers,
    skills,
    catalog,
    entries,
    plugins,
    native.plugins,
    localThemes,
    hostThemes,
    packs,
    cards,
    botTemplates,
    marketRoles,
    builtIn,
    hostId,
    locale,
    makers,
    texts,
    t,
  ])
}
