// A Bot's grants as rows of a settings card, and the picker that adds more: shared by New Bot
// and Bot settings. Projects look as the sidebar draws them, and the picker is built like the
// new-session project picker.

import { useMemo, useRef, useState, type ReactNode } from 'react'
import { Combobox as ComboboxPrimitive } from '@base-ui/react/combobox'
import {
  Add01Icon,
  ArrowDown01Icon,
  Cancel01Icon,
  FolderAddIcon,
  Search01Icon,
  ServerStack01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  botAccessOfLevel,
  botLevelOfAccess,
  botProjectBasename,
  normalizeBotProjectPath,
  type BotAccess,
  type BotGrant,
  type BotGrantLevel,
  type BotHostTarget,
} from '@shared/bots'
import { hostReachable, type HostReach } from '@shared/host-reach'
import type { Platform } from '@shared/platform'
import type { ManagedSshServer } from '@shared/ssh-vault'
import { Dropdown, Icon, Popover } from '@renderer/components/affect/app-shell'
import {
  Combobox,
  ComboboxContent,
  ComboboxGroup,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxSeparator,
} from '@renderer/components/ui/combobox'
import { InputGroup, InputGroupAddon } from '@renderer/components/ui/input-group'
import { SystemLogo } from '@renderer/components/system-logo'
import { toast } from '@renderer/components/ui/toast'
import { useHostInfo } from '@renderer/features/session/composer/host-info'
import { HostFolderDialog } from '@renderer/features/session/new-session/host-folder-dialog'
import { IconAction, Pill, Segmented, SetButton } from '@renderer/features/settings/controls'
import { RowGroup } from '@renderer/features/settings/rows'
import { openHostSettingsItem } from '@renderer/features/settings/host-sections'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { serverOsLogo } from '@renderer/features/settings/ssh-servers/ssh-format'
import { Glyph } from '@renderer/features/shell/glyph'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { errorMessage } from '@renderer/lib/host'
import { hostPath, onHost } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import {
  otherHosts,
  resolveHostLabel,
  useHostsStore,
  useResolvedHostLabel,
  useResolveHostLabel,
} from '@renderer/stores/hosts'
import { isProjectRepository } from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { platformName, type BotTargetsQuery } from './bot-page-model'
import '@renderer/features/settings/ssh-servers/ssh-servers.css'

function hostOf(targets: readonly BotHostTarget[], hostId: string | null) {
  return targets.find((t) => t.hostId === hostId)
}

function hostNameOf(
  targets: readonly BotHostTarget[],
  hostId: string | null,
  fallback: string | undefined,
): string {
  return hostOf(targets, hostId)?.name ?? fallback ?? ''
}

/** Why a computer that cannot be reached is not. */
function awayKey(host: HostReach): 'grants.paused' | 'grants.unanswered' | 'grants.offline' {
  if (!host.stale) return 'grants.offline'
  return host.paused ? 'grants.paused' : 'grants.unanswered'
}

/** Whether `grant` names the same resource as `other`. */
function sameResource(grant: BotGrant, other: BotGrant, platform: Platform): boolean {
  if (grant.kind === 'mcp_tool' || other.kind === 'mcp_tool') {
    return (
      grant.kind === 'mcp_tool' &&
      other.kind === 'mcp_tool' &&
      grant.server === other.server &&
      grant.tool === other.tool
    )
  }
  if (grant.kind === 'ssh' || other.kind === 'ssh') {
    return grant.kind === 'ssh' && other.kind === 'ssh' && grant.serverId === other.serverId
  }
  if (grant.kind !== other.kind || grant.hostId !== other.hostId) return false
  if (grant.kind === 'computer' || other.kind === 'computer') return true
  return (
    normalizeBotProjectPath(grant.path, platform) === normalizeBotProjectPath(other.path, platform)
  )
}

/**
 * A granted project's mark, the same as the sidebar's: its own icon or the two-tone folder, with
 * the branch when it is a repository. A plain folder is the folder alone.
 */
