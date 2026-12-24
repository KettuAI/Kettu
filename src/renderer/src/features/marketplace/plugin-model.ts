// What the Marketplace shows of a Kettu plugin: the tags of what a package holds, its items for its
// page, and its permissions for the consent. They come from a package's contents, or from the
// names a listing's publisher check gave before anything was downloaded.

import type { IconSvgElement } from '@hugeicons/react'
import {
  CodeIcon,
  CommandLineIcon,
  Flowchart01Icon,
  Layout01Icon,
  PaintBoardIcon,
  PlugSocketIcon,
  SparklesIcon,
  UserSettings01Icon,
} from '@hugeicons/core-free-icons'
import type { ArtifactTypeName } from '@shared/artifact-types'
import type { MarketRuntimeTier, PublishAdds } from '@shared/market-publish'
import type { MarketServer } from '@shared/marketplace'
import { NATIVE_PERMISSION } from '@shared/plugin-native'
import { serverSecretKeys } from '@shared/plugin-secret-refs'
import {
  declaredSettings,
  describePermission,
  effectiveSetting,
  pluginItem,
  pluginText,
  settingTitle,
  type InstalledKettuPlugin,
  type PermissionRisk,
  type PluginAdded,
  type PluginContents,
  type PluginItem,
  type PluginServer,
  type PluginSetting,
  type PluginTemplateSummary,
} from '@shared/plugins'
import { sameSettingValue } from '@shared/plugin-settings'
import { languageText } from '@renderer/features/plugin-views/plugin-text'
import { currentLocale, i18n } from '@renderer/lib/i18n'

// Bound to the namespace only: each call reads the language shown at the time.
const tm = i18n.getFixedT(null, 'marketplace')

/** The kinds of item a plugin holds, in the order its page lists them. */
export const ITEM_KINDS = [
  'skill',
  'server',
  'command',
  'role',
  'workflow',
  'theme',
  'template',
] as const
export type PluginItemKind = (typeof ITEM_KINDS)[number]

export const ITEM_ICON: Record<PluginItemKind, IconSvgElement> = {
  skill: SparklesIcon,
  server: PlugSocketIcon,
  command: CommandLineIcon,
  role: UserSettings01Icon,
  workflow: Flowchart01Icon,
  theme: PaintBoardIcon,
  template: Layout01Icon,
}

/** A small tag under a plugin's line: how many it holds of a kind, or its one server's name. */
export type PluginTag =
  | { kind: Exclude<PluginItemKind, 'server'>; count: number }
  | { kind: 'server'; count: number; name: string | null }
  | { kind: 'script' }

export const SCRIPT_ICON = CodeIcon

function tagsOf(
  counts: Record<PluginItemKind, number>,
  server: string | null,
  script: boolean,
): PluginTag[] {
  const tags: PluginTag[] = []
  for (const kind of ITEM_KINDS) {
    if (counts[kind] === 0) continue
    tags.push(
      kind === 'server'
        ? { kind, count: counts.server, name: counts.server === 1 ? server : null }
        : { kind, count: counts[kind] },
    )
  }
  if (script) tags.push({ kind: 'script' })
  return tags
}

/** The tags of what an installed or inspected package holds. */
export function contentsTags(contents: PluginContents): PluginTag[] {
  return tagsOf(
    {
      skill: contents.skills.length,
      server: contents.servers.length,
      command: contents.commands.length,
      role: contents.roles.length,
      workflow: contents.workflows.length,
      theme: contents.themes.length,
      template: contents.templates.length,
    },
    contents.servers[0]?.name ?? null,
    contents.script !== null,
  )
}

const ADDS_KIND: Record<string, PluginItemKind> = {
  skills: 'skill',
  servers: 'server',
  commands: 'command',
  roles: 'role',
  workflows: 'workflow',
  themes: 'theme',
  templates: 'template',
}

