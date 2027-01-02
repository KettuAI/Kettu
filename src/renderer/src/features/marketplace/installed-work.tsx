// What waits for the user among the things that are here, and what can be updated: read once for
// Installed's rows and its panel, so both say the same and a button in one is busy in the other.

import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { ComputerTerminal01Icon, PaintBoardIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { listingIdOf } from '@shared/market-community'
import type { MarketConnection, MarketServer } from '@shared/marketplace'
import type { SortableMarketCategory } from '@shared/marketplace-discover'
import {
  isSkippedUpdateVersion,
  mcpSignInAttention,
  settledVersion,
} from '@shared/marketplace-updates'
import type { McpCheck } from '@shared/mcp-discovery'
import { changedCount, type McpToolChanges } from '@shared/mcp-insight'
import { MCP_TERMINAL_APPS, terminalApp, type McpTerminalRow } from '@shared/mcp-terminal'
import { isActiveRecall, recallText } from '@shared/plugin-recalls'
import { missingSettings, pluginState, type InstalledKettuPlugin } from '@shared/plugins'
import { collectAllowedThemeIds, readThemeMix } from '@shared/theme-mix'
import type { AgentId } from '@shared/thread'
import { toast } from '@renderer/components/ui/toast'
import { useReason } from '@renderer/features/settings/theme-reason'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope, type HostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThemesStore } from '@renderer/stores/themes'
import { setMarketplaceSubtab, setMarketplaceTab } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { useAgentName } from './hooks'
import type { MarketplaceT } from './installed-common'
import type { HereThing } from './installed-things'
import {
  buildThemeUpdateCandidate,
  collectUpdateCandidates,
  runUpdates,
  type UpdateCandidate,
} from './installed-updates'
import { syncLocalSkills } from './local-skill-sync'
import { LocalSkillSyncDialog } from './local-skill-sync-dialog'
import { GlyphTile } from './market-dialog'
import type { Maker } from './makers'
import { DriftDialog } from './mcp-terminal'
import { McpToolChangesDialog } from './mcp-tool-changes'
import { updateFor } from './model'
import { declineHeldUpdate, reloadPlugin, pluginBusy, startPluginProgram } from './plugin-actions'
import {
  clearMarketplaceUpdateVersion,
  skipMarketplaceUpdateVersion,
  useSkippedUpdates,
} from './skipped-updates-store'
import { openPluginPage, openPluginSetting } from './plugin-landing'
import {
  heldWords,
  holdsProgramOnly,
  missingWords,
  programDown,
  updateVersion,
  waitingSecrets,
} from './plugin-model'
import { PluginUpdateDialog } from './plugin-update'
import { useInstalledText } from './use-item-text'
import { reviewWorkflowVersion } from './workflow-actions'
import { awaitsApproval, listingOrigin, workflowState } from './workflow-model'
import { SignInButton, FixButton, PluginFix } from './installed-work-buttons'

/** One thing that does not work until the user does something about it. */
export interface Waiting {
  key: string
  kind: SortableMarketCategory
  name: string
  tile: ReactNode
  maker: Maker | null
  /** What is wrong, in a few words, and the rest of it for a tooltip. */
  line: string
  note?: string | null
  action: ReactNode
  open: () => void
}

/** A newer version of something that is here. */
export interface HereUpdate {
  key: string
  thing: HereThing
  from: string | null
  to: string | null
  /** A new flow is read and approved first; the files a skill was added from are synced. */
  act: 'update' | 'review' | 'sync'
  run: () => Promise<void>
  /** Skips this exact target version so it no longer lights up badges until a newer version ships. */
  skip?: () => void | Promise<void>
}

export interface InstalledWork {
  waiting: ReadonlyMap<string, Waiting>
  updates: ReadonlyMap<string, HereUpdate>
  /** Every installed theme with a newer version, including inactive themes shown on the Looks view. */
  themeUpdates: ReadonlyMap<string, HereUpdate>
  busy: ReadonlySet<string>
  offline: boolean
  updateAll: () => void
  /** How many of the updates "Update all" applies; the others are looked at one by one. */
  routine: number
  /** The dialogs its buttons open, and whether one of them is open. */
  dialogs: ReactNode
  asking: boolean
}