export function PlaceMark({
  kind,
  hostId,
  path,
  home,
  size = 18,
}: {
  kind: 'project' | 'folder'
  hostId: string | null
  path: string
  home: string | null
  size?: number
}) {
  const key = onHost(hostId ?? home, path)
  const project = useProjectsStore((s) =>
    kind === 'project' ? s.projects.find((p) => p.path === key) : undefined,
  )
  if (kind === 'folder') return <ProjectMark size={size} />
  return (
    <ProjectMark
      icon={project?.icon}
      repo={project ? isProjectRepository(project) : true}
      size={size}
    />
  )
}

/** Read | Write for a project, folder or computer. */
export function AccessSwitch({
  label,
  value,
  onChange,
}: {
  label: string
  value: BotGrantLevel
  onChange: (level: BotGrantLevel) => void
}) {
  const { t } = useTranslation('bots')
  return (
    <Segmented<BotAccess>
      label={label}
      size="sm"
      className="kbg-access"
      value={botAccessOfLevel(value)}
      options={[
        { value: 'read', label: t('grants.access.read') },
        { value: 'write', label: t('grants.access.write') },
      ]}
      onChange={(access) => {
        if (access !== botAccessOfLevel(value)) onChange(botLevelOfAccess(access))
      }}
    />
  )
}

/**
 * One grant: its mark, its name, a line of where it is, then Read | Write and remove. An SSH
 * server has no level, since a granted server is full access. `detail` shows paths, as Bot
 * settings does; New Bot shows the computer alone.
 */
export function GrantRow({
  home = null,
  grant,
  targets,
  servers,
  detail,
  onChange,
  onRemove,
}: {
  home?: string | null
  grant: BotGrant
  targets: readonly BotHostTarget[]
  servers: readonly ManagedSshServer[]
  detail?: boolean
  onChange: (grant: BotGrant) => void
  onRemove: () => void
}) {
  const { t } = useTranslation('bots')
  const fallbackHost =
    grant.kind === 'ssh' || grant.kind === 'mcp_tool'
      ? ''
      : hostNameOf(targets, grant.hostId, grant.hostName)
  const liveHost = useResolvedHostLabel(
    grant.kind === 'ssh' || grant.kind === 'mcp_tool' ? undefined : grant.hostId,
    fallbackHost,
    home,
  )
  const hostLookupId =
    grant.kind === 'computer' ? (grant.hostId === null ? home : grant.hostId) : null
  const hostInfo = useHostInfo(hostLookupId)
  if (grant.kind === 'mcp_tool') return null
  let lead: ReactNode
  let name: string
  let line: string
  let production = false
  let badge: string | null = null
  if (grant.kind === 'ssh') {
    const server = servers.find((s) => s.id === grant.serverId)
    lead = <Icon icon={ServerStack01Icon} size={16} />
    name = server?.alias ?? grant.name ?? grant.serverId
    production = server?.tier === 'production'
    line = server ? `${server.username}@${server.host}` : t('grants.sshKind')
  } else if (grant.kind === 'computer') {
    const computerPlatform = hostOf(targets, grant.hostId)?.platform ?? hostInfo.platform
    lead = <HostIcon platform={computerPlatform} className="size-4" />
    name = liveHost
    line = detail
      ? `${t('grants.wholeComputer')} · ${t('grants.wholeComputerHint')}`
      : t('grants.wholeComputer')
  } else {
    const platform = hostOf(targets, grant.hostId)?.platform ?? 'linux'
    lead = <PlaceMark kind={grant.kind} hostId={grant.hostId} path={grant.path} home={home} />
    name = grant.name ?? botProjectBasename(grant.path, platform)
    line = detail ? `${liveHost} · ${grant.path}` : liveHost
    if (grant.kind === 'folder') badge = t('grants.folderKind')
  }
  return (
    <div className="k-row">
      <div className="ui-sg-row kbg-row" data-grant-kind={grant.kind}>
        <span className="kbg-row__lead" aria-hidden>
          {lead}
        </span>
        <span className="ui-sg-label">
          <b>
            <span className="kbg-row__name" title={name}>
              {name}
            </span>
            {badge && <Pill>{badge}</Pill>}
            {production && <span className="ss-prod">{t('grants.production')}</span>}
          </b>
          <small title={line}>{line}</small>
        </span>
        <span className="ui-sg-control kbg-row__control">
          {grant.kind !== 'ssh' && (
            <AccessSwitch
              label={t('grants.levelLabel', { name })}
              value={grant.level}
              onChange={(level) => onChange({ ...grant, level })}
            />
          )}
          <IconAction
            label={t('grants.removeNamed', { name })}
            icon={Cancel01Icon}
            danger
            onClick={onRemove}
          />
        </span>
      </div>
    </div>
  )
}

