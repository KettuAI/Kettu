import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { useMemo, useState } from 'react'
import { Combobox as ComboboxPrimitive } from '@base-ui/react/combobox'
import { ComputerIcon, FolderOpenIcon, Search01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import type { BotView } from '@shared/bots'
import { addProjectFromDialog } from '@renderer/app/actions'
import { Button } from '@renderer/components/ui/button'
import {
  Combobox,
  ComboboxCollection,
  ComboboxContent,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxSeparator,
  ComboboxTrigger,
  useComboboxFilter,
} from '@renderer/components/ui/combobox'
import { InputGroupAddon } from '@renderer/components/ui/input-group'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { useFilteredBotEntries } from '@renderer/features/bots/use-paused-bot-filter'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { cn } from '@renderer/lib/utils'
import { Glyph } from '@renderer/features/shell/glyph'
import { NO_PROJECT_ICON } from '@renderer/features/shell/no-project-icon'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { useBotsStore } from '@renderer/stores/bots'
import { useConfigSyncStore } from '@renderer/stores/config-sync'
import { isAway, useLocalHostLabel, useOtherHost, useOtherHosts } from '@renderer/stores/hosts'
import { isProjectRepository } from '@renderer/stores/project-repos'
import {
  activeProjects,
  noProjectKey,
  pinnedProjectOrder,
  projectFolders,
  useProjectsStore,
} from '@renderer/stores/projects'
import { chooseNewSessionProject } from '@renderer/stores/view'
import { useActiveHostWorkspace, useWindowHosts } from '@renderer/stores/window-host'
import { projectNameHints } from '../project-names'
import {
  BOT_COLLAPSED_LIMIT,
  BOT_ITEM,
  botItemValue,
  collectNewSessionBotTargets,
  matchesProjectMenuItem,
  MORE_BOTS,
  NO_PROJECT,
  OPEN_ON,
  OPEN_PROJECT,
  parseBotItemValue,
  projectGroups,
  type NewSessionBotTarget,
  type ProjectGroup,
} from './project-menu-model'

const HostFolderDialog = lazySoon(() =>
  import('./host-folder-dialog').then((module) => ({ default: module.HostFolderDialog })),
)

const EMPTY_BOTS: Readonly<Record<string, BotView>> = {}
const EMPTY_HOMES: Readonly<Record<string, string | null>> = {}

/**
 * The route line's target: No project, then pinned projects (in sidebar pinned order) and recent
 * projects (most recently opened first; or per host with pinned projects first across multiple
 * hosts), then an optional Bot group when `onChooseBot` is passed (for New session), with a search
 * field over them and Open project… last. A failure to add a project shows in the error line the
 * screen passes in. `onChoose` takes the choice instead of New session, for a routine's own
 * project row.
 */
export function ProjectMenu({
  project,
  noProject,
  botId = null,
  onError,
  onChoose,
  onChooseBot,
  chip = false,
  host,
  disabled = false,
}: {
  project: Project | null
  noProject: boolean
  /** Selected Bot ID when New session targets a Bot chat directly. */
  botId?: string | null
  onError: (message: string | null) => void
  onChoose?: (projectPath: string | null, hostId?: string | null) => void
  /** Enables the Bot target group (after projects, before Open project…) and handles Bot picks. */
  onChooseBot?: (botId: string) => void
  /** As New session's composer shows it: a link on its tray, beside the host's and the agent's. */
  chip?: boolean
  /** Lists only this host's projects, null being this computer, as the chosen host's. */
  host?: string | null
  disabled?: boolean
}) {
  const { t } = useTranslation('session')
  const choose = onChoose ?? chooseNewSessionProject
  const showBots = Boolean(onChooseBot)
  const allProjects = useProjectsStore((s) => s.projects)
  const pinnedOrder = useProjectsStore((s) => pinnedProjectOrder(s.noProjects))
  const projects = useMemo(() => activeProjects(allProjects), [allProjects])
  const hosts = useOtherHosts()
  const activeWorkspace = useActiveHostWorkspace()
  const windowHostIds = useWindowHosts()
  const botsById = useBotsStore((s) => (showBots ? s.byId : EMPTY_BOTS))
  const botHomes = useBotsStore((s) => (showBots ? s.homes : EMPTY_HOMES))
  const remoteBotBackups = useConfigSyncStore((s) =>
    showBots ? s.state?.remoteBotBackups : undefined,
  )
  const botTargets = useMemo<NewSessionBotTarget[]>(() => {
    if (!showBots) return []
    const targets = collectNewSessionBotTargets({
      byId: botsById,
      homes: botHomes,
      hosts,
      remoteBotBackups,
    })
    return activeWorkspace
      ? targets.filter((entry) => windowHostIds.includes(entry.homeHostId))
      : targets
  }, [showBots, botsById, botHomes, hosts, remoteBotBackups, activeWorkspace, windowHostIds])
  const botTargetById = useMemo(
    () => new Map(botTargets.map((entry) => [entry.bot.id, entry])),
    [botTargets],
  )
  const botViewById = useMemo(
    () => new Map(botTargets.map((entry) => [entry.bot.id, entry.bot])),
    [botTargets],
  )
  const selectedBotTarget = botId ? (botTargetById.get(botId) ?? null) : null
  const selectedBot = selectedBotTarget?.bot ?? (botId ? (botsById[botId] ?? null) : null)
  const selectedBotAway = selectedBotTarget?.away ?? false
  const selectedBotHome = selectedBotTarget?.homeHostId ?? null
  const { contains } = useComboboxFilter()
  const byPath = useMemo(() => new Map(projects.map((p) => [p.path, p])), [projects])
  const hints = useMemo(() => projectNameHints(projects), [projects])
  const [open, setOpen] = useState(false)
  if (disabled && open) setOpen(false)
  const [query, setQuery] = useState('')
  const [botsExpanded, setBotsExpanded] = useState(false)
  const searching = query.trim().length > 0
  // Follow the sidebar's "Hide paused Bots" choice while browsing; search always finds paused Bots.
  const listedBotTargets = useFilteredBotEntries(botTargets, {
    enabled: showBots && !searching,
  }).visible
  const groups = useMemo(
    () =>
      projectGroups(projects, hosts, host, {
        pinnedOrder,
        ...(showBots && listedBotTargets.length > 0
          ? {
              bots: listedBotTargets.map((entry) => entry.bot),
              botsExpanded: botsExpanded || searching,
            }
          : {}),
      }),
    [projects, hosts, host, pinnedOrder, showBots, listedBotTargets, botsExpanded, searching],
  )
  const listed = useMemo(
    () => (host === undefined ? projects : projects.filter((p) => hostOfPath(p.path) === host)),
    [projects, host],
  )
  const scopeAway =
    host !== undefined && isAway(hosts.find((h) => h.id === host)?.connection ?? null)
  // A host not connected yet, with no project of its own to list, leaves the menu nothing to show.
  const waiting =
    !!host &&
    listed.length === 0 &&
    !hosts.some((h) => h.id === host && h.connection.state === 'online')
  const Trigger = chip ? ComboboxPrimitive.Trigger : ComboboxTrigger
  const [browsing, setBrowsing] = useState<{ hostId: string; open: boolean } | null>(null)
  if (disabled && browsing?.open) setBrowsing((b) => (b ? { ...b, open: false } : b))
  const selfName = useLocalHostLabel(t('newSession.thisComputer'))
  const hostName = (hostId: string | null) =>
    hostId === null ? selfName : (hosts.find((h) => h.id === hostId)?.name ?? hostId)
  const projectHost = project ? hostOfPath(project.path) : null
  const openProjectShortcut = useFormattedShortcut('openProject')
  const label = (value: string) => {
    if (value === NO_PROJECT) return t('newSession.noProject')
    if (value === MORE_BOTS) return t('newSession.moreBots')
    if (value === OPEN_PROJECT) {
      return t(
        hosts.length > 0 && host === undefined
          ? 'newSession.openProjectHere'
          : 'newSession.openProject',
      )
    }
    if (value.startsWith(OPEN_ON)) {
      return host === undefined
        ? t('newSession.openProjectOn', { host: hostName(value.slice(OPEN_ON.length)) })
        : t('newSession.openProject')
    }
    const parsedBotId = parseBotItemValue(value)
    if (parsedBotId !== null) return botTargetById.get(parsedBotId)?.bot.name ?? parsedBotId
    return byPath.get(value)?.name ?? value
  }
  const add = async () => {
    if (disabled) return
    onError(null)
    try {
      const path = await addProjectFromDialog()
      if (path) choose(path)
    } catch (e) {
      onError(errorMessage(e))
    }
  }

  const syncRemoteNoProject = (targetHost: string | null) => {
    if (!targetHost) return
    const store = useProjectsStore.getState()
    if (store.noProjects[noProjectKey(targetHost)] !== undefined) return
    void hostAt(targetHost, 'projects.noProject', undefined)
      .then((noProjectState) =>
        useProjectsStore.getState().setNoProject(targetHost, noProjectState),
      )
      .catch(() => {})
  }
  const selectNoProject = (targetHost: string | null) => {
    syncRemoteNoProject(targetHost)
    if (onChoose) onChoose(null, targetHost)
    else chooseNewSessionProject(null, targetHost)
  }

  const triggerAriaLabel = selectedBot
    ? selectedBotHome
      ? t('newSession.botOnHost', { name: selectedBot.name, host: hostName(selectedBotHome) })
      : t('newSession.botTarget', { name: selectedBot.name })
    : !noProject && project && projectHost
      ? t('newSession.projectOnHost', {
          name: project.name,
          host: hostName(projectHost),
        })
      : t('newSession.project')

  const triggerTitle = selectedBot
    ? `${selectedBot.name} (@${selectedBot.handle})`
    : noProject || !project
      ? undefined
      : hostPath(project.path)

  return (
    <Combobox
      disabled={disabled}
      open={!disabled && open}
      onOpenChange={(next) => {
        const nextOpen = !disabled && next
        setOpen(nextOpen)
        if (!nextOpen) {
          setQuery('')
          setBotsExpanded(false)
        } else if (showBots && botId) {
          const selectedIndex = listedBotTargets.findIndex((entry) => entry.bot.id === botId)
          setBotsExpanded(selectedIndex >= BOT_COLLAPSED_LIMIT)
        }
      }}
      inputValue={query}
      onInputValueChange={(next, details) => {
        if (details.reason !== 'item-press') setQuery(next)
      }}
      items={groups}
      value={
        selectedBot
          ? botItemValue(selectedBot.id)
          : noProject
            ? NO_PROJECT
            : (project?.path ?? null)
      }
      onValueChange={(value: string | null, details) => {
        if (disabled) return
        if (value === MORE_BOTS) {
          // Expands the Bot group in place without closing the target picker.
          details.cancel()
          setBotsExpanded(true)
          return
        }
        if (value === OPEN_PROJECT) void add()
        else if (value?.startsWith(OPEN_ON)) {
          onError(null)
          setBrowsing({ hostId: value.slice(OPEN_ON.length), open: true })
        } else if (value === NO_PROJECT) selectNoProject(host ?? null)
        else if (value && value.startsWith(BOT_ITEM)) {
          const pickedBotId = parseBotItemValue(value)
          if (!pickedBotId || !onChooseBot) return
          if (botTargetById.get(pickedBotId)?.away) return
          onChooseBot(pickedBotId)
        } else if (value) choose(value)
      }}
      itemToStringLabel={label}
      filter={(value: string, filterQuery: string) =>
        matchesProjectMenuItem({
          value,
          query: filterQuery,
          contains,
          botById: botViewById,
          botHostName:
            hosts.length > 0
              ? (id) => hostName(botTargetById.get(id)?.homeHostId ?? null)
              : undefined,
          projectSearchText: (itemValue) => {
            const item = byPath.get(itemValue)
            const paths = item ? projectFolders(item).map(hostPath).join(' ') : ''
            return `${label(itemValue)} ${hints.get(itemValue) ?? ''} ${paths} ${hosts.length > 0 ? hostName(hostOfPath(itemValue)) : ''}`
          },
        })
      }
    >
      {/* The tray's link names the target alone, without the select's chevron. */}
      <Trigger
        render={
          chip ? (
            <button
              type="button"
              aria-label={triggerAriaLabel}
              title={triggerTitle}
              className="ui-as-tray-link kettu-tray-link--project"
            />
          ) : (
            <Button
              variant="quiet"
              size="sm"
              aria-label={triggerAriaLabel}
              title={triggerTitle}
              className="min-w-13 shrink-10 gap-1 px-2.25 text-control font-normal has-data-[icon=inline-end]:pr-2.25"
            />
          )
        }
      >
        {selectedBot ? (
          <>
            <BotAvatar
              avatar={selectedBot.avatar}
              name={selectedBot.name}
              botId={selectedBot.id}
              size={chip ? 16 : 18}
              status={selectedBot.status}
              surface="sidebar"
              className={cn(selectedBotAway && !selectedBot.paused && 'kettu-bot-row__avatar--dim')}
            />
            <span className={chip ? 'kettu-tray-link__text' : 'truncate text-foreground'}>
              {selectedBot.name}
            </span>
          </>
        ) : (
          <>
            {noProject ? (
              <Glyph icon={NO_PROJECT_ICON} size={chip ? 14 : 16} />
            ) : (
              <ProjectMark
                icon={project?.icon}
                open={chip}
                repo={isProjectRepository(project)}
                folderSize={17}
                fallback={chip ? 'folder-mark' : 'folder-glyph'}
              />
            )}
            <span className={chip ? 'kettu-tray-link__text' : 'truncate text-foreground'}>
              {noProject
                ? t('newSession.noProject')
                : (project?.name ?? t('newSession.chooseProjectShort'))}
            </span>
            {!chip && !noProject && projectHost && (
              <span className="min-w-0 shrink-5 truncate text-muted-foreground">
                {hostName(projectHost)}
              </span>
            )}
            {project?.missing && !noProject && (
              <span className="shrink-0 text-danger">{t('newSession.missing')}</span>
            )}
          </>
        )}
      </Trigger>
      <ComboboxContent sideOffset={8} className="kettu-project-menu flex w-70 max-w-80 flex-col">
        <ComboboxInput
          className="shrink-0"
          showTrigger={false}
          placeholder={t(
            showBots ? 'newSession.searchProjectsOrBots' : 'newSession.searchProjects',
          )}
          aria-label={t(
            showBots ? 'newSession.searchProjectsOrBotsLabel' : 'newSession.searchProjectsLabel',
          )}
          spellCheck={false}
        >
          <InputGroupAddon>
            <Glyph icon={Search01Icon} size={14} />
          </InputGroupAddon>
        </ComboboxInput>
        {waiting && (
          <p className="px-3.5 py-3 text-ui text-muted-foreground">
            {t('newSession.hostNotConnected', { host: hostName(host) })}
          </p>
        )}
        {/* A column that shrinks to the popup's height: the project and Bot lists take what is left. */}
        <ComboboxList className="flex min-h-0 max-h-none flex-col overflow-y-visible">
          {(group: ProjectGroup, index: number) =>
            group.value === 'none' ? (
              <ComboboxGroup key={group.value} items={group.items}>
                <ComboboxCollection>
                  {(value: string) => (
                    <ComboboxItem key={value} value={value} disabled={scopeAway}>
                      <Glyph icon={NO_PROJECT_ICON} className="kettu-menu-mark" />
                      {t('newSession.noProject')}
                    </ComboboxItem>
                  )}
                </ComboboxCollection>
              </ComboboxGroup>
            ) : group.value.startsWith('host:') ? (
              <HostProjects
                key={group.value}
                group={group}
                byPath={byPath}
                hints={hints}
                showSeparator={index > 0}
              />
            ) : group.value === 'pinned' || group.value === 'recent' ? (
              <ComboboxGroup
                key={group.value}
                items={group.items}
                className={cn(
                  'flex flex-col',
                  // Under a heading of its own, a group keeps at least one whole row.
                  index > 0 ? 'min-h-17' : 'min-h-0',
                  // Recent gives way first, so Pinned shows its rows up to 40% of the menu.
                  group.value === 'pinned'
                    ? 'max-h-[calc(var(--available-height)*0.4)]'
                    : 'shrink-999',
                )}
              >
                {index > 0 && <ComboboxSeparator className="shrink-0" />}
                <ComboboxLabel className="shrink-0">
                  {t(group.value === 'pinned' ? 'newSession.pinned' : 'newSession.recent')}
                </ComboboxLabel>
                {/* Only the projects scroll, leaving room for the search field and Open project… */}
                <div className="relative -mx-1.5 flex min-h-0 flex-col scroll-fade-y-overlay [--scroll-fade-bg:var(--popover)]">
                  <div
                    className={cn(
                      'relative overflow-y-auto overscroll-contain px-1.5 [scroll-timeline:--scroll-fade-y_y]',
                      group.value === 'pinned' ? 'max-h-56' : 'max-h-72',
                    )}
                  >
                    <ComboboxCollection>
                      {(path: string) => {
                        const p = byPath.get(path)
                        return (
                          p && (
                            <ComboboxItem
                              key={path}
                              value={path}
                              disabled={p.missing || scopeAway}
                              title={hostPath(path)}
                            >
                              <span className="kettu-menu-mark">
                                <ProjectMark
                                  icon={p.icon}
                                  repo={isProjectRepository(p)}
                                  folderSize={17}
                                />
                              </span>
                              <ProjectName name={p.name} hint={hints.get(path)} />
                              {p.missing && (
                                <span className="ml-auto text-xs text-muted-foreground">
                                  {t('newSession.missing')}
                                </span>
                              )}
                            </ComboboxItem>
                          )
                        )
                      }}
                    </ComboboxCollection>
                  </div>
                </div>
              </ComboboxGroup>
            ) : group.value === 'bots' ? (
              <ComboboxGroup
                key={group.value}
                items={group.items}
                className="flex min-h-0 flex-col"
              >
                {index > 0 && <ComboboxSeparator className="shrink-0" />}
                <ComboboxLabel className="shrink-0">{t('newSession.botsGroup')}</ComboboxLabel>
                <div className="relative -mx-1.5 flex min-h-0 flex-col scroll-fade-y-overlay [--scroll-fade-bg:var(--popover)]">
                  <div className="relative max-h-56 overflow-y-auto overscroll-contain px-1.5 [scroll-timeline:--scroll-fade-y_y]">
                    <ComboboxCollection>
                      {(value: string) => {
                        if (value === MORE_BOTS) {
                          return (
                            <ComboboxItem
                              key={value}
                              value={value}
                              data-more-row=""
                              className="text-secondary"
                            >
                              {t('newSession.moreBots')}
                            </ComboboxItem>
                          )
                        }
                        const id = parseBotItemValue(value)
                        const entry = id ? botTargetById.get(id) : undefined
                        if (!entry) return null
                        const { bot, homeHostId, away } = entry
                        const title =
                          hosts.length > 0 && homeHostId !== null
                            ? `${bot.name} (@${bot.handle}) · ${hostName(homeHostId)}`
                            : `${bot.name} (@${bot.handle})`
                        return (
                          <ComboboxItem
                            key={value}
                            value={value}
                            disabled={away}
                            data-away={away || undefined}
                            title={title}
                          >
                            <span className="kettu-menu-mark">
                              <BotAvatar
                                avatar={bot.avatar}
                                name={bot.name}
                                botId={bot.id}
                                size={18}
                                status={bot.status}
                                surface="sidebar"
                                className={cn(away && !bot.paused && 'kettu-bot-row__avatar--dim')}
                              />
                            </span>
                            <BotRowName name={bot.name} handle={bot.handle} />
                            {away && (
                              <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                                {t('newSession.hostOffline')}
                              </span>
                            )}
                          </ComboboxItem>
                        )
                      }}
                    </ComboboxCollection>
                  </div>
                </div>
              </ComboboxGroup>
            ) : (
              <ComboboxGroup key={group.value} items={group.items}>
                {index > 0 ? (
                  <ComboboxSeparator />
                ) : (
                  (listed.length > 0 || (showBots && botTargets.length > 0)) && (
                    <div className="flex min-h-row items-center px-2 text-ui text-muted-foreground">
                      {t(
                        showBots && botTargets.length > 0
                          ? 'newSession.noMatchingTargets'
                          : 'newSession.noMatchingProjects',
                      )}
                    </div>
                  )
                )}
                <ComboboxCollection>
                  {(value: string) => (
                    <ComboboxItem key={value} value={value} className="pr-2">
                      <Glyph icon={FolderOpenIcon} className="kettu-menu-mark" />
                      {label(value)}
                      {value === OPEN_PROJECT && (
                        <span className="ml-auto pl-4 text-xs text-muted-foreground tabular">
                          {openProjectShortcut}
                        </span>
                      )}
                    </ComboboxItem>
                  )}
                </ComboboxCollection>
              </ComboboxGroup>
            )
          }
        </ComboboxList>
        {/* Sized by every project and Bot, so the menu keeps its width while the list filters. */}
        <div aria-hidden className="invisible h-0 overflow-hidden px-1.5">
          {listed.map((p) => (
            <div key={p.path} className="flex gap-2 pr-8 pl-2 text-ui whitespace-nowrap">
              <ProjectName name={p.name} hint={hints.get(p.path)} />
            </div>
          ))}
          {botTargets.map(({ bot }) => (
            <div key={bot.id} className="flex gap-2 pr-8 pl-2 text-ui whitespace-nowrap">
              <BotRowName name={bot.name} handle={bot.handle} />
            </div>
          ))}
        </div>
      </ComboboxContent>
      <PartBoundary>
        <HostFolderDialog
          hostId={browsing?.hostId ?? null}
          open={!disabled && (browsing?.open ?? false)}
          onOpenChange={(nextOpen) =>
            setBrowsing((b) => (b ? { ...b, open: !disabled && nextOpen } : b))
          }
          onOpened={(path) => {
            setBrowsing((b) => (b ? { ...b, open: false } : b))
            if (!disabled) choose(path)
          }}
          onNoProject={
            !onChoose || host !== undefined
              ? () => {
                  const targetHost = browsing?.hostId ?? host ?? null
                  setBrowsing((b) => (b ? { ...b, open: false } : b))
                  if (!disabled) selectNoProject(targetHost)
                }
              : undefined
          }
        />
      </PartBoundary>
    </Combobox>
  )
}

/** One host's projects under its name; an offline host's are listed but cannot be chosen. */
function HostProjects({
  group,
  byPath,
  hints,
  showSeparator,
}: {
  group: ProjectGroup
  byPath: Map<string, Project>
  hints: Map<string, string>
  showSeparator: boolean
}) {
  const { t } = useTranslation('session')
  const host = useOtherHost(group.hostId ?? null)
  const selfName = useLocalHostLabel(t('newSession.thisComputer'))
  const away = isAway(host?.connection ?? null)
  const name = group.hostId === null ? selfName : (host?.name ?? '')
  return (
    <ComboboxGroup items={group.items} className="flex min-h-0 flex-col">
      {showSeparator && <ComboboxSeparator className="shrink-0" />}
      <ComboboxLabel className="flex shrink-0 items-center gap-1.5">
        {group.hostId === null ? (
          <Glyph icon={ComputerIcon} size={13} />
        ) : (
          <HostIcon platform={host?.platform ?? 'linux'} className="size-3" />
        )}
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {away && <span className="shrink-0">{t('newSession.hostOffline')}</span>}
      </ComboboxLabel>
      {/* Only the projects scroll, a host's at a time. */}
      <div className="relative -mx-1.5 flex min-h-0 flex-col scroll-fade-y-overlay [--scroll-fade-bg:var(--popover)]">
        <div className="relative max-h-56 overflow-y-auto overscroll-contain px-1.5 [scroll-timeline:--scroll-fade-y_y]">
          <ComboboxCollection>
            {(path: string) => {
              const p = byPath.get(path)
              return (
                p && (
                  <ComboboxItem
                    key={path}
                    value={path}
                    disabled={p.missing || away}
                    title={hostPath(path)}
                  >
                    <span className="kettu-menu-mark">
                      <ProjectMark icon={p.icon} repo={isProjectRepository(p)} folderSize={17} />
                    </span>
                    <ProjectName name={p.name} hint={hints.get(path)} />
                    {p.missing && (
                      <span className="ml-auto text-xs text-muted-foreground">
                        {t('newSession.missing')}
                      </span>
                    )}
                  </ComboboxItem>
                )
              )
            }}
          </ComboboxCollection>
        </div>
      </div>
    </ComboboxGroup>
  )
}

/** A project's name, with the parent folders that tell it from another of the same name. */
function ProjectName({ name, hint }: { name: string; hint: string | undefined }) {
  return (
    <span className="flex min-w-0 flex-1 items-baseline gap-2">
      <span className="truncate">{name}</span>
      {hint && <span className="min-w-0 shrink-3 truncate text-muted-foreground">{hint}</span>}
    </span>
  )
}

/** A Bot's display name with its muted `@handle` beside it. */
function BotRowName({ name, handle }: { name: string; handle: string }) {
  return (
    <span className="flex min-w-0 flex-1 items-baseline gap-2">
      <span className="truncate">{name}</span>
      <span className="min-w-0 shrink-3 truncate text-muted-foreground">@{handle}</span>
    </span>
  )
}