/** The listing something came from; null for what came from elsewhere. */
export function listingOfThing(thing: HereThing): string | null {
  switch (thing.is) {
    case 'mcp':
      return thing.server.source === 'kettu' ? listingIdOf(thing.server.id) : null
    case 'skill':
      return thing.skill.source === 'kettu' ? listingIdOf(thing.skill.id) : null
    case 'workflow':
      return listingOrigin(thing.entry)?.listingId ?? null
    case 'plugin':
      return thing.plugin.source.kind === 'kettu' ? thing.plugin.source.id : null
    case 'theme':
      return thing.theme?.marketplace?.listingId ?? null
    case 'pack':
      return thing.pack.source.kind === 'marketplace' ? thing.pack.source.listingId : null
    case 'card':
      return thing.card.source.kind === 'marketplace' ? thing.card.source.listingId : null
    case 'botTemplate':
      return thing.template.source.kind === 'marketplace' ? thing.template.source.listingId : null
    case 'role':
      return thing.role.source.kind === 'marketplace' ? thing.role.source.listingId : null
    case 'native':
      return null
  }
}

function storeBusyKey(thing: HereThing): string | null {
  switch (thing.is) {
    case 'skill':
      return busyKey('skill', thing.skill.id)
    case 'plugin':
      return pluginBusy(thing.plugin.id)
    case 'workflow': {
      const origin = listingOrigin(thing.entry)
      return origin ? busyKey('community', origin.listingId) : null
    }
    default:
      return null
  }
}

/** Where a server that signs in stands: `never` was not connected yet, or the user ended it. */
export function signInState(
  server: MarketServer,
  check: McpCheck | undefined,
  connection: MarketConnection | undefined,
): 'fine' | 'never' | 'expired' | 'asks' {
  return mcpSignInAttention({ on: true, spec: server.spec }, check, connection)
}

/** The dialogs something that waits is settled in. */
interface Asks {
  tools: (serverId: string) => void
  plugin: (pluginId: string) => void
  terminal: (row: McpTerminalRow) => void
}

