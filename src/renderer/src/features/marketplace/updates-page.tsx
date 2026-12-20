// Marketplace › Updates: ready routine and review-needed updates across every kind,
// version diffs, Update all, refresh, empty state, and a link to Settings › Updates.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  InformationCircleIcon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { listingIdOf } from '@shared/market-community'
import { displayTitle } from '@shared/marketplace'
import { nativePluginLocaleText } from '@shared/native-plugins'
import { isWithinRecentUpdateWindow } from '@shared/skill-usage'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { ThemePreview } from '@renderer/features/settings/theme-preview'
import { useReason } from '@renderer/features/settings/theme-reason'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorMessage } from '@renderer/lib/host'
import { mediumAgo } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { loadHostThemes, useHostScope } from '@renderer/stores/host-scope'
import { useThemesStore } from '@renderer/stores/themes'
import { openMarketplace, openSettings } from '@renderer/stores/view'
import { rollBackSkill } from './actions'
import { openThing, useComputerThings } from './computer-things'
import { GetPill } from './discover-views'
import { useKeptServers } from './hooks'
import { cardKeyDown } from './installed-common'
import { formatShortCalendarDate } from './installed-skills-model'
import {
  collectUpdateCandidates,
  runUpdates,
  useComputerUpdates,
  type UpdateCandidate,
} from './installed-updates'
import { MarketPageHead } from './market-rail'
import { itemKey, keptItemKey, updateFor } from './model'
import { useMarketplaceScopeInfo, useMultiHostUpdateCheck } from './multi-host'
import { nativePluginItemKey, useNativePlugins, useNativePluginsStore } from './native-plugin-hooks'
import { NativePluginIcon } from './native-plugin-icon'
import { notifyMarketUpdateCheckCompleted } from './needs-inbox-store'
import { MarketAway } from './parts'
import { useInstalledPlugins } from './plugin-hooks'
import { rollBackPlugin } from './plugin-actions'
import { PluginUpdateDialog } from './plugin-install'
import { pluginTitle } from './plugin-model'
import { useInstalledThemesForHost } from './theme-hooks'
import { ThingTile } from './thing-parts'
import { kettuPluginSubject, serverSubject, skillSubject, workflowSubject } from './tile-art'
import { ItemTile } from './tiles'
import { NativePluginSessionGuardDialog, WorkflowUpdateReviewDialog } from './update-dialogs'
import {
  inspectCommunityWorkflowUpdate,
  useWorkflows,
  type InspectedWorkflowUpdate,
} from './workflow-actions'
import { listingOrigin, workflowName, workflowState } from './workflow-model'

interface ReadyUpdateRow {
  key: string
  tile: ReactNode
  name: string
  fromVersion: string | null
  toVersion: string | null
  kindLabel: string
  computer?: { name: string; platform: string } | null
  asksForMore?: boolean
  summary?: string | null
  actionType: 'update' | 'review'
  candidate?: UpdateCandidate
  onReview?: () => void
  onOpen: () => void
}

interface RecentUpdateRow {
  key: string
  tile: ReactNode
  name: string
  fromVersion: string | null
  toVersion: string | null
  kindLabel: string
  updatedAt: number
  automatic?: boolean
  onRollBack: () => Promise<void>
  onOpen: () => void
}

function shortVersion(value: string | null | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^[0-9a-f]{12,}$/i.test(trimmed)) return trimmed.slice(0, 7)
  return trimmed
}

function VersionDiff({ from, to }: { from: string | null; to: string | null }) {
  if (from && to && from !== to) {
    return (
      <span className="mk4-diff">
        <span>{from}</span>
        <span className="mk4-diff__arrow" aria-hidden="true">
          →
        </span>
        <b>{to}</b>
      </span>
    )
  }
  if (to) {
    return (
      <span className="mk4-diff">
        <b>{to}</b>
      </span>
    )
  }
  return null
}

function UpdatesAutoNote() {
  const { t } = useTranslation('marketplace')
  return (
    <p className="mk4-note">
      <Icon icon={InformationCircleIcon} size={14} />
      <span>
        {t('updatesPage.autoUpdateNote')}{' '}
        <button type="button" className="mk4-note__link" onClick={() => openSettings('updates')}>
          {t('updatesPage.settingsUpdatesLink')}
        </button>
        .
      </span>
    </p>
  )
}