interface RemoteFolderBrowseTarget {
  hostId: string
  hostName: string
  platform: Platform
  level: BotGrantLevel
}

/** A picked item before it becomes a grant: a project, a whole computer or an SSH server. */
type Pick =
  | { kind: 'project'; hostId: string | null; hostName: string; path: string; name: string }
  | { kind: 'computer'; hostId: string | null; hostName: string }
  | { kind: 'ssh'; serverId: string; name: string }

function pickKey(pick: Pick): string {
  if (pick.kind === 'ssh') return `ssh:${pick.serverId}`
  if (pick.kind === 'computer') return `computer:${pick.hostId ?? ''}`
  return `project:${pick.hostId ?? ''}:${pick.path}`
}

const FOLDER_ITEM = '\0folder'
const NEW_SERVER_ITEM = '\0new-server'

/**
 * The last row of a grants card. It opens the picker New session uses for projects: a search
 * field, each computer's projects under its name with the whole computer first, then a folder
 * that is no project; or, for `kind="ssh"`, the SSH servers Kettu keeps. Already granted ones
 * show as added. Its foot sets Read or Write for what is added.
 */
export function AddGrantRow({
  home,
  grants,
  targets,
  targetsQuery,
  servers,
  kind = 'projects',
  level = 'read',
  label,
  onAdd,
}: {
  home: string | null
  grants: readonly BotGrant[]
  targets: readonly BotHostTarget[]
  targetsQuery?: BotTargetsQuery
  servers: readonly ManagedSshServer[]
  kind?: 'projects' | 'ssh'
  level?: BotGrantLevel
  label: string
  onAdd: (grants: BotGrant[]) => void
}) {
  const targetsLoading = targetsQuery?.loading
  const targetsError = targetsQuery?.error ?? null
  const onRetryTargets = targetsQuery?.retry
  const { t } = useTranslation('bots')
  const checkFolder = useBotsStore((s) => s.checkFolder)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const [access, setAccess] = useState<BotAccess>(() => botAccessOfLevel(level))
  const [folderOpen, setFolderOpen] = useState(false)
  const [browseTarget, setBrowseTarget] = useState<RemoteFolderBrowseTarget | null>(null)
  const anchor = useRef<HTMLButtonElement>(null)
  const newLevel = botLevelOfAccess(access)

  const resolveTargetName = useResolveHostLabel(home)
  const hosts = useMemo(
    () =>
      targets
        .map((target) => ({ ...target, name: resolveTargetName(target.hostId, target.name) }))
        .sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name)),
    [targets, resolveTargetName],
  )
  const isGranted = (candidate: BotGrant, platform: Platform) =>
    grants.some((g) => sameResource(g, candidate, platform))

  const picks = useMemo(() => {
    const map = new Map<string, Pick>()
    if (kind === 'ssh') {
      for (const server of servers) {
        const pick: Pick = { kind: 'ssh', serverId: server.id, name: server.alias }
        map.set(pickKey(pick), pick)
      }
      return map
    }
    for (const host of hosts) {
      const computer: Pick = { kind: 'computer', hostId: host.hostId, hostName: host.name }
      map.set(pickKey(computer), computer)
      for (const project of host.projects) {
        const pick: Pick = {
          kind: 'project',
          hostId: host.hostId,
          hostName: host.name,
          path: project.path,
          name: project.name,
        }
        map.set(pickKey(pick), pick)
      }
    }
    return map
  }, [kind, servers, hosts])

  const close = () => {
    setOpen(false)
    setQuery('')
    setPicked([])
  }

  const add = () => {
    const added: BotGrant[] = picked.flatMap((key): BotGrant[] => {
      const p = picks.get(key)
      if (!p) return []
      if (p.kind === 'ssh')
        return [{ kind: 'ssh', serverId: p.serverId, name: p.name, level: 'exec' }]
      if (p.kind === 'computer') {
        return [{ kind: 'computer', hostId: p.hostId, hostName: p.hostName, level: newLevel }]
      }
      return [
        {
          kind: 'project',
          hostId: p.hostId,
          hostName: p.hostName,
          path: p.path,
          name: p.name,
          level: newLevel,
        },
      ]
    })
    if (added.length > 0) onAdd(added)
    close()
    anchor.current?.focus()
  }

  const addFolder = (grant: Extract<BotGrant, { path: string }>) => {
    const platform = hostOf(targets, grant.hostId)?.platform ?? 'linux'
    if (!isGranted(grant, platform)) onAdd([{ ...grant, level: newLevel }])
  }

  // This desktop with no other computer opens the system's folder dialog at once; otherwise the
  // folder form lets the user pick the computer, browse it or type a path.
  const startFolder = async () => {
    close()
    if (home === null && !isWeb && hosts.length <= 1) {
      try {
        const chosen = await window.kettu.dialogs.openProject()
        if (!chosen) return
        const checked = await checkFolder(null, chosen, home)
        if (!checked.ok) {
          toast(
            t(`editor.extraFoldersErrors.${checked.code}`, { reason: checked.reason }),
            undefined,
            {
              tone: 'warning',
            },
          )
          return
        }
        addFolder({
          kind: 'folder',
          hostId: null,
          path: checked.path,
          name: checked.name || botProjectBasename(checked.path, hosts[0]?.platform ?? 'linux'),
          level: newLevel,
        })
      } catch (caught) {
        toast(errorMessage(caught), undefined, { tone: 'warning' })
      }
      return
    }
    setFolderOpen(true)
  }

  const handleRemoteFolderPicked = async (qualifiedPath: string) => {
    const target = browseTarget
    if (!target) return
    const rawPath = hostPath(qualifiedPath)
    try {
      const checked = await checkFolder(target.hostId, rawPath, home)
      if (!checked.ok) {
        toast(
          t(`editor.extraFoldersErrors.${checked.code}`, { reason: checked.reason }),
          undefined,
          {
            tone: 'warning',
          },
        )
        return
      }
      setBrowseTarget(null)
      addFolder({
        kind: 'folder',
        hostId: target.hostId,
        hostName: resolveHostLabel(target.hostId, target.hostName, { homeHostId: home }),
        path: checked.path,
        name: checked.name || botProjectBasename(checked.path, target.platform),
        level: target.level,
      })
      anchor.current?.focus()
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    }
  }

  const needle = query.trim().toLowerCase()
  const homeName = resolveTargetName(null, hostOf(targets, null)?.name ?? '')
  const addable = picked.length

  return (
    <div className="k-row kbg-add">
      <Combobox<string, true>
        multiple
        open={open}
        onOpenChange={(next) => (next ? setOpen(true) : close())}
        value={picked}
        onValueChange={(next) => {
          if (next.includes(FOLDER_ITEM)) {
            void startFolder()
            return
          }
          if (next.includes(NEW_SERVER_ITEM)) {
            close()
            openHostSettingsItem(home, 'ssh-servers', null)
            return
          }
          setPicked(next)
        }}
        inputValue={query}
        onInputValueChange={setQuery}
      >
        <span className="ui-as-anchor kbg-add__anchor">
          <ComboboxPrimitive.Trigger
            ref={anchor}
            render={<button type="button" className="kbg-add__row" />}
          >
            <span className="kbg-add__fill" aria-hidden />
            <Icon icon={Add01Icon} size={15} />
            {label}
          </ComboboxPrimitive.Trigger>
        </span>
        <ComboboxContent
          side="bottom"
          sideOffset={6}
          className="kbg-combo flex w-max max-w-96 min-w-75 flex-col"
        >
          <InputGroup className="shrink-0">
            <InputGroupAddon align="inline-start">
              <Icon icon={Search01Icon} size={14} />
            </InputGroupAddon>
            <ComboboxPrimitive.Input
              autoFocus
              data-slot="input-group-control"
              className="h-full min-w-0 flex-1 bg-transparent px-2 text-ui outline-none"
              placeholder={kind === 'ssh' ? t('grants.searchSsh') : t('grants.searchProjects')}
              aria-label={kind === 'ssh' ? t('grants.searchSsh') : t('grants.searchProjects')}
            />
          </InputGroup>
          <ComboboxList className="flex min-h-0 max-h-[min(22rem*var(--ui-scale),var(--available-height))] flex-col">
            {kind === 'ssh' ? (
              <SshGroup
                homeName={homeName}
                servers={servers}
                needle={needle}
                granted={(id) => grants.some((g) => g.kind === 'ssh' && g.serverId === id)}
              />
            ) : (
              <>
                {hosts.map((host, index) => {
                  const projects = host.projects.filter(
                    (p) =>
                      !needle ||
                      p.name.toLowerCase().includes(needle) ||
                      p.path.toLowerCase().includes(needle),
                  )
                  const hostMatches = !needle || host.name.toLowerCase().includes(needle)
                  if (!hostMatches && projects.length === 0) return null
                  const computer: Pick = {
                    kind: 'computer',
                    hostId: host.hostId,
                    hostName: host.name,
                  }
                  const status =
                    host.self && home === null && !isWeb
                      ? t('grants.thisComputer')
                      : hostReachable(host)
                        ? platformName(host.platform)
                        : t(awayKey(host))
                  return (
                    <ComboboxGroup key={host.hostId ?? ''} className="flex flex-col">
                      {index > 0 && <ComboboxSeparator />}
                      <ComboboxLabel className="flex items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate">
                          {host.name} · {status}
                        </span>
                      </ComboboxLabel>
                      {hostMatches && (
                        <PickItem
                          value={pickKey(computer)}
                          mark={<HostIcon platform={host.platform} className="kettu-menu-mark" />}
                          name={t('grants.wholeComputer')}
                          hint={t('grants.wholeComputerHint')}
                          added={isGranted(
                            { kind: 'computer', hostId: host.hostId, level: 'read' },
                            host.platform,
                          )}
                          disabled={!hostReachable(host)}
                        />
                      )}
                      {projects.map((project) => {
                        const pick: Pick = {
                          kind: 'project',
                          hostId: host.hostId,
                          hostName: host.name,
                          path: project.path,
                          name: project.name,
                        }
                        return (
                          <PickItem
                            key={project.path}
                            value={pickKey(pick)}
                            title={project.path}
                            mark={
                              <span className="kettu-menu-mark">
                                <PlaceMark
                                  kind="project"
                                  hostId={host.hostId}
                                  path={project.path}
                                  home={home}
                                  size={17}
                                />
                              </span>
                            }
                            name={project.name}
                            added={isGranted({ ...pick, level: 'read' }, host.platform)}
                          />
                        )
                      })}
                      {hostMatches && host.projects.length === 0 && (
                        <p className="px-2 py-1.5 text-ui text-muted-foreground">
                          {t('grants.noProjects')}
                        </p>
                      )}
                    </ComboboxGroup>
                  )
                })}
                {targets.length === 0 && targetsError ? (
                  <div className="kbg-pop__none" role="alert">
                    <span className="text-destructive">{t('grants.loadFailed')}</span>
                    {onRetryTargets && (
                      <button
                        type="button"
                        className="kbg-pop__link"
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          onRetryTargets()
                        }}
                      >
                        {t('unavailable.retry')}
                      </button>
                    )}
                  </div>
                ) : targets.length === 0 && targetsLoading !== false ? (
                  <p className="px-2 py-1.5 text-ui text-muted-foreground">{t('grants.loading')}</p>
                ) : targets.length === 0 ? (
                  <div className="kbg-pop__none">
                    <span>{t('grants.noComputers')}</span>
                    {onRetryTargets && (
                      <button
                        type="button"
                        className="kbg-pop__link"
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          onRetryTargets()
                        }}
                      >
                        {t('unavailable.retry')}
                      </button>
                    )}
                  </div>
                ) : null}
                <ComboboxSeparator />
                <ComboboxItem value={FOLDER_ITEM} className="pr-2">
                  <Glyph icon={FolderAddIcon} className="kettu-menu-mark" />
                  <span className="truncate">{t('grants.chooseFolder')}</span>
                </ComboboxItem>
              </>
            )}
          </ComboboxList>
          <footer className="kbg-pop__foot">
            <span className="kbg-pop__level">
              {kind === 'ssh' ? t('grants.sshFull') : t('grants.newLevel')}
            </span>
            {kind !== 'ssh' && (
              <Segmented<BotAccess>
                label={t('grants.newLevel')}
                size="sm"
                value={access}
                options={[
                  { value: 'read', label: t('grants.access.read') },
                  { value: 'write', label: t('grants.access.write') },
                ]}
                onChange={setAccess}
              />
            )}
            <span className="kbg-pop__gap" />
            <SetButton variant="primary" size="md" disabled={addable === 0} onClick={add}>
              {kind === 'ssh'
                ? t('grants.addServers', { count: addable })
                : t('grants.addCount', { count: addable })}
            </SetButton>
          </footer>
        </ComboboxContent>
      </Combobox>
      <Popover
        open={folderOpen}
        onClose={() => setFolderOpen(false)}
        side="bottom"
        align="start"
        className="ui-as-menu kbg-pop"
      >
        {folderOpen && (
          <div className="kbg-pop__panel" role="dialog" aria-label={t('grants.chooseFolder')}>
            <FolderPicker
              home={home}
              hosts={hosts}
              level={newLevel}
              open
              onOpen={() => {}}
              onBrowseRemote={(target) => {
                setFolderOpen(false)
                setBrowseTarget(target)
              }}
              onPicked={(grant) => {
                addFolder(grant)
                setFolderOpen(false)
              }}
            />
          </div>
        )}
      </Popover>
      <HostFolderDialog
        hostId={browseTarget?.hostId ?? null}
        open={browseTarget !== null}
        onOpenChange={(next) => {
          if (!next) setBrowseTarget(null)
        }}
        pickOnly
        onOpened={(pickedPath) => void handleRemoteFolderPicked(pickedPath)}
      />
    </div>
  )
}