function waitingOf(
  thing: HereThing,
  t: MarketplaceT,
  scope: HostScope,
  read: {
    checks: Record<string, McpCheck>
    connections: Record<string, MarketConnection> | null
    toolChanges: Record<string, McpToolChanges>
    plugins: readonly InstalledKettuPlugin[] | null
  },
  asks: Asks,
): Pick<Waiting, 'line' | 'note' | 'action'> | null {
  const { name, open } = thing
  const view = (run: () => void = open) => (
    <FixButton label={t('marketplace:market.do.view')} name={name} run={run} />
  )
  switch (thing.is) {
    case 'mcp': {
      const { server } = thing
      const secrets = server.on ? waitingSecrets(server, read.plugins) : null
      if (secrets) {
        // A plugin that has to be set up says so itself, with the same way there.
        if (pluginState(secrets.plugin) === 'needsSetup') return null
        return {
          line: t('marketplace:market.is.missing', { what: missingWords(secrets.settings) }),
          action: (
            <FixButton
              label={t('marketplace:market.do.setUp')}
              name={name}
              run={() => openPluginSetting(secrets.plugin.id, secrets.settings[0]!.key)}
            />
          ),
        }
      }
      const check = read.checks[server.id]
      if (server.on && check?.state === 'error') {
        return {
          line: t('marketplace:market.is.cannotConnect'),
          note: t(`marketplace:mcp.fix.${check.reason}`, {
            defaultValue: t('marketplace:redesign.installed.connErrorNote'),
          }),
          action: (
            <FixButton
              label={t('common:actions.retry')}
              name={name}
              run={() =>
                scope
                  .request('market.checkMcp', { serverId: server.id })
                  .catch(() =>
                    toast(t('marketplace:mcp.checkFailed'), undefined, { tone: 'warning' }),
                  )
              }
            />
          ),
        }
      }
      const signIn = server.on ? signInState(server, check, read.connections?.[server.id]) : 'fine'
      if (signIn === 'expired' || signIn === 'asks') {
        return {
          line: t(
            signIn === 'expired'
              ? 'marketplace:market.is.expired'
              : 'marketplace:market.is.asksSignIn',
          ),
          action: <SignInButton server={server} onOpen={open} />,
        }
      }
      const changes = server.on ? read.toolChanges[server.id] : undefined
      if (!changes) return null
      return {
        line: t('marketplace:redesign.installed.toolsChanged', {
          count: Math.max(changedCount(changes), 1),
        }),
        note: t('marketplace:redesign.installed.toolsChangedNote'),
        action: view(() => asks.tools(server.id)),
      }
    }
    case 'plugin': {
      const { plugin } = thing
      if (isActiveRecall(plugin.recall)) {
        return {
          line: t('marketplace:recall.mark'),
          note: recallText(plugin.recall!.reason, currentLocale()),
          action: view(),
        }
      }
      if (!plugin.enabled) return null
      const state = pluginState(plugin)
      if (state === 'needsSetup') {
        return {
          line: t('marketplace:market.is.missing', { what: missingWords(missingSettings(plugin)) }),
          action: (
            <FixButton
              label={t('marketplace:market.do.setUp')}
              name={name}
              run={() => openPluginPage(plugin.id, { setup: true })}
            />
          ),
        }
      }
      if (state === 'error') {
        return {
          line: t('marketplace:market.is.stopped'),
          note: t('marketplace:plugin.page.crashed'),
          action: <PluginFix plugin={plugin} name={name} run={() => reloadPlugin(scope, plugin)} />,
        }
      }
      if (programDown(plugin)) {
        return {
          line: t('marketplace:plugin.state.program'),
          note: plugin.program?.problem,
          action: (
            <PluginFix plugin={plugin} name={name} run={() => startPluginProgram(scope, plugin)} />
          ),
        }
      }
      if (!plugin.held) return null
      const version = updateVersion(plugin, plugin.held)
      const { title, note } = heldWords(plugin)
      return {
        line: holdsProgramOnly(plugin)
          ? title
          : version
            ? t('marketplace:market.is.needsPermission', { version })
            : t('marketplace:market.is.newPermission'),
        note,
        action: (
          <FixButton
            label={t('marketplace:market.do.review')}
            name={name}
            run={() => asks.plugin(plugin.id)}
          />
        ),
      }
    }
    case 'native': {
      const { native } = thing
      if (isActiveRecall(native.recall)) {
        return {
          line: t('marketplace:recall.mark'),
          note: recallText(native.recall!.reason, currentLocale()),
          action: view(),
        }
      }
      if (!native.enabled || native.runState.state !== 'failed') return null
      return {
        line: t('marketplace:market.is.stopped'),
        note: native.runState.detail ?? t('marketplace:redesign.installed.nativeFailedNote'),
        action: (
          <FixButton
            label={t('marketplace:market.do.restart')}
            name={name}
            run={() =>
              window.kettu.nativePlugins
                .restart(native.id)
                .catch((error: unknown) =>
                  toast(
                    t('marketplace:nativePlugins.toast.failed', { error: errorMessage(error) }),
                    undefined,
                    { tone: 'warning' },
                  ),
                )
            }
          />
        ),
      }
    }
    case 'workflow': {
      const { entry } = thing
      const state = workflowState(entry)
      if (entry.enabled === false || state === 'ready') return null
      return {
        line: t(`marketplace:workflow.state.${state}`),
        note: entry.problems[0]?.message,
        action: awaitsApproval(entry) ? (
          <FixButton label={t('marketplace:market.do.approve')} name={name} run={open} />
        ) : (
          view()
        ),
      }
    }
    default:
      return null
  }
}

