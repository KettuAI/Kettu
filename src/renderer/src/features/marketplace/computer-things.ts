// What every computer has installed, read from each computer's own stores, in the one shape the
// side-by-side Installed table, the item page's list of computers and "Set up like" all share.

import { installedTextOf } from './installed-text'
import { useEffect, useMemo } from 'react'
import { listingIdOf } from '@shared/market-community'
import { type MarketServer, type MarketSkill, type SkillSource } from '@shared/marketplace'
import { formatCatalogPublisher } from '@shared/marketplace-discover'
import {
  thingKey,
  type ComputerFacts,
  type ComputerThing,
  type ThingState,
} from '@shared/marketplace-computers'
import type { MarketplaceTargetHost } from '@shared/marketplace-multi-host'
import {
  communityUpdateVersion,
  mcpSignInAttention,
  settledVersion,
} from '@shared/marketplace-updates'
import { nativePluginLocaleText, type NativePluginId } from '@shared/native-plugins'
import { isActiveRecall } from '@shared/plugin-recalls'
import {
  missingSettings,
  pluginState,
  type InstalledKettuPlugin,
  type PluginSource,
} from '@shared/plugins'
import { LEGACY_OFFICIAL } from '@shared/workflow'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'
import { asksFirst, catalogEntry, itemKey, keptItemKey, oauthFlow } from './model'
import {
  readScope,
  useComputerFacts,
  useMarketplaceScopeInfo,
  useMultiHostSignal,
  type MultiHostChannel,
} from './multi-host'
import { nativePluginItemKey, useNativePlugins } from './native-plugin-hooks'
import { programDown } from './plugin-model'
import { kettuPluginSubject, serverSubject, skillSubject, workflowSubject } from './tile-art'
import type { TileSubject } from './tile-art'
import { listingOrigin, workflowState } from './workflow-model'

const tm = i18n.getFixedT(null, 'marketplace')

/** Where a thing on a computer came from, with what installing it on another computer needs. */
export type ThingSource =
  | { kind: 'mcp'; server: MarketServer }
  | { kind: 'skill'; skill: MarketSkill; source: SkillSource | null }
  | { kind: 'workflow'; listingId: string | null; entryId: string; removable: boolean }
  | { kind: 'plugin'; plugin: InstalledKettuPlugin; source: PluginSource }
  | { kind: 'native'; id: NativePluginId }

/** The page that opens for a thing, from the table or a card: its Marketplace page, or where it is kept. */
export interface ThingPage {
  item: string
  /** The computer whose copy the page is about; absent for a page that lists every computer. */
  hostId?: string | null
}

export interface ThingRead {
  thing: ComputerThing
  tile: TileSubject | { native: NativePluginId }
  source: ThingSource
  page: ThingPage
}

const OFFICIAL_HANDLES = new Set(['kettu', 'kettu-labs'])

/** The publisher an `@handle/slug` origin names, with Kettu's own as "Kettu". */
function handleLabel(origin: string | null | undefined): string | null {
  const handle = /^@([^/]+)/.exec(origin ?? '')?.[1]
  if (!handle) return null
  return OFFICIAL_HANDLES.has(handle) ? 'Kettu' : `@${handle}`
}

function serverMeta(server: MarketServer, publisher: string | null): string {
  if (server.source === 'kettu') {
    return handleLabel(listingIdOf(server.id)) ?? tm('community.source')
  }
  if (publisher) return publisher
  const fromId = formatCatalogPublisher(null, server.id)
  return fromId || tm('computers.thing.addedByYou')
}

function skillMeta(skill: MarketSkill): string {
  if (skill.source === 'kettu') return handleLabel(skill.origin) ?? 'Kettu'
  if (skill.source === 'catalog') {
    const owner = skill.id.split(':')[0]?.split('/')[0] ?? ''
    return formatCatalogPublisher(owner) || owner || tm('kind.skill')
  }
  if (skill.source === 'github') {
    const owner = /github\.com\/([^/]+)/i.exec(skill.origin)?.[1] ?? ''
    return formatCatalogPublisher(owner) || 'GitHub'
  }
  return tm('computers.thing.addedByYou')
}

/** The key a plugin has on every computer that holds it, from where it came. */
export function pluginKeyOf(source: PluginSource): string {
  if (source.kind === 'kettu') return thingKey('plugins', source.id)
  return thingKey(
    'plugins',
    `${source.kind}:${source.kind === 'github' ? source.url : source.path}`,
  )
}

