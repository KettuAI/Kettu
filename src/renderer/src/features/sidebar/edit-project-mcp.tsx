import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ArrowUpRight01Icon,
  File01Icon,
  PlugSocketIcon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Project, ProjectDeclaredMcpServer, ProjectMcpOverview } from '@shared/agent-host'
import { specRuns, type MarketServer } from '@shared/marketplace'
import { pluginItem } from '@shared/plugins'
import {
  buildProjectMcpSummary,
  declaredSourceFileLabel,
  toggleServerForProject,
  type ProjectManagedMcpItem,
  type ProjectManagedMcpScope,
} from '@shared/project-mcp-view'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { openFileInDefaultApp } from '@renderer/features/files/operations'
import { changeServer } from '@renderer/features/marketplace/actions'
import { keptItemKey } from '@renderer/features/marketplace/model'
import { openHostSettingsItem } from '@renderer/features/settings/host-sections'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { hostScope, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { subscribeProjectConfigConsentsChanged } from '@renderer/stores/project-config-events'
import { openMarketplace } from '@renderer/stores/view'

const UNKNOWN_METHOD_RE = /unknown method/i
const EMPTY_DECLARED: readonly ProjectDeclaredMcpServer[] = []

interface PinnedGroups {
  order: string[]
  initialActive: Set<string>
}

interface OverviewState {
  requestKey: string
  overview: ProjectMcpOverview | null
  error: string | null
}

function isUnsupportedRpc(error: unknown): boolean {
  return errorCode(error) === 'not_implemented' || UNKNOWN_METHOD_RE.test(errorMessage(error))
}

function managedServerTooltip(server: MarketServer): string {
  const endpoint = specRuns(server.spec)
  const label = server.title || server.name
  return endpoint ? `${label} · ${endpoint}` : label
}

function computePinnedGroups(
  servers: readonly MarketServer[],
  projectPath: string,
  isPluginDisabled: (serverId: string) => boolean,
): PinnedGroups {
  const initial = buildProjectMcpSummary({
    servers,
    projectPath,
    declared: EMPTY_DECLARED,
    isPluginDisabled,
  })
  return {
    order: initial.managed.map((item) => item.server.id),
    initialActive: new Set(
      initial.managed.filter((item) => item.active).map((item) => item.server.id),
    ),
  }
}

/**
 * Compact "MCP for this project" section embedded inside `EditProjectDialog`.
 * Lists Kettu-managed library servers (with live Kettu-blue switches reverse-editing each
 * server's `projects` scope rule) alongside read-only project-declared `.mcp.json` entries
 * coordinated with `#4367` project config authorizations.
 */
export function EditProjectMcpSection({
  project,
  disabled,
  refreshNonce,
  onClose,
}: {
  project: Project
  disabled: boolean
  refreshNonce: number
  onClose: () => void
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const hostId = hostOfPath(project.path)
  const local = hostId === null
  const canOpenLocalFile = local && !isWeb
  const rawProjectPath = hostPath(project.path)
  const scope = hostId === null ? LOCAL_SCOPE : hostScope(hostId)

  const servers = scope.useSettingsStore((s) => s.settings.marketplace.mcp)
  const settingsLoaded = scope.useSettingsStore((s) => s.loaded)
  const plugins = scope.useMarketplaceStore((s) => s.plugins)

  const [retryNonce, setRetryNonce] = useState(0)
  const requestKey = `${hostId ?? 'local'}:${rawProjectPath}:${refreshNonce}:${retryNonce}`
  const [overviewState, setOverviewState] = useState<OverviewState>({
    requestKey: '',
    overview: null,
    error: null,
  })
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set())
  const [allowingConsent, setAllowingConsent] = useState(false)

  const disabledPluginIds = useMemo(() => {
    const ids = new Set<string>()
    for (const plugin of plugins ?? []) {
      if (!plugin.enabled) ids.add(plugin.id)
    }
    return ids
  }, [plugins])

  const isPluginDisabled = useCallback(
    (serverId: string): boolean => {
      const ref = pluginItem(serverId)
      return ref !== null && disabledPluginIds.has(ref.pluginId)
    },
    [disabledPluginIds],
  )

  // Freeze initial managed server order and active/inactive split once settings load so flipping
  // a switch updates its pill and dimming in place without rows jumping under the pointer.
  const [pinnedGroups, setPinnedGroups] = useState<PinnedGroups | null>(() =>
    settingsLoaded && servers.length > 0
      ? computePinnedGroups(servers, rawProjectPath, isPluginDisabled)
      : null,
  )
  if (pinnedGroups === null && settingsLoaded && servers.length > 0) {
    setPinnedGroups(computePinnedGroups(servers, rawProjectPath, isPluginDisabled))
  }

  useEffect(() => {
    let live = true
    let seq = 0
    const load = (): void => {
      const id = ++seq
      scope.request('projects.mcp', { path: rawProjectPath }).then(
        (result) => {
          if (!live || id !== seq) return
          setOverviewState({ requestKey, overview: result, error: null })
        },
        (error: unknown) => {
          if (!live || id !== seq) return
          if (isUnsupportedRpc(error)) {
            setOverviewState({
              requestKey,
              overview: { folder: rawProjectPath, declared: [], consentStatus: null },
              error: null,
            })
          } else {
            setOverviewState((prev) => ({
              requestKey,
              overview: prev.overview,
              error: errorMessage(error),
            }))
          }
        },
      )
    }
    load()
    const off = subscribeProjectConfigConsentsChanged(hostId, load)
    return () => {
      live = false
      off()
    }
  }, [scope, rawProjectPath, hostId, requestKey])

  const overview = overviewState.overview
  const overviewLoading = overviewState.requestKey !== requestKey
  const overviewError = overviewState.requestKey === requestKey ? overviewState.error : null

  const summary = useMemo(
    () =>
      buildProjectMcpSummary({
        servers,
        projectPath: rawProjectPath,
        declared: overview?.declared ?? EMPTY_DECLARED,
        isPluginDisabled,
        pinnedManagedOrder: pinnedGroups?.order,
      }),
    [servers, rawProjectPath, overview, isPluginDisabled, pinnedGroups],
  )

  const toggleManaged = async (server: MarketServer, nextEnabled: boolean): Promise<void> => {
    if (busyIds.has(server.id)) return
    setBusyIds((prev) => new Set(prev).add(server.id))
    try {
      await changeServer(scope, server.id, (current) =>
        toggleServerForProject(current, rawProjectPath, nextEnabled),
      )
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev)
        next.delete(server.id)
        return next
      })
    }
  }

  const allowSkippedConfig = async (): Promise<void> => {
    if (!overview || allowingConsent) return
    setAllowingConsent(true)
    try {
      await scope.request('projectConfig.allow', { folder: overview.folder })
      toast(t('project.edit.mcp.allowedToast'), undefined, { tone: 'success' })
      setRetryNonce((n) => n + 1)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setAllowingConsent(false)
    }
  }

  const openDeclaredFile = (entry: ProjectDeclaredMcpServer): void => {
    if (canOpenLocalFile) {
      openFileInDefaultApp(entry.filePath)
      return
    }
    void scope.api.showItem(entry.filePath).catch((error: unknown) => {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    })
  }

  const openAllMcpSettings = (): void => {
    onClose()
    openMarketplace({ tab: 'installed', subtab: 'mcp', hostId })
  }

  const openServerSettings = (serverId: string): void => {
    onClose()
    openMarketplace({ item: keptItemKey('mcp', serverId), tab: 'installed', hostId })
  }

  const openProjectConfigSettings = (): void => {
    onClose()
    openHostSettingsItem(hostId, 'permissions', 'always-allow-project-config')
  }

  const scopePillLabel = (kind: ProjectManagedMcpScope): string => {
    switch (kind) {
      case 'global':
        return t('project.edit.mcp.scopeGlobal')
      case 'only-this':
        return t('project.edit.mcp.scopeOnlyThis')
      case 'only-selected':
        return t('project.edit.mcp.scopeOnlySelected')
      case 'disabled-project':
        return t('project.edit.mcp.scopeDisabledProject')
      case 'disabled-global':
        return t('project.edit.mcp.scopeDisabledGlobal')
    }
  }

  const totalCount = summary.managed.length + summary.declared.length
  const showSkeleton =
    (!settingsLoaded || (overviewLoading && overview === null)) && totalCount === 0
  const hasSkippedConfig =
    overview !== null &&
    (summary.hasSkippedDeclared ||
      overview.consentStatus === 'skipped' ||
      overview.consentStatus === 'mixed')
  const showConsentSettingsLink = overview?.consentStatus != null || summary.declared.length > 0

  // Keep initial active managed servers above project `.mcp.json` entries and inactive ones below,
  // while keeping toggled rows anchored in place for the lifetime of the open dialog.
  const pinnedSplit = useMemo(() => {
    const activeGroup: ProjectManagedMcpItem[] = []
    const inactiveGroup: ProjectManagedMcpItem[] = []
    const known = pinnedGroups ? new Set(pinnedGroups.order) : null
    for (const item of summary.managed) {
      const inUpper =
        pinnedGroups && known?.has(item.server.id)
          ? pinnedGroups.initialActive.has(item.server.id)
          : item.active
      if (inUpper) activeGroup.push(item)
      else inactiveGroup.push(item)
    }
    return { activeGroup, inactiveGroup }
  }, [summary.managed, pinnedGroups])

  const renderManagedRow = (item: ProjectManagedMcpItem) => {
    const label = item.server.title || item.server.name
    const isBusy = busyIds.has(item.server.id)
    const isScopedAccent = item.scope === 'only-this' || item.scope === 'only-selected'
    const switchEl = (
      <Switch
        size="default"
        checked={item.active}
        disabled={disabled || isBusy || !item.canToggle}
        aria-label={t('project.edit.mcp.toggleAria', { name: label })}
        onCheckedChange={(checked) => void toggleManaged(item.server, checked)}
      />
    )
    return (
      <li
        key={item.server.id}
        className="flex items-center gap-2.5 px-3 py-2"
        data-project-mcp={item.server.id}
        data-project-mcp-scope={item.scope}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={() => openServerSettings(item.server.id)}
            title={managedServerTooltip(item.server)}
            className={cn(
              'min-w-0 truncate text-left text-control transition-colors hover:underline focus-visible:underline focus-visible:outline-none disabled:pointer-events-none',
              item.active ? 'font-medium text-primary' : 'text-tertiary',
            )}
          >
            {label}
          </button>
          <span
            className={cn(
              'shrink-0 rounded-full px-1.5 py-0.5 text-[calc(10.5px*var(--ui-scale))] font-medium',
              isScopedAccent ? 'bg-control-on-tint text-control-on' : 'bg-muted text-tertiary',
            )}
          >
            {scopePillLabel(item.scope)}
          </span>
        </div>
        {item.canToggle ? (
          switchEl
        ) : (
          <Tooltip>
            <TooltipTrigger render={<span className="inline-flex shrink-0">{switchEl}</span>} />
            <TooltipContent>
              {t(
                item.pluginDisabled
                  ? 'project.edit.mcp.disabledPluginHint'
                  : 'project.edit.mcp.disabledGlobalHint',
              )}
            </TooltipContent>
          </Tooltip>
        )}
      </li>
    )
  }

  return (
    <div className="mt-4.5" data-slot="edit-project-mcp">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-control font-medium text-primary">
          {showSkeleton
            ? t('project.edit.mcp.label')
            : t('project.edit.mcp.labelWithCount', { count: summary.activeCount })}
        </span>
      </div>

      <div className="overflow-hidden rounded-[10px] border border-border bg-card">
        {showSkeleton ? (
          <div className="divide-y divide-border/70">
            <div className="flex items-center justify-between gap-2.5 px-3 py-2.5">
              <div className="flex items-center gap-2">
                <Skeleton className="h-3.5 w-24" />
                <Skeleton className="h-4 w-10 rounded-full" />
              </div>
              <Skeleton className="h-5 w-8 rounded-[6px]" />
            </div>
            <div className="flex items-center justify-between gap-2.5 px-3 py-2.5">
              <div className="flex items-center gap-2">
                <Skeleton className="h-3.5 w-32" />
                <Skeleton className="h-4 w-14 rounded-full" />
              </div>
              <Skeleton className="h-5 w-8 rounded-[6px]" />
            </div>
          </div>
        ) : totalCount === 0 ? (
          <p className="px-3 py-3 text-small leading-normal text-tertiary">
            {t('project.edit.mcp.empty')}
          </p>
        ) : (
          <ul className="max-h-52 divide-y divide-border/70 overflow-y-auto">
            {pinnedSplit.activeGroup.map(renderManagedRow)}

            {summary.declared.map((entry) => {
              const fileLabel = declaredSourceFileLabel(entry.files)
              const tooltip = entry.target
                ? `${entry.target} (${entry.files.join(', ')})`
                : entry.files.join(', ')
              return (
                <li
                  key={`declared:${entry.filePath}:${entry.name}`}
                  className="flex items-center gap-2.5 px-3 py-2"
                  data-project-mcp-declared={entry.name}
                  data-project-mcp-consent={entry.consent}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <span
                      title={tooltip}
                      className={cn(
                        'min-w-0 truncate text-control',
                        entry.consent === 'allowed'
                          ? 'font-medium text-primary'
                          : entry.consent === 'pending'
                            ? 'font-medium text-secondary'
                            : 'text-tertiary',
                      )}
                    >
                      {entry.name}
                    </span>
                    <span
                      className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[calc(10.5px*var(--ui-scale))] font-medium text-tertiary"
                      title={entry.filePath}
                    >
                      {t('project.edit.mcp.sourceProjectFile', { file: fileLabel })}
                    </span>
                    {entry.consent === 'skipped' ? (
                      <span className="shrink-0 rounded-full bg-warning-tint px-1.5 py-0.5 text-[calc(10.5px*var(--ui-scale))] font-medium text-warning">
                        {t('project.edit.mcp.consentSkipped')}
                      </span>
                    ) : entry.consent === 'pending' ? (
                      <span className="shrink-0 rounded-full bg-warning-tint px-1.5 py-0.5 text-[calc(10.5px*var(--ui-scale))] font-medium text-warning">
                        {t('project.edit.mcp.consentPending')}
                      </span>
                    ) : (
                      <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[calc(10.5px*var(--ui-scale))] font-medium text-tertiary">
                        {t('project.edit.mcp.readOnly')}
                      </span>
                    )}
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={disabled}
                    aria-label={t(
                      canOpenLocalFile
                        ? 'project.edit.mcp.openFileAria'
                        : 'project.edit.mcp.copyPathAria',
                      { file: fileLabel },
                    )}
                    onClick={() => openDeclaredFile(entry)}
                    className="h-6 shrink-0 gap-1 px-2 text-small text-secondary hover:text-primary"
                  >
                    <Glyph icon={File01Icon} size={12} />
                    {t(
                      canOpenLocalFile ? 'project.edit.mcp.openFile' : 'project.edit.mcp.copyPath',
                    )}
                  </Button>
                </li>
              )
            })}

            {pinnedSplit.inactiveGroup.map(renderManagedRow)}
          </ul>
        )}

        {overviewError && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 border-t border-border/70 bg-danger-tint/70 px-3 py-2"
          >
            <span className="min-w-0 truncate text-small text-danger" title={overviewError}>
              {t('project.edit.mcp.loadError', { error: overviewError })}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={disabled || overviewLoading}
              onClick={() => setRetryNonce((n) => n + 1)}
              className="h-6 shrink-0 gap-1 px-2 text-small text-danger hover:text-danger"
            >
              <Glyph icon={RefreshIcon} size={12} />
              {t('common:actions.retry')}
            </Button>
          </div>
        )}

        {hasSkippedConfig && (
          <div
            data-slot="project-mcp-consent-bar"
            className="flex items-center justify-between gap-2 border-t border-border/70 bg-warning-tint/70 px-3 py-2"
          >
            <span className="min-w-0 text-small leading-snug text-warning">
              {t('project.edit.mcp.skippedNotice')}
            </span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={disabled || allowingConsent}
              onClick={() => void allowSkippedConfig()}
              className="h-6 shrink-0 gap-1 px-2 text-small"
            >
              {allowingConsent && <Spinner className="size-3" />}
              {t('project.edit.mcp.allowSkipped')}
            </Button>
          </div>
        )}

        <div className="flex items-center border-t border-border/70">
          <button
            type="button"
            disabled={disabled}
            onClick={openAllMcpSettings}
            className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left text-small font-medium text-secondary transition-colors hover:bg-muted/60 hover:text-primary disabled:pointer-events-none disabled:opacity-50"
          >
            <Glyph icon={PlugSocketIcon} size={14} className="shrink-0" />
            <span className="truncate">{t('project.edit.mcp.goToSettings')}</span>
            <Glyph icon={ArrowUpRight01Icon} size={12} className="ml-auto shrink-0 text-tertiary" />
          </button>
          {showConsentSettingsLink && (
            <button
              type="button"
              disabled={disabled}
              onClick={openProjectConfigSettings}
              className="shrink-0 border-l border-border/70 px-3 py-2 text-small text-tertiary transition-colors hover:bg-muted/60 hover:text-primary disabled:pointer-events-none disabled:opacity-50"
            >
              {t('project.edit.mcp.manageConsent')}
            </button>
          )}
        </div>
      </div>

      <p className="mt-1.5 text-small leading-normal text-tertiary">{t('project.edit.mcp.hint')}</p>
    </div>
  )
}
