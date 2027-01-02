// What a plugin can do, in plain sentences: what it adds to Kettu, what it needs filled in, where it
// connects, what its script may do and where it runs. They come from a package's contents, or from
// what a listing says before anything is downloaded, which is less.

import {
  AtIcon,
  BrowserIcon,
  BubbleChatIcon,
  CloudUploadIcon,
  ComputerTerminal01Icon,
  DashboardSpeed02Icon,
  GlobeIcon,
  Key01Icon,
  LayoutLeftIcon,
  Link01Icon,
  Notification03Icon,
  PlugSocketIcon,
  Search01Icon,
  Settings02Icon,
  Shield01Icon,
  Wrench01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { TFunction } from 'i18next'
import type { CommunityItem } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import { listedSystems, NATIVE_PERMISSION } from '@shared/plugin-native'
import { networkDomain } from '@shared/plugin-permissions'
import { parseLinkPattern } from '@shared/plugin-refs'
import { PLUGIN_SLOT_IDS } from '@shared/plugin-slots'
import {
  declaredSettings,
  settingTitle,
  type PluginContents,
  type PluginSetting,
} from '@shared/plugins'
import { slotIcon } from '@renderer/features/slots/plugin-icon'
import { languageText } from '@renderer/features/plugin-views/plugin-text'
import { MEMORY_GLYPH } from '@renderer/features/session/entries/tool-call-model'
import { formatMemoryLayerNames } from '@renderer/features/settings/memory-providers'
import { currentLocale } from '@renderer/lib/i18n'
import {
  inSentence,
  addsRows,
  ITEM_ICON,
  permissionRows,
  RUNS_PROGRAMS,
  scriptPermissions,
  type PluginItemKind,
} from './plugin-model'
import { permissionIcon } from './plugin-permission-icon'

export interface CanLine {
  key: string
  icon: IconSvgElement
  title: string
  line?: string
  risk?: 'high' | 'caution'
}

type T = TFunction<'marketplace'>

const BRIDGE = 'bots.bridge'
/** The one service whose token everyone gets from the same place, which is worth naming. */
const TELEGRAM = 'telegram'

const list = (names: readonly string[]): string =>
  new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(names)

/** The names of a few items, then how many more. */
function names(all: readonly string[], prefix = ''): string {
  const shown = all.slice(0, 4).map((name) => `${prefix}${name}`)
  const more = all.length - shown.length
  return more > 0 ? `${shown.join(', ')} +${more}` : shown.join(', ')
}

function channelLine(t: T, name: string): CanLine {
  return {
    key: `channel:${name}`,
    icon: BubbleChatIcon,
    title: t('market.next.channel', { name }),
    line: t('market.next.channelLine'),
  }
}

function tokenLine(t: T, name: string, telegram: boolean): CanLine {
  const locale = currentLocale()
  // Chinese sets a space between its own words and a Latin name.
  const gap = locale.startsWith('zh') && /^[!-~]/.test(name) ? ' ' : ''
  return {
    key: `secret:${name}`,
    icon: Key01Icon,
    title: telegram
      ? t('market.next.token')
      : t('market.next.secret', { name: gap + inSentence(name, locale) }),
    line: t('market.next.tokenLine'),
  }
}

function noticesLine(t: T, readsSessions: boolean): CanLine {
  return {
    key: 'notices',
    icon: Notification03Icon,
    title: t('market.next.notices'),
    line: readsSessions ? t('plugin.holds.channelsNote') : t('market.next.noticesLine'),
  }
}

/**
 * Where its script connects, what else it may do, and where it runs, which always comes last.
 * `told` names the permissions a line before these said already.
 */
function scriptLines(
  t: T,
  {
    script,
    permissions,
    told = [],
  }: { script: boolean; permissions: readonly string[]; told?: readonly string[] },
): CanLine[] {
  const domains = permissions.flatMap((permission) => networkDomain(permission) ?? [])
  const anywhere = permissions.some((each) => each === 'network:*' || each === 'network.custom')
  const others = permissionRows(
    permissions.filter((each) => networkDomain(each) === null && !told.includes(each)),
  )
  const lines: CanLine[] = []
  if (domains.length > 0) {
    lines.push({
      key: 'network',
      icon: GlobeIcon,
      title: t(anywhere ? 'market.next.address' : 'market.next.net', { site: list(domains) }),
      ...(anywhere ? {} : { line: t('market.next.netLine') }),
    })
  }
  for (const row of others) {
    lines.push({
      key: row.permission,
      icon: permissionIcon(row),
      title: t(row.nameKey as 'plugin.permission.tools.name'),
      line: t(row.descriptionKey as 'plugin.permission.tools.description'),
      ...(row.risk === 'normal' ? {} : { risk: row.risk }),
    })
  }
  if (!script) {
    lines.push({
      key: 'sandbox',
      icon: Shield01Icon,
      title: t('market.next.noCode'),
      line: t('market.next.noCodeLine'),
    })
  } else if (permissions.includes(RUNS_PROGRAMS)) {
    lines.push({ key: 'sandbox', icon: Shield01Icon, title: t('market.next.outside') })
  } else {
    lines.push({
      key: 'sandbox',
      icon: Shield01Icon,
      title: t('market.next.sandbox'),
      line: t('market.next.sandboxLine'),
    })
  }
  return lines
}

const ITEMS = [
  ['skills', 'skill', ''],
  ['commands', 'command', '/'],
  ['roles', 'role', ''],
  ['workflows', 'workflow', ''],
  ['themes', 'theme', ''],
  ['templates', 'template', ''],
  ['cards', 'card', ''],
] as const satisfies readonly [keyof PluginContents, PluginItemKind, string][]

function itemLine(
  t: T,
  field: (typeof ITEMS)[number][0],
  kind: PluginItemKind,
  all: readonly string[],
): CanLine {
  const said = names(all)
  return {
    key: field,
    icon: ITEM_ICON[kind],
    title: t(`plugin.holds.${field}`, { count: all.length }),
    line: kind === 'workflow' ? `${said} · ${t('plugin.holds.workflowNote')}` : said,
  }
}

/** The secrets it can not work without, on its own page or for each Bot it is connected to. */
function secretsOf(contents: PluginContents): { name: string; telegram: boolean }[] {
  const locale = currentLocale()
  const own = declaredSettings(contents)
    .filter((setting) => setting.type === 'secret' && setting.required)
    .map((setting) => ({ name: settingTitle(setting, locale), telegram: false }))
  const channels = (contents.botChannels ?? []).flatMap((channel) =>
    (channel.connection?.fields ?? [])
      .filter((field) => field.type === 'secret' && field.required)
      .map((field) => ({
        name: settingTitle(field, locale),
        telegram: channel.id === TELEGRAM,
      })),
  )
  const seen = new Set<string>()
  return [...own, ...channels].filter(({ name }) => !seen.has(name) && seen.add(name))
}

/** What the package itself says. `official` is Kettu's own, whose channels it vouches for. */
export function contentsCan(
  t: T,
  contents: PluginContents,
  { official = false }: { official?: boolean } = {},
): CanLine[] {
  const locale = currentLocale()
  const text = (words: Parameters<typeof languageText>[0]) => languageText(words, locale)
  const permissions = scriptPermissions(contents)
  const lines: CanLine[] = []
  const add = (line: CanLine) => lines.push(line)

  for (const channel of contents.botChannels ?? []) add(channelLine(t, text(channel.title)))
  if (contents.channels?.length) add(noticesLine(t, permissions.includes('sessions.content')))
  for (const [field, kind, prefix] of ITEMS) {
    const all = ((contents[field] as { name: string }[] | undefined) ?? []).map(
      (item) => `${prefix}${item.name}`,
    )
    if (all.length > 0) add(itemLine(t, field, kind, all))
  }
  for (const server of contents.servers) {
    const url = server.type === 'stdio' ? null : URL.parse(server.runs)
    add({
      key: `server:${server.name}`,
      icon: PlugSocketIcon,
      title: t('plugin.holds.server', { name: server.name }),
      line: url
        ? t('plugin.holds.connectsTo', { host: url.host })
        : t('plugin.holds.runs', { command: server.runs }),
      // It runs as the user, not in the sandbox its script is kept in.
      ...(url ? {} : { risk: 'high' as const }),
    })
  }
  for (const slot of PLUGIN_SLOT_IDS) {
    // Overview was replaced by Inbox; `overview.card` stays accepted for compatibility without being shown.
    if (slot === 'overview.card') continue
    const entries = (contents.slots ?? []).filter((entry) => entry.slot === slot)
    if (entries.length === 0) continue
    const takes = [
      ...new Set(
        entries.flatMap(({ when = {} }) => [
          ...(when.extensions ?? []).map((extension) => `.${extension}`),
          ...(when.languages ?? []),
          ...(when.hosts ?? []),
        ]),
      ),
    ]
    const one = slot === 'sidebar.page' && entries.length === 1
    add({
      key: `slot:${slot}`,
      icon: one ? BrowserIcon : slotIcon(entries[0]!),
      title: one
        ? t('market.next.page')
        : t(`plugin.holds.slot.${slot}`, { count: entries.length }),
      line: one
        ? t('market.next.pageLine')
        : [
            names(entries.map((entry) => text(entry.title))),
            ...(takes.length > 0 ? [names(takes)] : []),
            t(`plugin.holds.slotNote.${slot}`),
          ].join(' · '),
    })
  }
  if (contents.views.length > 0) {
    add({
      key: 'views',
      icon: LayoutLeftIcon,
      title: t('plugin.holds.views', { count: contents.views.length }),
      line: `${names(contents.views.map((view) => text(view.title)))} · ${t('plugin.holds.viewsNote')}`,
    })
  }
  if (contents.tools.length > 0) {
    add({
      key: 'tools',
      icon: Wrench01Icon,
      title: t('plugin.holds.tools', { count: contents.tools.length }),
      line: `${names(contents.tools.map((tool) => tool.name))} · ${t('plugin.holds.toolsNote')}`,
    })
  }
  if (contents.mentions.length > 0) {
    add({
      key: 'mentions',
      icon: AtIcon,
      title: t('plugin.holds.mentions', { count: contents.mentions.length }),
      line: `${names(contents.mentions.map((source) => text(source.title)))} · ${t('plugin.holds.mentionsNote')}`,
    })
  }
  if (contents.links.length > 0) {
    const hosts = [
      ...new Set(
        contents.links.flatMap((link) =>
          link.patterns.flatMap((pattern) => parseLinkPattern(pattern)?.host ?? []),
        ),
      ),
    ]
    add({
      key: 'links',
      icon: Link01Icon,
      title: t('plugin.holds.links', { count: contents.links.length }),
      line: `${names(hosts)} · ${t('plugin.holds.linksNote')}`,
    })
  }
  if (contents.actions?.length) {
    add({
      key: 'actions',
      icon: Search01Icon,
      title: t('plugin.holds.actions', { count: contents.actions.length }),
      line: `${names(contents.actions.map((action) => text(action.title)))} · ${t('plugin.holds.actionsNote')}`,
    })
  }
  const { syncBackend, quotaSource, memoryBackend } = contents
  if (syncBackend) {
    add({
      key: 'syncBackend',
      icon: CloudUploadIcon,
      title: t('plugin.holds.syncBackend', { title: text(syncBackend.title) || syncBackend.id }),
      line: t('plugin.holds.syncBackendNote'),
    })
  }
  if (quotaSource) {
    add({
      key: 'quotaSource',
      icon: DashboardSpeed02Icon,
      title: t('plugin.holds.quotaSource', { title: text(quotaSource.title) || quotaSource.id }),
      line: t('plugin.holds.quotaSourceNote'),
    })
  }
  if (memoryBackend) {
    add({
      key: 'memoryBackend',
      icon: MEMORY_GLYPH,
      title: t('plugin.holds.memoryBackend', {
        title: text(memoryBackend.title) || memoryBackend.id,
      }),
      line: t('plugin.holds.memoryBackendNote', {
        layers: formatMemoryLayerNames(
          memoryBackend.layers,
          (layer) => t(`plugin.memoryLayer.${layer}`),
          locale,
        ),
      }),
    })
  }
  const secrets = secretsOf(contents)
  for (const { name, telegram } of secrets) add(tokenLine(t, name, telegram))
  const rest = declaredSettings(contents).filter((setting) => !isSaidSecret(setting))
  if (rest.length > 0) {
    add({
      key: 'settings',
      icon: Settings02Icon,
      title: t('plugin.holds.settings'),
      line: names(rest.map((setting) => settingTitle(setting, locale))),
    })
  }
  return [
    ...lines,
    ...scriptLines(t, {
      script: contents.script !== null,
      permissions,
      told: official && contents.botChannels?.length ? [BRIDGE] : [],
    }),
  ]
}

/** What stands under its own heading on an installed plugin's page, each with a way to it. */
const HAS_OWN_PLACE = new Set<string>([
  ...ITEMS.map(([field]) => field),
  'views',
  'tools',
  'mentions',
  'links',
  'actions',
  'syncBackend',
  'quotaSource',
  'memoryBackend',
  'settings',
])

/** The same for its own page, without what that page tells of further down. */
export function installedCan(
  t: T,
  contents: PluginContents,
  options: { official?: boolean } = {},
): CanLine[] {
  return contentsCan(t, contents, options).filter(
    ({ key }) =>
      !HAS_OWN_PLACE.has(key) &&
      !key.startsWith('server:') &&
      (!key.startsWith('slot:') || key === 'slot:sidebar.page'),
  )
}

const isSaidSecret = (setting: PluginSetting) => setting.type === 'secret' && setting.required

/** The name of the service a Bot channel plugin is for: "Telegram" of "Telegram Bot". */
const serviceName = (name: string): string => name.replace(/\s*Bot(?:\s*渠道)?$/i, '') || name

/** What a listing says of its version, which is what its publisher's check found in it. */
export function listingCan(
  t: T,
  listing: Pick<CommunityItem | MarketListing, 'adds' | 'category' | 'official' | 'slug'>,
  name: string,
): CanLine[] {
  const adds = listing.adds ?? []
  const permissions = adds.find((group) => group.label === 'script')?.items ?? []
  const channel = listing.category === 'bots' || permissions.includes(BRIDGE)
  const lines: CanLine[] = []
  if (channel) {
    lines.push(channelLine(t, serviceName(name)))
    if (listing.official && listing.slug === `${TELEGRAM}-bot`) lines.push(tokenLine(t, '', true))
  }
  if (listing.category === 'notifications') {
    lines.push(noticesLine(t, permissions.includes('sessions.content')))
  }
  const rows = addsRows(adds)
  for (const [field, kind] of ITEMS) {
    const all = rows.filter((row) => row.kind === kind).map((row) => row.title)
    if (all.length > 0) lines.push(itemLine(t, field, kind, all))
  }
  for (const row of rows) {
    if (row.kind !== 'server') continue
    lines.push({
      key: `server:${row.title}`,
      icon: PlugSocketIcon,
      title: t('plugin.holds.server', { name: row.title }),
    })
  }
  const programs = adds.find((group) => group.label === 'native')?.items ?? []
  if (programs.length > 0) {
    lines.push({
      key: 'native',
      icon: ComputerTerminal01Icon,
      title: t('redesign.adds.native'),
      line: listedSystems(programs).join(', '),
      risk: 'high',
    })
  }
  return [
    ...lines,
    ...scriptLines(t, {
      script: adds.some((group) => group.label === 'script'),
      permissions: permissions.filter((each) => each !== NATIVE_PERMISSION),
      told: listing.official && channel ? [BRIDGE] : [],
    }),
  ]
}