/** One row of the picker: its mark, its name, a quiet hint, and Added once it is granted. */
function PickItem({
  value,
  mark,
  name,
  hint,
  title,
  added,
  disabled,
}: {
  value: string
  mark: ReactNode
  name: ReactNode
  hint?: ReactNode
  title?: string
  added: boolean
  disabled?: boolean
}) {
  const { t } = useTranslation('bots')
  return (
    <ComboboxItem value={value} disabled={added || disabled} title={title}>
      {mark}
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="truncate">{name}</span>
        {hint && <span className="min-w-0 shrink-3 truncate text-muted-foreground">{hint}</span>}
      </span>
      {added && (
        <span className="ml-auto pl-4 text-xs text-muted-foreground">{t('grants.added')}</span>
      )}
    </ComboboxItem>
  )
}

/**
 * The SSH servers Kettu keeps on the Bot's home computer. A new one is added in that computer's
 * Settings › SSH servers, the one place servers are kept.
 */
function SshGroup({
  homeName,
  servers,
  needle,
  granted,
}: {
  homeName: string
  servers: readonly ManagedSshServer[]
  needle: string
  granted: (id: string) => boolean
}) {
  const { t } = useTranslation('bots')
  const shown = servers.filter(
    (s) =>
      !needle ||
      s.alias.toLowerCase().includes(needle) ||
      s.host.toLowerCase().includes(needle) ||
      s.groups.some((g) => g.toLowerCase().includes(needle)),
  )
  return (
    <>
      <ComboboxGroup className="flex flex-col">
        <ComboboxLabel>{t('grants.sshFrom', { home: homeName })}</ComboboxLabel>
        {servers.length === 0 && (
          <p className="px-2 py-1.5 text-ui text-muted-foreground">
            {t('grants.noSsh', { home: homeName })}
          </p>
        )}
        {servers.length > 0 && shown.length === 0 && (
          <p className="px-2 py-1.5 text-ui text-muted-foreground">{t('grants.noMatch')}</p>
        )}
        {shown.map((server) => {
          const logo = serverOsLogo(server.remoteOs)
          return (
            <PickItem
              key={server.id}
              value={`ssh:${server.id}`}
              mark={
                logo ? (
                  <SystemLogo name={logo} className="kettu-menu-mark size-4" />
                ) : (
                  <Glyph icon={ServerStack01Icon} className="kettu-menu-mark" />
                )
              }
              name={
                <>
                  {server.alias}
                  {server.tier === 'production' && (
                    <span className="ss-prod">{t('grants.production')}</span>
                  )}
                </>
              }
              hint={<span className="ss-addr">{`${server.username}@${server.host}`}</span>}
              added={granted(server.id)}
            />
          )
        })}
      </ComboboxGroup>
      <ComboboxSeparator />
      <ComboboxItem value={NEW_SERVER_ITEM} className="pr-2">
        <Glyph icon={Add01Icon} className="kettu-menu-mark" />
        <span className="truncate">{t('grants.newServer')}</span>
        <span className="ml-auto pl-4 text-xs text-muted-foreground">{t('grants.inSettings')}</span>
      </ComboboxItem>
    </>
  )
}