/** The key a Marketplace plugin listing has on every computer that holds it. */
export const pluginListingKey = (listingId: string): string => thingKey('plugins', listingId)

/** The key a workflow listing has on every computer that holds it. */
export const workflowListingKey = (listingId: string): string => thingKey('workflows', listingId)

/** What the Marketplace page of an installed thing is, so a row of the table can open it. */
function pageOfServer(server: MarketServer, hostId: string | null): ThingPage {
  const listingId = server.source === 'kettu' ? listingIdOf(server.id) : null
  if (listingId) return { item: itemKey({ kind: 'community', id: listingId }) }
  if (server.source === 'registry') return { item: itemKey({ kind: 'mcp', id: server.id }) }
  return { item: keptItemKey('mcp', server.id), hostId }
}

function pageOfSkill(skill: MarketSkill, hostId: string | null): ThingPage {
  const listingId = skill.source === 'kettu' ? listingIdOf(skill.id) : null
  if (listingId) return { item: itemKey({ kind: 'community', id: listingId }) }
  if (skill.source === 'catalog') return { item: itemKey({ kind: 'skill', id: skill.id }) }
  return { item: keptItemKey('skill', skill.id), hostId }
}

function readHost(
  computer: ComputerFacts,
  locale: string,
  native: ReturnType<typeof useNativePlugins>['plugins'],
): ThingRead[] {
  const reads: ThingRead[] = []
  const scope = readScope(computer.id)
  if (!scope) return reads
  const settings = scope.useSettingsStore.getState().settings
  const market = scope.useMarketplaceStore.getState()
  const standings = market.communityInstalled?.standings
  const texts = installedTextOf(scope, locale)

  for (const server of settings.marketplace.mcp) {
    // A plugin's servers come and go with the plugin, which is listed as one thing.
    if (server.source === 'plugin') continue
    const check = market.mcpChecks[server.id]
    const connection = market.connections?.[server.id]
    const toolsChanged = Boolean(market.mcpToolChanges?.[server.id])
    const signsIn = Boolean(oauthFlow(server.spec))
    const listingId = server.source === 'kettu' ? listingIdOf(server.id) : null
    const latest = listingId ? communityUpdateVersion(standings?.[listingId], server.version) : null
    let state: ThingState = 'ok'
    if (!server.on) {
      state = 'off'
    } else {
      if (latest) state = 'update'
      if (toolsChanged) state = 'review'
      if (check?.state === 'error') state = 'failed'
      else {
        const signIn = mcpSignInAttention(server, check, connection)
        if (signIn === 'expired' || signIn === 'asks') {
          state = 'sign-in'
        }
      }
    }
    const entry = server.source === 'registry' ? catalogEntry(LOCAL_SCOPE, server.id) : null
    reads.push({
      thing: {
        key: thingKey('mcp', server.id),
        kind: 'mcp',
        name: texts.server(server).name,
        meta: serverMeta(server, entry ? formatCatalogPublisher(entry.publisher, entry.id) : null),
        state,
        version: server.version,
        latest,
        account: connection?.state === 'connected' ? connection.account : null,
        portable: server.source === 'registry' || server.source === 'kettu',
        ...(signsIn
          ? { ask: 'sign-in' as const }
          : asksFirst(server.spec)
            ? { ask: 'key' as const }
            : {}),
      },
      tile: serverSubject({
        id: server.id,
        name: server.name,
        brand: entry?.brand ?? null,
        spec: server.spec,
        official: entry?.official ?? false,
      }),
      source: { kind: 'mcp', server },
      page: pageOfServer(server, computer.id),
    })
  }

  for (const skill of settings.marketplace.skills) {
    if (skill.source === 'plugin') continue
    const info = market.skillUpdates[skill.id]
    const listingId = skill.source === 'kettu' ? listingIdOf(skill.id) : null
    const communityVersion = listingId
      ? communityUpdateVersion(standings?.[listingId], skill.version)
      : null
    const latest = communityVersion ?? (info?.hasUpdate ? (info.latest ?? skill.version) : null)
    const source: SkillSource | null =
      skill.source === 'kettu' && listingId
        ? { kind: 'kettu', id: listingId }
        : skill.source === 'catalog'
          ? { kind: 'catalog', id: skill.id }
          : null
    reads.push({
      thing: {
        key: thingKey('skills', skill.id),
        kind: 'skills',
        name: texts.skill(skill).name,
        meta: skillMeta(skill),
        state: !skill.on ? 'off' : latest ? 'update' : 'ok',
        version: skill.version,
        latest: skill.on ? latest : null,
        portable: source !== null,
      },
      tile: skillSubject(skill.name),
      source: { kind: 'skill', skill, source },
      page: pageOfSkill(skill, computer.id),
    })
  }

  for (const plugin of market.plugins ?? []) {
    const state = pluginState(plugin)
    const latest = plugin.held?.version ?? plugin.availableUpdate?.version ?? null
    const hasUpdate = plugin.held !== null || Boolean(plugin.availableUpdate)
    const title = texts.plugin(plugin).name
    const own = plugin.contents.settings.some(
      (setting) => setting.type === 'secret' && setting.required,
    )
    const publisher =
      plugin.source.kind === 'kettu'
        ? (handleLabel(plugin.origin) ?? 'Kettu')
        : plugin.source.kind === 'github'
          ? (URL.parse(plugin.source.url)?.pathname.split('/')[1] ?? 'GitHub')
          : (plugin.contents.author ?? tm('computers.thing.addedByYou'))
    let shaped: ThingState = plugin.enabled ? 'ok' : 'off'
    if (isActiveRecall(plugin.recall)) {
      shaped = 'recalled'
    } else if (plugin.enabled) {
      if (hasUpdate) shaped = plugin.held ? 'review' : 'update'
      if (state === 'error' || programDown(plugin)) shaped = 'failed'
      else if (missingSettings(plugin).length > 0) shaped = 'setup'
    }
    reads.push({
      thing: {
        key: pluginKeyOf(plugin.source),
        kind: 'plugins',
        name: title,
        meta: own ? tm('computers.thing.ownToken', { publisher }) : publisher,
        state: shaped,
        version: plugin.contents.version ?? plugin.revision,
        latest: plugin.enabled && hasUpdate ? (latest ?? plugin.revision) : null,
        portable: plugin.source.kind !== 'local' && !plugin.development,
        ownToken: own,
        ask: 'consent',
      },
      tile: kettuPluginSubject({ name: plugin.contents.name, icon: plugin.contents.icon }),
      source: { kind: 'plugin', plugin, source: plugin.source },
      page:
        plugin.source.kind === 'kettu'
          ? { item: itemKey({ kind: 'community', id: plugin.source.id }) }
          : { item: itemKey({ kind: 'plugin', id: plugin.id }), hostId: computer.id },
    })
  }

  const wfEntries = useWorkflowsStore.getState().byHost[workflowsKey(computer.id)]?.entries ?? []
  for (const entry of wfEntries) {
    const origin = listingOrigin(entry)
    const wfState = workflowState(entry)
    const latest = origin
      ? communityUpdateVersion(standings?.[origin.listingId], settledVersion(entry))
      : null
    let state: ThingState = entry.enabled === false ? 'off' : 'ok'
    if (entry.enabled !== false) {
      // Every new workflow version waits for the user's approval.
      if (latest || entry.pending) state = 'review'
      if (wfState !== 'ready') state = 'setup'
    }
    reads.push({
      thing: {
        key: origin ? workflowListingKey(origin.listingId) : thingKey('workflows', entry.id),
        kind: 'workflows',
        name: texts.workflow(entry).name,
        meta: origin
          ? (handleLabel(origin.listingId) ?? 'Kettu')
          : tm('computers.thing.addedByYou'),
        state,
        version: origin?.version ?? null,
        latest: entry.enabled === false ? null : latest,
        portable: origin !== null,
      },
      tile: workflowSubject(entry),
      source: {
        kind: 'workflow',
        listingId: origin?.listingId ?? null,
        entryId: entry.id,
        removable: entry.source !== LEGACY_OFFICIAL && entry.origin?.kind !== 'plugin',
      },
      page: origin
        ? { item: itemKey({ kind: 'community', id: origin.listingId }) }
        : { item: itemKey({ kind: 'workflow', id: entry.id }), hostId: computer.id },
    })
  }

  // Kettu's own desktop plugins are only known for this computer: another computer keeps its own.
  if (computer.thisComputer && !isWeb) {
    for (const record of native) {
      if (record.installState === 'not-installed') continue
      const text = nativePluginLocaleText(record.manifest, locale)
      const failed = record.enabled && record.runState.state === 'failed'
      const update =
        record.enabled && record.installState === 'installed' && Boolean(record.updateAvailable)
      reads.push({
        thing: {
          key: thingKey('native', record.id),
          kind: 'plugins',
          name: text.title,
          meta: tm('computers.thing.desktopApp', { system: record.platformLabel }),
          state: isActiveRecall(record.recall)
            ? 'recalled'
            : !record.enabled
              ? 'off'
              : failed
                ? 'failed'
                : update
                  ? 'update'
                  : 'ok',
          version: record.installedVersion ?? record.manifest.version,
          latest: update ? (record.latestVersion ?? null) : null,
          portable: true,
          desktopOnly: true,
          platforms: record.manifest.platforms,
          remoteInstallable: false,
        },
        tile: { native: record.id },
        source: { kind: 'native', id: record.id },
        page: { item: nativePluginItemKey(record.id), hostId: null },
      })
    }
  }
  return reads
}