/** The tags of what a listing's publisher check says its version holds. */
export function addsTags(adds: PublishAdds[] | undefined): PluginTag[] {
  const counts = Object.fromEntries(ITEM_KINDS.map((kind) => [kind, 0])) as Record<
    PluginItemKind,
    number
  >
  let server: string | null = null
  let script = false
  for (const group of adds ?? []) {
    if (group.label === 'script') {
      script = true
      continue
    }
    const kind = ADDS_KIND[group.label]
    if (!kind) continue
    counts[kind] += group.items.length
    if (kind === 'server') server = group.items[0] ?? null
  }
  return tagsOf(counts, server, script)
}

/** How many items a package holds. */
export function itemCount(contents: PluginContents): number {
  return (
    contents.skills.length +
    contents.servers.length +
    contents.commands.length +
    contents.roles.length +
    contents.workflows.length +
    contents.themes.length +
    contents.templates.length
  )
}

export function pluginTitle(contents: PluginContents, locale: string): string {
  return pluginText(contents.titles, contents.title, locale)
}

export function pluginDescription(contents: PluginContents, locale: string): string {
  return pluginText(contents.descriptions, contents.description, locale)
}

/** One line of a plugin's page: what an item is, and a sentence about it. */
export interface PluginItemRow {
  kind: PluginItemKind
  /** Original item name, used on the installed plugin page to open its management view. */
  name?: string
  title: string
  /** The sentence under the title, when the package gives one. */
  line: string | null
  /** For an artifact template: the built-in artifact type it creates. */
  artifactType?: ArtifactTypeName
  /** For an artifact template: number of starter files bundled with it. */
  starterCount?: number
  /** For an MCP server: where it connects, or what it runs. */
  runs?: { url: string } | { command: string }
}

function serverRuns(server: PluginServer): PluginItemRow['runs'] {
  if (server.type === 'stdio') return { command: server.runs }
  const url = URL.parse(server.runs)
  return { url: url?.host ?? server.runs }
}

/** The rows of what a plugin's script added while it ran. */
export function addedRows(added: PluginAdded | undefined): PluginItemRow[] {
  return added ? itemRows({ ...added, roles: [], workflows: [], themes: [], templates: [] }) : []
}

/** The rows of "In this plugin" for a package's contents. */
export function contentsRows(contents: PluginContents): PluginItemRow[] {
  return itemRows(contents)
}

type Holds = Pick<PluginContents, 'servers'> &
  Record<
    'skills' | 'commands' | 'roles' | 'workflows' | 'themes' | 'templates',
    readonly Omit<PluginItem, 'path'>[]
  >

function itemRows(contents: Holds): PluginItemRow[] {
  const rows: PluginItemRow[] = []
  for (const skill of contents.skills) {
    rows.push({
      kind: 'skill',
      name: skill.name,
      title: skill.name,
      line: skill.description || null,
    })
  }
  for (const server of contents.servers) {
    rows.push({
      kind: 'server',
      name: server.name,
      title: server.name,
      line: null,
      runs: serverRuns(server),
    })
  }
  for (const [kind, items] of [
    ['command', contents.commands],
    ['role', contents.roles],
    ['workflow', contents.workflows],
    ['theme', contents.themes],
    ['template', contents.templates],
  ] as const) {
    for (const item of items) {
      rows.push({
        kind,
        name: item.name,
        title: kind === 'command' ? `/${item.name}` : (item.title ?? item.name),
        line: item.description || null,
        ...(kind === 'template' && item.artifactType ? { artifactType: item.artifactType } : {}),
      })
    }
  }
  return rows
}