/**
 * A folder that is no project, on the Bot's home computer or any online paired computer (#3724):
 * uses the native dialog for this desktop computer, the remote HostFolderDialog when browsing a
 * directly paired online computer, and always supports verified path entry.
 */
function FolderPicker({
  home,
  hosts,
  level,
  open,
  onOpen,
  onBrowseRemote,
  onPicked,
}: {
  home: string | null
  hosts: readonly BotHostTarget[]
  level: BotGrantLevel
  open: boolean
  onOpen: () => void
  onBrowseRemote: (target: RemoteFolderBrowseTarget) => void
  onPicked: (grant: Extract<BotGrant, { path: string }>) => void
}) {
  const { t } = useTranslation('bots')
  const checkFolder = useBotsStore((s) => s.checkFolder)
  const pairedPeers = useHostsStore(otherHosts)
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null)
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const selectedHost =
    hosts.find((h) => h.hostId === selectedHostId) ??
    hosts.find((h) => h.hostId === null) ??
    hosts[0]
  const away = selectedHost !== undefined && !hostReachable(selectedHost)
  const targetHostId = selectedHost?.hostId ?? null
  const targetName = selectedHost?.name ?? ''
  const platform = selectedHost?.platform ?? 'linux'
  const hasMultipleHosts = hosts.length > 1
  const canNativeBrowse = home === null && targetHostId === null && !isWeb
  const canRemoteBrowse =
    home === null &&
    targetHostId !== null &&
    selectedHost !== undefined &&
    hostReachable(selectedHost) &&
    pairedPeers.some((peer) => peer.id === targetHostId && peer.connection.state === 'online')
  const canBrowse = canNativeBrowse || canRemoteBrowse

  const check = async (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setError(null)
    try {
      const checked = await checkFolder(targetHostId, trimmed, home)
      if (!checked.ok) {
        setError(t(`editor.extraFoldersErrors.${checked.code}`, { reason: checked.reason }))
        return
      }
      onPicked({
        kind: 'folder',
        hostId: targetHostId,
        ...(selectedHost ? { hostName: selectedHost.name } : {}),
        path: checked.path,
        name: checked.name || botProjectBasename(checked.path, platform),
        level: 'read',
      })
      setPath('')
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  const browse = async () => {
    if (canNativeBrowse) {
      try {
        const picked = await window.kettu.dialogs.openProject()
        if (picked) await check(picked)
      } catch (caught) {
        setError(errorMessage(caught))
      }
      return
    }
    if (canRemoteBrowse && targetHostId !== null && selectedHost) {
      onBrowseRemote({
        hostId: targetHostId,
        hostName: selectedHost.name,
        platform: selectedHost.platform,
        level,
      })
    }
  }

  const choose = async () => {
    if (!hasMultipleHosts && canNativeBrowse) {
      await browse()
      return
    }
    onOpen()
  }

  return (
    <div className="kbg-folder">
      {open ? (
        <div className="kbg-folder__panel">
          {hasMultipleHosts && (
            <div className="kbg-folder__bar">
              <span className="kbg-folder__label">{t('grants.folderComputer')}</span>
              <Dropdown
                align="start"
                side="top"
                title={t('grants.folderComputer')}
                items={hosts.map((host) => ({
                  label: host.name,
                  logo: <HostIcon platform={host.platform} className="size-4" />,
                  description: hostReachable(host)
                    ? host.self && home === null && !isWeb
                      ? t('grants.thisComputer')
                      : platformName(host.platform)
                    : t(awayKey(host)),
                  checked: host.hostId === targetHostId,
                  disabled: !hostReachable(host),
                  onSelect: () => {
                    setSelectedHostId(host.hostId)
                    setError(null)
                  },
                }))}
                trigger={({ open: menuOpen, toggle }) => (
                  <button
                    type="button"
                    className="kbg-folder__host"
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    onClick={toggle}
                  >
                    <HostIcon platform={selectedHost?.platform ?? ''} className="size-3.5" />
                    <span className="truncate">{targetName}</span>
                    <Icon icon={ArrowDown01Icon} size={12} />
                  </button>
                )}
              />
              {canBrowse && (
                <SetButton
                  size="md"
                  variant="ghost"
                  type="button"
                  disabled={busy}
                  onClick={() => void browse()}
                >
                  {t('grants.folderBrowse')}
                </SetButton>
              )}
            </div>
          )}
          {/* Not a form: New Bot's is around it, and the submit of a form in a form never reaches
              React, so the browser would send it and reload the window. */}
          <div className="kbg-folder__form">
            <input
              autoFocus
              value={path}
              spellCheck={false}
              disabled={away}
              placeholder={t('grants.folderPath', { host: targetName })}
              aria-label={t('grants.folderPath', { host: targetName })}
              onChange={(e) => setPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return
                // Or Enter would create the Bot.
                e.preventDefault()
                void check(path)
              }}
            />
            <SetButton
              size="md"
              variant="secondary"
              type="button"
              loading={busy}
              disabled={!path.trim() || away}
              onClick={() => void check(path)}
            >
              {t('grants.folderAdd')}
            </SetButton>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="kbg-pick kbg-folder__row"
          disabled={busy}
          onClick={() => void choose()}
        >
          <span className="kbg-pick__lead" aria-hidden>
            <Icon icon={FolderAddIcon} size={15} />
          </span>
          <span className="kbg-pick__name">{t('grants.chooseFolder')}</span>
        </button>
      )}
      {error && <p className={cn('kbg-pop__error')}>{error}</p>}
    </div>
  )
}

/** A grants card: its rows and the add row last. */
export function GrantsCard({ children }: { children: ReactNode }) {
  return <RowGroup>{children}</RowGroup>
}