export interface ComputerThings {
  computers: ComputerFacts[]
  reads: Map<string | null, ThingRead[]>
  /** The things as the pure logic takes them: by computer. */
  things: Map<string | null, ComputerThing[]>
  /** Every thing once, for its tile and the page it opens. */
  refs: Map<string, ThingRead>
}

const THINGS_CHANNELS: readonly MultiHostChannel[] = [
  'settings',
  'marketplace',
  'workflows',
  'info',
]

/**
 * What each computer shown has installed, kept current as any of their stores change. A computer
 * that is away shows what it had when it was last read, and nothing can be done to it.
 */
export function useComputerThings(enabled = true): ComputerThings {
  const { allHosts } = useMarketplaceScopeInfo()
  const computers = useComputerFacts()
  const { plugins: native } = useNativePlugins()
  const locale = currentLocale()

  const readKey = computers.map((computer) => `${computer.id ?? ''}:${computer.online}`).join('|')
  useEffect(() => {
    if (!enabled) return
    // What a computer has installed is read when it is first shown, and again once a minute stale.
    for (const computer of computers) {
      if (!computer.online) continue
      readScope(computer.id)?.useMarketplaceStore.getState().visitAuxiliary({ installed: true })
      const workflows = useWorkflowsStore.getState()
      if (!workflows.byHost[workflowsKey(computer.id)]) void workflows.load(computer.id)
    }
    // Only a computer coming online or being added starts a read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readKey, enabled])

  const readAll = (): Map<string | null, ThingRead[]> => {
    const reads = new Map<string | null, ThingRead[]>()
    if (!enabled) return reads
    for (const computer of computers) reads.set(computer.id, readHost(computer, locale, native))
    return reads
  }
  const signature = (reads: Map<string | null, ThingRead[]>): string =>
    [...reads]
      .map(
        ([id, list]) =>
          `${id ?? ''}[${list
            .map(
              ({ thing }) =>
                `${thing.key}:${thing.name}:${thing.state}:${thing.version ?? ''}:${thing.latest ?? ''}:${thing.account ?? ''}`,
            )
            .join(',')}]`,
      )
      .join('|')

  const signal = useMultiHostSignal(
    allHosts as readonly MarketplaceTargetHost[],
    THINGS_CHANNELS,
    () => signature(readAll()),
    enabled,
  )

  return useMemo(() => {
    const reads = readAll()
    const things = new Map<string | null, ComputerThing[]>()
    const refs = new Map<string, ThingRead>()
    for (const [id, list] of reads) {
      things.set(
        id,
        list.map((read) => read.thing),
      )
      for (const read of list) if (!refs.has(read.thing.key)) refs.set(read.thing.key, read)
    }
    return { computers, reads, things, refs }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signal, computers, native, locale])
}

/** The key an update of this thing goes by in Update all. */
export function updateKeyOf(source: ThingSource): string {
  switch (source.kind) {
    case 'mcp':
      return `mcp:${source.server.id}`
    case 'skill':
      return `skill:${source.skill.id}`
    case 'workflow':
      return `wf:${source.entryId}`
    case 'plugin':
      return `plugin:${source.plugin.id}`
    case 'native':
      return `native:${source.id}`
  }
}

/** The copy of a thing to put on another computer: the first computer online that has it, else any. */
export function sourceRead(
  computers: readonly ComputerFacts[],
  reads: ReadonlyMap<string | null, readonly ThingRead[]>,
  key: string,
): ThingRead | null {
  let fallback: ThingRead | null = null
  for (const computer of computers) {
    const read = reads.get(computer.id)?.find((candidate) => candidate.thing.key === key)
    if (!read) continue
    if (computer.online) return read
    fallback ??= read
  }
  return fallback
}

/** Opens the Marketplace page of a thing: the one for every computer, or the one of its computer. */
export function openThing(read: ThingRead): void {
  const { item, hostId } = read.page
  openMarketplace({ item, tab: 'installed', ...(hostId !== undefined ? { hostId } : {}) })
}