/** Enriches template rows with live validated metadata from `plugins.templates`. */
export function mergeTemplateRows(
  rows: readonly PluginItemRow[],
  templates: readonly PluginTemplateSummary[],
): PluginItemRow[] {
  if (templates.length === 0) return [...rows]
  const byName = new Map(templates.map((tpl) => [tpl.name, tpl]))
  const matched = new Set<string>()
  const out = rows.map((row) => {
    if (row.kind !== 'template' || !row.name) return row
    const tpl = byName.get(row.name)
    if (!tpl) return row
    matched.add(row.name)
    return {
      ...row,
      title: tpl.title || row.title,
      line: tpl.summary || row.line,
      artifactType: tpl.type,
      starterCount: tpl.files.length,
    }
  })
  for (const tpl of templates) {
    if (matched.has(tpl.name)) continue
    out.push({
      kind: 'template',
      name: tpl.name,
      title: tpl.title,
      line: tpl.summary || null,
      artifactType: tpl.type,
      starterCount: tpl.files.length,
    })
  }
  return out
}

/** The rows for a listing that has not been downloaded: names only, as its publisher check gave. */
export function addsRows(adds: PublishAdds[] | undefined): PluginItemRow[] {
  const rows: PluginItemRow[] = []
  for (const kind of ITEM_KINDS) {
    for (const group of adds ?? []) {
      if (ADDS_KIND[group.label] !== kind) continue
      for (const name of group.items) {
        rows.push({ kind, title: kind === 'command' ? `/${name}` : name, line: null })
      }
    }
  }
  return rows
}

/** Lets a plugin do whatever the user can, outside the sandbox its script runs in. */
export const RUNS_PROGRAMS = 'process.run'

/** What a script may do, without the program of its own that is told of apart from it. */
export function scriptPermissions(contents: PluginContents): string[] {
  return contents.programs
    ? contents.permissions.filter((permission) => permission !== NATIVE_PERMISSION)
    : contents.permissions
}

/** Whether the plugin's own program stays down until the user starts it. */
export function programDown({ enabled, program }: InstalledKettuPlugin): boolean {
  return enabled && (program?.state === 'down' || program?.state === 'failed')
}

/** Whether a held update brings a program of its own that the user has not agreed to. */
export function holdsProgram({ held, contents }: InstalledKettuPlugin): boolean {
  const declared = held?.declared ?? contents.permissions
  return held?.native === true && declared.includes(NATIVE_PERMISSION)
}

/** Whether that program is all a held update waits for: it asks for nothing more. */
export function holdsProgramOnly(plugin: InstalledKettuPlugin): boolean {
  const { held, contents } = plugin
  return (
    held !== null &&
    holdsProgram(plugin) &&
    held.permissions.length === 0 &&
    !(held.script && contents.script === null) &&
    !held.servers?.length &&
    !held.allows?.length
  )
}

/** What a held update waits for: "1.2.0 asks for more", and the sentence under it. */
export function heldWords(plugin: InstalledKettuPlugin): { title: string; note: string } {
  const version = plugin.held?.version
  if (holdsProgramOnly(plugin)) {
    return {
      title: version
        ? tm('plugin.row.newProgram', { version })
        : tm('plugin.row.newProgramNoVersion'),
      note: tm('plugin.row.newProgramNote'),
    }
  }
  return {
    title: version
      ? tm('plugin.row.asksForMore', { version })
      : tm('plugin.row.asksForMoreNoVersion'),
    note: tm('plugin.row.asksNote'),
  }
}

/** Whether a listing's version brings a program of its own, which it does not need to install. */
export function bringsProgram(adds: PublishAdds[] | undefined): boolean {
  return adds?.some((group) => group.label === 'native' && group.items.length > 0) ?? false
}

/** Whether a listing is a native plugin of Kettu's own, which only the desktop app can run. */
export function needsDesktopApp(item: {
  runtimeTier?: MarketRuntimeTier
  adds?: PublishAdds[]
}): boolean {
  return item.runtimeTier === 3 && !bringsProgram(item.adds)
}

/** The permissions a script declares, the ones that ask for most last. */
const RISK_ORDER: Record<PermissionRisk, number> = { normal: 0, caution: 1, high: 2 }

export interface PermissionRow {
  permission: string
  risk: PermissionRisk
  nameKey: string
  descriptionKey: string
  domain: string | null
}