/** What waits and what can be updated among `things`, with everything its buttons need. */
export function useInstalledWork(things: readonly HereThing[]): InstalledWork {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const { hostId, useMarketplaceStore } = scope
  const offline = useHostAway(hostId) !== null
  const locale = currentLocale()
  const agentName = useAgentName()
  const catalogOff = useMarketplaceCatalogOffHere()
  const themeReason = useReason()
  const texts = useInstalledText()
  const checks = useMarketplaceStore((s) => s.mcpChecks)
  const connections = useMarketplaceStore((s) => s.connections)
  const toolChanges = useMarketplaceStore((s) => s.mcpToolChanges)
  const plugins = useMarketplaceStore((s) => s.plugins)
  const terminal = useMarketplaceStore((s) => s.terminal)
  const skillUpdates = useMarketplaceStore((s) => s.skillUpdates)
  const localSources = useMarketplaceStore((s) => s.localSkillSources)
  const standings = useMarketplaceStore((s) => s.communityInstalled?.standings)
  const storeBusy = useMarketplaceStore((s) => s.busy)
  const themesState = useThemesStore((s) => s.state)
  const appearance = useSettingsStore((s) => s.settings.appearance)
  const skippedUpdates = useSkippedUpdates(hostId)
  const failedTheme = hostId === null ? themesState.failed : null
  const activeThemeIds = useMemo(
    () =>
      hostId === null
        ? collectAllowedThemeIds(
            themesState.chosen,
            readThemeMix(appearance),
            themesState.installed.map((item) => item.id),
            Boolean(themesState.failed),
          )
        : null,
    [hostId, themesState.chosen, themesState.installed, themesState.failed, appearance],
  )

  const [reviewing, setReviewing] = useState<string | null>(null)
  const [updating, setUpdating] = useState<string | null>(null)
  const [drift, setDrift] = useState<McpTerminalRow | null>(null)
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set())

  const waiting = useMemo(() => {
    const asks: Asks = { tools: setReviewing, plugin: setUpdating, terminal: setDrift }
    const found = new Map<string, Waiting>()
    for (const thing of things) {
      const says = waitingOf(thing, t, scope, { checks, connections, toolChanges, plugins }, asks)
      if (!says) continue
      const { key, kind, name, tile, maker, open } = thing
      found.set(key, { key, kind, name, tile, maker, open, ...says })
    }
    for (const row of terminal ?? []) {
      if (!row.on || row.changed <= 0) continue
      const app = terminalApp(row.target)
      const name = app ? MCP_TERMINAL_APPS[app] : agentName(row.target as AgentId)
      const key = `terminal-drift:${row.target}`
      found.set(key, {
        key,
        kind: 'mcp',
        name,
        tile: <GlyphTile icon={ComputerTerminal01Icon} />,
        maker: null,
        line: t('marketplace:mcpTerminal.changed', { count: row.changed }),
        note: t('marketplace:redesign.installed.terminalDriftNote'),
        action: (
          <FixButton
            label={t('marketplace:market.do.view')}
            name={name}
            run={() => asks.terminal(row)}
          />
        ),
        open: () => asks.terminal(row),
      })
    }
    if (failedTheme) {
      const key = `theme:${failedTheme.id}`
      const open = () => {
        setMarketplaceTab('installed')
        setMarketplaceSubtab('themes')
      }
      found.set(key, {
        key,
        kind: 'themes',
        name: failedTheme.id,
        tile: <GlyphTile icon={PaintBoardIcon} />,
        maker: null,
        line: t('marketplace:themes.loadFailedMarker'),
        note: t('marketplace:themes.loadFailedAttentionNote'),
        action: (
          <FixButton label={t('marketplace:market.do.view')} name={failedTheme.id} run={open} />
        ),
        open,
      })
    }
    return found
  }, [
    things,
    checks,
    connections,
    toolChanges,
    plugins,
    terminal,
    failedTheme,
    agentName,
    scope,
    t,
  ])

  const candidates = useMemo<UpdateCandidate[]>(
    () =>
      collectUpdateCandidates({
        scope,
        locale,
        t,
        standings,
        nativeInstalled: things.flatMap((thing) => (thing.is === 'native' ? [thing.native] : [])),
        plugins,
        skills: things.flatMap((thing) => (thing.is === 'skill' ? [thing.skill] : [])),
        skillUpdates,
        servers: things.flatMap((thing) => (thing.is === 'mcp' ? [thing.server] : [])),
        texts,
        cards: things.flatMap((thing) => (thing.is === 'card' ? [thing.card] : [])),
        workflows: [],
        themes: things.flatMap((thing) =>
          thing.is === 'theme' && thing.theme ? [thing.theme] : [],
        ),
        activeThemeIds,
        skippedUpdates,
        cloudOff: catalogOff,
        themeReason,
      }),
    [
      things,
      scope,
      locale,
      t,
      standings,
      plugins,
      skillUpdates,
      texts,
      activeThemeIds,
      skippedUpdates,
      catalogOff,
      themeReason,
    ],
  )

  /** Applies updates one after another, each busy from the start until its own turn is over. */
  const run = useCallback(
    async (items: readonly UpdateCandidate[]) => {
      const mark = (keys: readonly string[], on: boolean) =>
        setRunning((now) => {
          const next = new Set(now)
          for (const key of keys) {
            if (on) next.add(key)
            else next.delete(key)
          }
          return next
        })
      mark(
        items.map((item) => item.key),
        true,
      )
      await runUpdates(
        items.map((item) => ({
          ...item,
          run: () =>
            item
              .run()
              .then((outcome) => {
                if (outcome === 'updated' || outcome === 'deferred') {
                  clearMarketplaceUpdateVersion(hostId, item.key)
                }
                return outcome
              })
              .finally(() => mark([item.key], false)),
        })),
        t,
      )
    },
    [hostId, t],
  )

  const skipVersion = useCallback(
    (key: string, name: string, version: string, displayVersion: string | null) => {
      skipMarketplaceUpdateVersion(hostId, key, version)
      toast(
        t('marketplace:get.update.skippedToast', {
          name,
          version: displayVersion ?? '',
        }).trim(),
        {
          label: t('marketplace:get.update.restore'),
          onClick: () => clearMarketplaceUpdateVersion(hostId, key),
        },
        { tone: 'success' },
      )
    },
    [hostId, t],
  )

  const updates = useMemo(() => {
    const ready = new Map(candidates.map((item) => [item.key, item]))
    const found = new Map<string, HereUpdate>()
    for (const thing of things) {
      const { key } = thing
      const candidate = ready.get(key)
      if (candidate) {
        const skip =
          thing.is === 'plugin'
            ? () => declineHeldUpdate(scope, thing.plugin)
            : candidate.skipVersion
              ? () => skipVersion(key, candidate.name, candidate.skipVersion!, candidate.to ?? null)
              : undefined
        found.set(key, {
          key,
          thing,
          from: candidate.from ?? null,
          to: candidate.to ?? null,
          act: 'update',
          run: () => run([candidate]),
          skip,
        })
      } else if (thing.is === 'plugin' && thing.plugin.source.kind === 'git') {
        const { plugin } = thing
        if (!plugin.enabled || !plugin.availableUpdate) continue
        found.set(key, {
          key,
          thing,
          from: updateVersion(plugin),
          to: updateVersion(plugin, plugin.availableUpdate),
          act: 'review',
          run: async () => openPluginPage(plugin.id, { hostId: scope.hostId }),
          skip: () => declineHeldUpdate(scope, plugin),
        })
      } else if (thing.is === 'workflow') {
        const { entry } = thing
        if (entry.enabled === false) continue
        const origin = listingOrigin(entry)
        if (workflowState(entry) !== 'ready' || !origin) continue
        const from = settledVersion(entry)
        const to = updateFor(standings?.[origin.listingId], from) ?? entry.pending?.version ?? null
        const targetVer = to ?? (entry.pending ? '__update__' : null)
        if (!targetVer || isSkippedUpdateVersion(skippedUpdates, key, targetVer)) continue
        found.set(key, {
          key,
          thing,
          from,
          to,
          act: 'review',
          run: async () => void (await reviewWorkflowVersion(scope, entry, thing.name)),
          skip: () => skipVersion(key, thing.name, targetVer, to),
        })
      } else if (thing.is === 'botTemplate' || thing.is === 'role') {
        const listingId = listingOfThing(thing)
        if (!listingId) continue
        const from = thing.is === 'botTemplate' ? thing.template.version : thing.role.version
        const to = updateFor(standings?.[listingId], from)
        if (!to || isSkippedUpdateVersion(skippedUpdates, key, to)) continue
        found.set(key, {
          key,
          thing,
          from,
          to,
          // Prompt-bearing templates always require diff review before updating.
          act: 'review',
          run: async () => thing.open(),
          skip: () => skipVersion(key, thing.name, to, to),
        })
      } else if (
        thing.is === 'skill' &&
        thing.skill.on &&
        localSources[thing.skill.id]?.state === 'changed'
      ) {
        found.set(key, {
          key,
          thing,
          from: null,
          to: null,
          act: 'sync',
          run: () => syncLocalSkills(scope, [thing.skill]),
        })
      }
    }
    return found
  }, [things, candidates, standings, skippedUpdates, localSources, scope, run, skipVersion])

  const themeUpdates = useMemo(() => {
    const found = new Map<string, HereUpdate>()
    for (const thing of things) {
      if (thing.is !== 'theme' || !thing.theme) continue
      const candidate = buildThemeUpdateCandidate(
        { scope, standings, texts, t, cloudOff: catalogOff, themeReason },
        thing.theme,
      )
      if (!candidate) continue
      found.set(thing.key, {
        key: thing.key,
        thing,
        from: candidate.from ?? null,
        to: candidate.to ?? null,
        act: 'update',
        run: () => run([candidate]),
      })
    }
    return found
  }, [things, scope, standings, texts, t, catalogOff, themeReason, run])

  const busy = useMemo(() => {
    const now = new Set(running)
    for (const thing of things) {
      const kept = storeBusyKey(thing)
      if (kept && storeBusy.includes(kept)) now.add(thing.key)
    }
    return now
  }, [running, things, storeBusy])

  const updateAll = useCallback(() => {
    const synced = things.flatMap((thing) =>
      thing.is === 'skill' && updates.get(thing.key)?.act === 'sync' ? [thing.skill] : [],
    )
    void (async () => {
      if (candidates.length > 0) await run(candidates)
      if (synced.length > 0) await syncLocalSkills(scope, synced)
    })()
  }, [things, updates, candidates, scope, run])

  const reviewed = things.find((thing) => thing.is === 'mcp' && thing.server.id === reviewing)
  const updated = updating ? plugins?.find((plugin) => plugin.id === updating) : undefined
  const routine = [...updates.values()].filter((update) => update.act !== 'review').length

  return {
    waiting,
    updates,
    themeUpdates,
    busy,
    offline,
    updateAll,
    routine,
    asking: reviewed !== undefined || Boolean(updated?.held) || drift !== null,
    dialogs: (
      <>
        {reviewed?.is === 'mcp' && (
          <McpToolChangesDialog
            server={reviewed.server}
            changes={toolChanges[reviewed.server.id] ?? null}
            open
            onOpenChange={(open) => {
              if (!open) setReviewing(null)
            }}
          />
        )}
        {updated && (
          <PluginUpdateDialog
            plugin={updated}
            open
            onOpenChange={(open) => {
              if (!open) setUpdating(null)
            }}
          />
        )}
        {drift && <DriftDialog row={drift} close={() => setDrift(null)} />}
        <LocalSkillSyncDialog />
      </>
    ),
  }
}