export function UpdatesPage() {
  const { isMultiHost } = useMarketplaceScopeInfo()
  return (
    <div className="ui-as-integrations k-mkt mx">
      <MarketAway>{isMultiHost ? <MultiHostUpdatesView /> : <SingleHostUpdatesView />}</MarketAway>
    </div>
  )
}

function SingleHostUpdatesView() {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const { useMcpStore, useMarketplaceStore, useSettingsStore } = scope
  const loadMcp = useMcpStore((s) => s.load)
  const locale = currentLocale()
  const themeReason = useReason()
  const catalogOff = useMarketplaceCatalogOffHere()
  const localDesktop = scope.hostId === null && !isWeb

  useEffect(() => {
    void loadMcp()
  }, [loadMcp])

  useEffect(() => {
    const store = useMarketplaceStore.getState()
    store.visitAuxiliary({ installed: true })
    if (!store.skills && !store.skillsLoading) void store.loadSkills(false, true)
  }, [useMarketplaceStore])

  const allKeptServers = useKeptServers('')
  const keptSkills = useSettingsStore((s) => s.settings.marketplace.skills)
  const skillUpdates = useMarketplaceStore((s) => s.skillUpdates)
  const recentSkillUpdates = useMarketplaceStore((s) => s.recentSkillUpdates)
  const communityInstalled = useMarketplaceStore((s) => s.communityInstalled)
  const workflowUpdateRisks = useMarketplaceStore((s) => s.workflowUpdateRisks)
  const installedPlugins = useInstalledPlugins()
  const nativeAll = useNativePlugins()
  const allNativeInstalled = useMemo(
    () =>
      localDesktop ? nativeAll.plugins.filter((item) => item.installState !== 'not-installed') : [],
    [localDesktop, nativeAll.plugins],
  )
  const { entries: allWorkflows } = useWorkflows()
  const localThemesState = useThemesStore((s) => s.state)
  const hostThemes = useInstalledThemesForHost(scope.hostId)
  const installedThemes = scope.hostId === null ? localThemesState.installed : hostThemes

  const checkingUpdates = useMarketplaceStore((s) => s.checkingUpdates)
  const singleLastCheckedAt = useMarketplaceStore((s) => s.lastCheckedAt)
  const nativePlugins = useNativePluginsStore((s) => s.plugins)
  const latestCheckedAt = useMemo(() => {
    let latest = singleLastCheckedAt ?? 0
    if (localDesktop) {
      for (const np of nativePlugins) {
        if (np.lastCheckedAt && np.lastCheckedAt > latest) latest = np.lastCheckedAt
      }
    }
    return latest > 0 ? latest : null
  }, [singleLastCheckedAt, localDesktop, nativePlugins])

  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set())
  const [rollingBackKeys, setRollingBackKeys] = useState<ReadonlySet<string>>(new Set())
  const [updatingAll, setUpdatingAll] = useState(false)
  const [now] = useState(() => Date.now())
  const [updatePluginId, setUpdatePluginId] = useState<string | null>(null)
  const [guardNativeId, setGuardNativeId] = useState<string | null>(null)
  const [reviewWorkflow, setReviewWorkflow] = useState<InspectedWorkflowUpdate | null>(null)

  const candidates = useMemo(
    () =>
      collectUpdateCandidates({
        scope,
        locale,
        t,
        standings: communityInstalled?.standings,
        nativeInstalled: allNativeInstalled,
        plugins: installedPlugins,
        skills: keptSkills,
        skillUpdates,
        servers: allKeptServers.map((entry) => entry.server),
        workflows: allWorkflows,
        workflowUpdateRisks,
        themes: installedThemes,
        cloudOff: catalogOff,
        themeReason,
      }),
    [
      scope,
      locale,
      t,
      communityInstalled?.standings,
      allNativeInstalled,
      installedPlugins,
      keptSkills,
      skillUpdates,
      allKeptServers,
      allWorkflows,
      workflowUpdateRisks,
      installedThemes,
      catalogOff,
      themeReason,
    ],
  )

  const candidateByKey = useMemo(() => new Map(candidates.map((c) => [c.key, c])), [candidates])
  const standings = communityInstalled?.standings

  const rows = useMemo<ReadyUpdateRow[]>(() => {
    const list: ReadyUpdateRow[] = []

    // Native plugins with routine updates
    for (const native of allNativeInstalled) {
      if (native.installState !== 'installed' || !native.updateAvailable || native.updateDeferred) {
        continue
      }
      const key = `native:${native.id}`
      const candidate = candidateByKey.get(key)
      if (!candidate) continue
      const texts = nativePluginLocaleText(native.manifest, locale)
      const note =
        native.updateNotes?.[locale] ??
        native.updateNotes?.en ??
        Object.values(native.updateNotes ?? {})[0] ??
        null
      list.push({
        key,
        tile: <NativePluginIcon id={native.id} size="row" />,
        name: texts.title,
        fromVersion: native.installedVersion,
        toVersion: native.latestVersion ?? null,
        kindLabel: t('marketplace:kind.plugin'),
        summary: note,
        actionType: 'update',
        candidate:
          (native.activeSessionCount ?? 0) > 0
            ? {
                ...candidate,
                run: async () => {
                  setGuardNativeId(native.id)
                  return 'deferred'
                },
              }
            : candidate,
        onOpen: () =>
          openMarketplace({ item: nativePluginItemKey(native.id), tab: 'updates', hostId: null }),
      })
    }

    // Installed Kettu plugins: routine updates first, then held updates requiring review
    for (const plugin of installedPlugins ?? []) {
      const title = pluginTitle(plugin.contents, locale)
      const tile = (
        <ItemTile
          subject={kettuPluginSubject({
            name: plugin.contents.name,
            icon: plugin.contents.icon,
          })}
        />
      )
      const openPlugin = () =>
        openMarketplace({ item: itemKey({ kind: 'plugin', id: plugin.id }), tab: 'updates' })

      if (plugin.held) {
        list.push({
          key: `plugin-held:${plugin.id}`,
          tile,
          name: title,
          fromVersion: plugin.contents.version ?? plugin.revision,
          toVersion: plugin.held.version ?? plugin.held.revision,
          kindLabel: t('marketplace:kind.plugin'),
          asksForMore: true,
          summary: plugin.held.version
            ? t('marketplace:installedView.pluginAsksNewPermissions', {
                version: plugin.held.version,
              })
            : t('marketplace:plugin.row.asksNote'),
          actionType: 'review',
          onReview: () => setUpdatePluginId(plugin.id),
          onOpen: openPlugin,
        })
      } else if (plugin.availableUpdate) {
        const key = `plugin:${plugin.id}`
        const candidate = candidateByKey.get(key)
        if (!candidate) continue
        list.push({
          key,
          tile,
          name: title,
          fromVersion: plugin.contents.version ?? plugin.revision,
          toVersion: plugin.availableUpdate.version ?? plugin.availableUpdate.revision,
          kindLabel: t('marketplace:kind.plugin'),
          actionType: 'update',
          candidate,
          onOpen: openPlugin,
        })
      }
    }

    // MCP servers with community updates
    for (const { server, listing } of allKeptServers) {
      if (server.source !== 'kettu') continue
      const listingId = listingIdOf(server.id)
      const nextVer = listingId ? updateFor(standings?.[listingId], server.version) : null
      if (!nextVer) continue
      const key = `mcp:${server.id}`
      const candidate = candidateByKey.get(key)
      if (!candidate) continue
      list.push({
        key,
        tile: <ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />,
        name: server.title,
        fromVersion: server.version ?? null,
        toVersion: nextVer,
        kindLabel: t('marketplace:kind.mcp'),
        actionType: 'update',
        candidate,
        onOpen: () => openMarketplace({ item: keptItemKey('mcp', server.id), tab: 'updates' }),
      })
    }

    // Skills with catalog/community/git updates
    for (const skill of keptSkills) {
      const key = `skill:${skill.id}`
      const candidate = candidateByKey.get(key)
      if (!candidate) continue
      const listingId = skill.source === 'kettu' ? listingIdOf(skill.id) : null
      const communityVer = listingId ? updateFor(standings?.[listingId], skill.version) : null
      list.push({
        key,
        tile: <ItemTile subject={skillSubject(skill.name)} />,
        name: displayTitle(skill.name),
        fromVersion: skill.version ?? null,
        toVersion: communityVer ?? null,
        kindLabel: t('marketplace:kind.skill'),
        actionType: 'update',
        candidate,
        onOpen: () => openMarketplace({ item: keptItemKey('skill', skill.id), tab: 'updates' }),
      })
    }

    // Workflows: routine updates + held review updates
    for (const entry of allWorkflows) {
      if (workflowState(entry) !== 'ready') continue
      const origin = listingOrigin(entry)
      if (!origin) continue
      const nextVer = updateFor(standings?.[origin.listingId], origin.version)
      if (!nextVer) continue
      const name = workflowName(entry, locale)
      const tile = <ItemTile subject={workflowSubject(entry)} />
      const openWorkflow = () =>
        openMarketplace({ item: itemKey({ kind: 'workflow', id: entry.id }), tab: 'updates' })

      if (workflowUpdateRisks[entry.id] === 'review') {
        list.push({
          key: `wf-review:${entry.id}`,
          tile,
          name,
          fromVersion: origin.version ?? null,
          toVersion: nextVer,
          kindLabel: t('marketplace:kind.workflow'),
          asksForMore: true,
          summary: t('marketplace:updates.workflowReview.attentionNote', { version: nextVer }),
          actionType: 'review',
          onReview: () => {
            void inspectCommunityWorkflowUpdate(scope, entry).then((inspected) => {
              if ('error' in inspected) {
                toast(
                  t('marketplace:toast.updateFailed', { name, error: inspected.error }),
                  undefined,
                  { tone: 'warning' },
                )
              } else {
                setReviewWorkflow(inspected)
              }
            })
          },
          onOpen: openWorkflow,
        })
      } else {
        const key = `wf:${entry.id}`
        const candidate = candidateByKey.get(key)
        if (!candidate) continue
        list.push({
          key,
          tile,
          name,
          fromVersion: origin.version ?? null,
          toVersion: nextVer,
          kindLabel: t('marketplace:kind.workflow'),
          actionType: 'update',
          candidate,
          onOpen: openWorkflow,
        })
      }
    }

    // Themes with community updates
    if (!catalogOff) {
      for (const theme of installedThemes) {
        const listingId = theme.marketplace?.listingId
        if (!listingId) continue
        const nextVer = updateFor(standings?.[listingId], theme.marketplace?.version ?? null)
        if (!nextVer) continue
        const key = `theme:${theme.id}`
        const candidate = candidateByKey.get(key)
        if (!candidate) continue
        list.push({
          key,
          tile: (
            <ThemePreview
              light={theme.theme.light?.colors}
              dark={theme.theme.dark?.colors}
              compact
              className="size-8 rounded-[9px]"
            />
          ),
          name: theme.theme.name,
          fromVersion: theme.marketplace?.version ?? null,
          toVersion: nextVer,
          kindLabel: t('marketplace:kind.theme'),
          actionType: 'update',
          candidate,
          onOpen: () =>
            openMarketplace({ item: itemKey({ kind: 'theme', id: theme.id }), tab: 'updates' }),
        })
      }
    }

    return list
  }, [
    allNativeInstalled,
    installedPlugins,
    allKeptServers,
    keptSkills,
    allWorkflows,
    installedThemes,
    catalogOff,
    standings,
    workflowUpdateRisks,
    candidateByKey,
    locale,
    scope,
    t,
  ])

  const recentRows = useMemo<RecentUpdateRow[]>(() => {
    const list: RecentUpdateRow[] = []

    // Recently updated Skills with rollback backups on disk
    for (const entry of recentSkillUpdates) {
      if (!isWithinRecentUpdateWindow(entry.updatedAt, now)) continue
      const title = displayTitle(entry.name)
      list.push({
        key: `recent-skill:${entry.id}`,
        tile: <ItemTile subject={skillSubject(entry.name)} />,
        name: title,
        fromVersion: shortVersion(entry.fromVersion),
        toVersion: shortVersion(entry.toVersion),
        kindLabel: t('marketplace:kind.skill'),
        updatedAt: entry.updatedAt,
        automatic: entry.automatic,
        onRollBack: async () => {
          await rollBackSkill(scope, entry.id, title)
        },
        onOpen: () => openMarketplace({ item: keptItemKey('skill', entry.id), tab: 'updates' }),
      })
    }

    // Recently updated Native plugins with retained previousVersion
    for (const native of allNativeInstalled) {
      if (
        native.installState !== 'installed' ||
        !native.previousVersion ||
        native.rolledBack ||
        !isWithinRecentUpdateWindow(native.updatedAt, now)
      ) {
        continue
      }
      const texts = nativePluginLocaleText(native.manifest, locale)
      list.push({
        key: `recent-native:${native.id}`,
        tile: <NativePluginIcon id={native.id} size="row" />,
        name: texts.title,
        fromVersion: shortVersion(native.previousVersion),
        toVersion: shortVersion(native.installedVersion),
        kindLabel: t('marketplace:kind.plugin'),
        updatedAt: native.updatedAt!,
        onRollBack: async () => {
          try {
            const next = await window.kettu.nativePlugins.rollback(native.id)
            toast(
              t('marketplace:nativePlugins.toast.rolledBack', {
                name: texts.title,
                version: next.installedVersion ?? next.manifest.version,
              }),
              undefined,
              { tone: 'success' },
            )
          } catch (err) {
            toast(
              t('marketplace:nativePlugins.toast.failed', { error: errorMessage(err) }),
              undefined,
              { tone: 'warning' },
            )
          }
        },
        onOpen: () =>
          openMarketplace({ item: nativePluginItemKey(native.id), tab: 'updates', hostId: null }),
      })
    }

    // Recently updated Kettu plugins with a retained previous version
    for (const plugin of installedPlugins ?? []) {
      if (!plugin.previous || !isWithinRecentUpdateWindow(plugin.updatedAt, now)) continue
      const title = pluginTitle(plugin.contents, locale)
      list.push({
        key: `recent-plugin:${plugin.id}`,
        tile: (
          <ItemTile
            subject={kettuPluginSubject({
              name: plugin.contents.name,
              icon: plugin.contents.icon,
            })}
          />
        ),
        name: title,
        fromVersion: shortVersion(plugin.previous.version ?? plugin.previous.revision),
        toVersion: shortVersion(plugin.contents.version ?? plugin.revision),
        kindLabel: t('marketplace:kind.plugin'),
        updatedAt: plugin.updatedAt,
        automatic: plugin.previous.automatic,
        onRollBack: async () => {
          await rollBackPlugin(scope, plugin)
        },
        onOpen: () =>
          openMarketplace({ item: itemKey({ kind: 'plugin', id: plugin.id }), tab: 'updates' }),
      })
    }

    return list.sort((a, b) => b.updatedAt - a.updatedAt)
  }, [recentSkillUpdates, allNativeInstalled, installedPlugins, locale, now, scope, t])

  const runRollBack = async (row: RecentUpdateRow) => {
    if (rollingBackKeys.has(row.key)) return
    setRollingBackKeys((prev) => new Set(prev).add(row.key))
    try {
      await row.onRollBack()
    } finally {
      setRollingBackKeys((prev) => {
        const next = new Set(prev)
        next.delete(row.key)
        return next
      })
    }
  }

  const handleCheck = () => {
    notifyMarketUpdateCheckCompleted()
    const hasSkills = scope.useSettingsStore.getState().settings.marketplace.skills.length > 0
    void loadHostThemes(scope.hostId, true)
    void useMarketplaceStore.getState().checkAllUpdates({
      hasSkills,
      checkNative: localDesktop ? () => useNativePluginsStore.getState().checkUpdates() : undefined,
    })
  }

  const runSingle = async (row: ReadyUpdateRow) => {
    if (!row.candidate || updatingAll || busyKeys.has(row.key)) return
    setBusyKeys((prev) => new Set(prev).add(row.key))
    try {
      await runUpdates([row.candidate], t)
    } finally {
      setBusyKeys((prev) => {
        const next = new Set(prev)
        next.delete(row.key)
        return next
      })
    }
  }

  const handleUpdateAll = async () => {
    if (updatingAll || candidates.length === 0) return
    setUpdatingAll(true)
    try {
      await runUpdates(candidates, t)
    } finally {
      setUpdatingAll(false)
    }
  }

  const subtitle = (() => {
    if (rows.length > 0) {
      if (checkingUpdates) {
        return `${t('marketplace:updatesPage.readyCount', { count: rows.length })} · ${t('marketplace:updates.checking')}`
      }
      if (latestCheckedAt) {
        return t('marketplace:updatesPage.readyAndChecked', {
          count: rows.length,
          time: mediumAgo(latestCheckedAt),
        })
      }
      return t('marketplace:updatesPage.readyCount', { count: rows.length })
    }
    if (checkingUpdates) return t('marketplace:updates.checking')
    if (latestCheckedAt) {
      return t('marketplace:updatesPage.upToDateChecked', { time: mediumAgo(latestCheckedAt) })
    }
    return t('marketplace:updatesPage.upToDateSubtitle')
  })()

  const updatePlugin = updatePluginId
    ? ((installedPlugins ?? []).find((plugin) => plugin.id === updatePluginId) ?? null)
    : null
  const guardNativePlugin = guardNativeId
    ? (allNativeInstalled.find((plugin) => plugin.id === guardNativeId) ?? null)
    : null

  return (
    <>
      <MarketPageHead
        title={t('marketplace:rail.updates')}
        subtitle={subtitle}
        showScope
        end={
          <>
            <button
              type="button"
              className="mk4-iconbtn"
              disabled={checkingUpdates}
              title={t('marketplace:installedView.checkNow')}
              aria-label={t('marketplace:installedView.checkNow')}
              onClick={handleCheck}
            >
              <span className={checkingUpdates ? 'mx-spin inline-flex' : 'inline-flex'}>
                <Icon icon={RefreshIcon} size={16} />
              </span>
            </button>
            {candidates.length > 0 && (
              <Button
                size="md"
                variant="primary"
                loading={updatingAll}
                disabled={updatingAll}
                onClick={() => void handleUpdateAll()}
              >
                {t('marketplace:redesign.installed.updateAll')}
              </Button>
            )}
          </>
        }
      />

      {rows.length === 0 ? (
        <section style={{ marginTop: 22 }}>
          <div className="mk4-card">
            <div className="mk4-updates-empty">
              <span className="mk4-updates-empty__ic" aria-hidden="true">
                <Icon icon={Tick02Icon} size={18} />
              </span>
              <b>{t('marketplace:updatesPage.upToDateTitle')}</b>
              <p>{t('marketplace:updatesPage.upToDateSubtitle')}</p>
            </div>
          </div>
        </section>
      ) : (
        <section style={{ marginTop: 22 }}>
          <div className="mk4-gh">
            <h2>{t('marketplace:updatesPage.readyHeading')}</h2>
            <span className="mk4-gh__n">{rows.length}</span>
          </div>
          <div className="mk4-card">
            {rows.map((row) => {
              const busy = updatingAll || busyKeys.has(row.key)
              const hasVersion = Boolean(row.fromVersion || row.toVersion)
              return (
                <div
                  key={row.key}
                  className="mk4-r"
                  role="link"
                  tabIndex={0}
                  onClick={row.onOpen}
                  onKeyDown={cardKeyDown(row.onOpen)}
                >
                  {row.tile}
                  <div className="mk4-r__body">
                    <div className="mk4-r__n">{row.name}</div>
                    <div className="mk4-r__s">
                      <VersionDiff from={row.fromVersion} to={row.toVersion} />
                      <span>{hasVersion ? `· ${row.kindLabel}` : row.kindLabel}</span>
                      {row.asksForMore && (
                        <span className="mk4-r__warn">
                          <Icon icon={Alert02Icon} size={13} />
                          <span>{t('marketplace:updatesPage.asksForMore')}</span>
                        </span>
                      )}
                    </div>
                    {row.summary && <div className="mk4-r__w">{row.summary}</div>}
                  </div>
                  <div
                    className="mk4-r__end"
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => event.stopPropagation()}
                  >
                    {row.actionType === 'review' ? (
                      <Button size="sm" variant="primary" onClick={row.onReview}>
                        {t('marketplace:mcp.review')}
                      </Button>
                    ) : (
                      <GetPill
                        state={busy ? 'busy' : 'update'}
                        label={
                          busy
                            ? t('marketplace:row.updating')
                            : t('marketplace:workflow.update.button')
                        }
                        ariaLabel={t('marketplace:row.action', {
                          action: t('marketplace:workflow.update.button'),
                          name: row.name,
                        })}
                        onClick={() => void runSingle(row)}
                      />
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}

      {recentRows.length > 0 && (
        <section className="mk4-sec">
          <div className="mk4-gh">
            <h2>{t('marketplace:updatesPage.recentHeading')}</h2>
            <span className="mk4-gh__n">{recentRows.length}</span>
          </div>
          <div className="mk4-card">
            {recentRows.map((row) => {
              const busy = rollingBackKeys.has(row.key)
              const hasVersion = Boolean(row.fromVersion || row.toVersion)
              const when = formatShortCalendarDate(
                row.updatedAt,
                now,
                locale,
                t('marketplace:updatesPage.today'),
                t('marketplace:updatesPage.yesterday'),
              )
              const whenLabel = row.automatic
                ? t('marketplace:updatesPage.onItsOwnWhen', { when })
                : when
              return (
                <div
                  key={row.key}
                  className="mk4-r"
                  role="link"
                  tabIndex={0}
                  onClick={row.onOpen}
                  onKeyDown={cardKeyDown(row.onOpen)}
                >
                  {row.tile}
                  <div className="mk4-r__body">
                    <div className="mk4-r__n">{row.name}</div>
                    <div className="mk4-r__s">
                      <VersionDiff from={row.fromVersion} to={row.toVersion} />
                      <span>
                        {hasVersion
                          ? `· ${row.kindLabel} · ${whenLabel}`
                          : `${row.kindLabel} · ${whenLabel}`}
                      </span>
                    </div>
                  </div>
                  <div
                    className="mk4-r__end"
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => event.stopPropagation()}
                  >
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={busy}
                      disabled={busy}
                      onClick={() => void runRollBack(row)}
                    >
                      {t('marketplace:updatesPage.rollBack')}
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}

      <UpdatesAutoNote />

      {updatePlugin && (
        <PluginUpdateDialog
          plugin={updatePlugin}
          open
          onOpenChange={(open) => {
            if (!open) setUpdatePluginId(null)
          }}
        />
      )}
      {guardNativePlugin && (
        <NativePluginSessionGuardDialog
          plugin={guardNativePlugin}
          open
          onOpenChange={(open) => {
            if (!open) setGuardNativeId(null)
          }}
        />
      )}
      {reviewWorkflow && (
        <WorkflowUpdateReviewDialog
          inspected={reviewWorkflow}
          open
          onOpenChange={(open) => {
            if (!open) setReviewWorkflow(null)
          }}
        />
      )}
    </>
  )
}

function MultiHostUpdatesView() {
  const { t } = useTranslation(['marketplace', 'common'])
  const { computers, reads, things } = useComputerThings()
  const { candidates, update } = useComputerUpdates(computers, things)
  const multiCheck = useMultiHostUpdateCheck()
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set())
  const [updatingAll, setUpdatingAll] = useState(false)

  const runnable = useMemo(() => [...candidates.values()].flat(), [candidates])

  const rows = useMemo(() => {
    const list: {
      key: string
      hostId: string | null
      computerName: string
      platform: string
      name: string
      kindLabel: string
      needsReview: boolean
      read: ReturnType<typeof reads.get> extends readonly (infer T)[] | undefined ? T : never
    }[] = []
    for (const computer of computers) {
      if (!computer.online || !computer.owned) continue
      for (const read of reads.get(computer.id) ?? []) {
        if (read.thing.state !== 'update' && read.thing.state !== 'review') continue
        const kindKey =
          read.thing.kind === 'plugins'
            ? 'marketplace:kind.plugin'
            : read.thing.kind === 'skills'
              ? 'marketplace:kind.skill'
              : read.thing.kind === 'mcp'
                ? 'marketplace:kind.mcp'
                : 'marketplace:kind.workflow'
        list.push({
          key: `${computer.id ?? 'local'}|${read.thing.key}`,
          hostId: computer.id,
          computerName: computer.name,
          platform: computer.platform,
          name: read.thing.name,
          kindLabel: t(kindKey),
          needsReview: read.thing.state === 'review',
          read,
        })
      }
    }
    return list
  }, [computers, reads, t])

  const handleUpdateAll = async () => {
    if (updatingAll || runnable.length === 0) return
    setUpdatingAll(true)
    try {
      await runUpdates(runnable, t)
    } finally {
      setUpdatingAll(false)
    }
  }

  const subtitle = (() => {
    if (rows.length > 0) {
      if (multiCheck.checkingUpdates) {
        return `${t('marketplace:updatesPage.readyCount', { count: rows.length })} · ${t('marketplace:updates.checking')}`
      }
      if (multiCheck.latestCheckedAt) {
        return t('marketplace:updatesPage.readyAndChecked', {
          count: rows.length,
          time: mediumAgo(multiCheck.latestCheckedAt),
        })
      }
      return t('marketplace:updatesPage.readyCount', { count: rows.length })
    }
    if (multiCheck.checkingUpdates) return t('marketplace:updates.checking')
    if (multiCheck.latestCheckedAt) {
      return t('marketplace:updatesPage.upToDateChecked', {
        time: mediumAgo(multiCheck.latestCheckedAt),
      })
    }
    return t('marketplace:updatesPage.upToDateSubtitle')
  })()

  return (
    <>
      <MarketPageHead
        title={t('marketplace:rail.updates')}
        subtitle={subtitle}
        showScope
        end={
          <>
            <button
              type="button"
              className="mk4-iconbtn"
              disabled={multiCheck.checkingUpdates}
              title={t('marketplace:installedView.checkNow')}
              aria-label={t('marketplace:installedView.checkNow')}
              onClick={multiCheck.checkAllOnline}
            >
              <span className={multiCheck.checkingUpdates ? 'mx-spin inline-flex' : 'inline-flex'}>
                <Icon icon={RefreshIcon} size={16} />
              </span>
            </button>
            {runnable.length > 0 && (
              <Button
                size="md"
                variant="primary"
                loading={updatingAll}
                disabled={updatingAll}
                onClick={() => void handleUpdateAll()}
              >
                {t('marketplace:redesign.installed.updateAll')}
              </Button>
            )}
          </>
        }
      />

      {rows.length === 0 ? (
        <section style={{ marginTop: 22 }}>
          <div className="mk4-card">
            <div className="mk4-updates-empty">
              <span className="mk4-updates-empty__ic" aria-hidden="true">
                <Icon icon={Tick02Icon} size={18} />
              </span>
              <b>{t('marketplace:updatesPage.upToDateTitle')}</b>
              <p>{t('marketplace:updatesPage.upToDateSubtitle')}</p>
            </div>
          </div>
        </section>
      ) : (
        <section style={{ marginTop: 22 }}>
          <div className="mk4-gh">
            <h2>{t('marketplace:updatesPage.readyHeading')}</h2>
            <span className="mk4-gh__n">{rows.length}</span>
          </div>
          <div className="mk4-card">
            {rows.map((row) => {
              const busy = updatingAll || busyKeys.has(row.key)
              const open = () => openThing(row.read)
              return (
                <div
                  key={row.key}
                  className="mk4-r"
                  role="link"
                  tabIndex={0}
                  onClick={open}
                  onKeyDown={cardKeyDown(open)}
                >
                  <ThingTile read={row.read} />
                  <div className="mk4-r__body">
                    <div className="mk4-r__n">{row.name}</div>
                    <div className="mk4-r__s">
                      <span className="mx-oncomp">
                        <HostIcon platform={row.platform} />
                        {row.computerName}
                      </span>
                      <span>· {row.kindLabel}</span>
                      {row.needsReview && (
                        <span className="mk4-r__warn">
                          <Icon icon={Alert02Icon} size={13} />
                          <span>{t('marketplace:updatesPage.asksForMore')}</span>
                        </span>
                      )}
                    </div>
                  </div>
                  <div
                    className="mk4-r__end"
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => event.stopPropagation()}
                  >
                    {row.needsReview ? (
                      <Button size="sm" variant="primary" onClick={open}>
                        {t('marketplace:mcp.review')}
                      </Button>
                    ) : (
                      <GetPill
                        state={busy ? 'busy' : 'update'}
                        label={
                          busy
                            ? t('marketplace:row.updating')
                            : t('marketplace:workflow.update.button')
                        }
                        ariaLabel={t('marketplace:row.action', {
                          action: t('marketplace:workflow.update.button'),
                          name: row.name,
                        })}
                        onClick={() => {
                          setBusyKeys((prev) => new Set(prev).add(row.key))
                          void update(row.read, row.hostId)
                            .then((ran) => {
                              if (!ran) open()
                            })
                            .finally(() =>
                              setBusyKeys((prev) => {
                                const next = new Set(prev)
                                next.delete(row.key)
                                return next
                              }),
                            )
                        }}
                      />
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}

      <UpdatesAutoNote />
    </>
  )
}