export function permissionRows(permissions: readonly string[]): PermissionRow[] {
  return permissions
    .flatMap((permission) => {
      const info = describePermission(permission)
      return info
        ? [
            {
              permission,
              risk: info.risk,
              nameKey: info.nameKey,
              descriptionKey: info.descriptionKey,
              domain: info.params.domain ?? null,
            },
          ]
        : []
    })
    .sort(
      (a, b) =>
        // Read first: beside it the others add little.
        Number(b.permission === RUNS_PROGRAMS) - Number(a.permission === RUNS_PROGRAMS) ||
        RISK_ORDER[a.risk] - RISK_ORDER[b.risk],
    )
}

/** The plugin an item of the skills or MCP servers kept came with, by its kept id. */
export function pluginOfItem(
  plugins: readonly InstalledKettuPlugin[] | null,
  id: string,
): InstalledKettuPlugin | null {
  const item = pluginItem(id)
  if (!item) return null
  return plugins?.find((plugin) => plugin.id === item.pluginId) ?? null
}

/** The secrets of its plugin a server names that are not filled in, which it does not run without. */
export function waitingSecrets(
  server: MarketServer,
  plugins: readonly InstalledKettuPlugin[] | null,
): { plugin: InstalledKettuPlugin; settings: PluginSetting[] } | null {
  if (!server.on) return null
  const plugin = pluginOfItem(plugins, server.id)
  if (!plugin?.enabled) return null
  const unset = serverSecretKeys(server).filter((key) => !plugin.secretsSet?.includes(key))
  const settings = plugin.contents.settings.filter((setting) => unset.includes(setting.key))
  return settings.length > 0 ? { plugin, settings } : null
}

/** Whether a kept id is an item a plugin brought, whether or not the plugin is known yet. */
export function isPluginItem(id: string): boolean {
  return pluginItem(id) !== null
}

/** The host name and path of a GitHub address, without the scheme. */
export function githubShort(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/\/$/, '')
}

/** Whether text is a github.com address the host can read a plugin from. */
export function isGithubAddress(text: string): boolean {
  const url = URL.parse(text)
  return url?.protocol === 'https:' && url.hostname === 'github.com' && url.pathname.length > 1
}

/** The row id a search result or an agent's open_settings names a plugin's setting by. */
export function settingRow(key: string): string {
  return `setting-${key}`
}

/** The settings the user filled in: a secret that is set, and what is not as the plugin has it. */
export function filledSettings(plugin: InstalledKettuPlugin): {
  secrets: PluginSetting[]
  others: PluginSetting[]
} {
  const settings = declaredSettings(plugin.contents)
  return {
    secrets: settings.filter((setting) => plugin.secretsSet?.includes(setting.key)),
    others: settings.filter((setting) => {
      const value = plugin.values?.[setting.key]
      return value !== undefined && !sameSettingValue(value, effectiveSetting(setting, undefined))
    }),
  }
}

/** The row of the switch that lets a plugin's rules approve for the user. */
export const APPROVES_ROW = 'control-approves'

type Channel = NonNullable<PluginContents['channels']>[number]

/** A channel's name and the line its plugin gives it, in the language shown. */
export function channelText(channel: Channel): { title: string; description: string | null } {
  const locale = currentLocale()
  return {
    title: languageText(channel.title, locale),
    description: channel.description ? languageText(channel.description, locale) : null,
  }
}

/** A setting's title inside a sentence: lowercased in English, unless it starts with an acronym. */
function inSentence(title: string, locale: string): string {
  if (!locale.startsWith('en')) return title
  const [first = '', second = ''] = title
  return second !== '' && second === second.toLowerCase()
    ? first.toLowerCase() + title.slice(1)
    : title
}

/** The missing settings as a sentence names them, such as "webhook address and keyword". */
export function missingWords(settings: readonly PluginSetting[]): string {
  const locale = currentLocale()
  return new Intl.ListFormat(locale, { type: 'conjunction' }).format(
    settings.map((setting) => inSentence(settingTitle(setting, locale), locale)),
  )
}
