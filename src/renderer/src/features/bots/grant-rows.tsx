// A Bot's grants as rows of a settings card, and the popover that adds more: shared by New Bot
// and the Access section of Bot Settings.

import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  Cancel01Icon,
  CodeFolderIcon,
  Folder01Icon,
  FolderAddIcon,
  Search01Icon,
  ServerStack02Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { botGrantRowDisplay } from '@shared/bot-grants'
import {
  BOT_GRANT_LEVELS,
  BOT_SSH_GRANT_LEVELS,
  botProjectBasename,
  normalizeBotProjectPath,
  type BotGrant,
  type BotGrantLevel,
  type BotHostTarget,
  type BotSshGrantLevel,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import type { ManagedSshServer } from '@shared/ssh-vault'
import { Dropdown, Icon, Popover } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { useHostInfo } from '@renderer/features/session/composer/host-info'
import { HostFolderDialog } from '@renderer/features/session/new-session/host-folder-dialog'
import { Pill, Segmented } from '@renderer/features/settings/controls'
import { openHostSettingsItem } from '@renderer/features/settings/host-sections'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { attachGlideFill, supportsFineHover } from '@renderer/lib/glide-fill'
import { errorMessage } from '@renderer/lib/host'
import { hostPath } from '@renderer/lib/host-paths'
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
import { platformName, useLevelWords } from './bot-page-model'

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

/** A quiet level picker; with `onRemove`, the menu ends with Remove. */
export function LevelMenu<T extends string>({
  label,
  value,
  levels,
  words,
  onChange,
  onRemove,
  side = 'bottom',
}: {
  label: string
  value: T
  levels: readonly T[]
  words: (level: T) => string
  onChange: (level: T) => void
  onRemove?: () => void
  side?: 'bottom' | 'top'
}) {
  const { t } = useTranslation('bots')
  return (
    <Dropdown
      align="end"
      side={side}
      items={[
        ...levels.map((level) => ({
          label: words(level),
          checked: level === value,
          danger: level === 'full',
          onSelect: () => {
            if (level !== value) onChange(level)
          },
        })),
        ...(onRemove
          ? [{ label: t('grants.remove'), danger: true, divider: true, onSelect: onRemove }]
          : []),
      ]}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="kbg-level"
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          data-danger={value === 'full' || undefined}
          onClick={toggle}
        >
          {words(value)}
          <Icon icon={ArrowDown01Icon} size={12} />
        </button>
      )}
    />
  )
}

/**
 * One grant: its kind's icon, its name, a line of where it is and the level at its end.
 * `detail` shows paths, as Manage does, and keeps Remove in the level menu; New Bot shows the
 * computer alone and a remove button beside the level.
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
  const words = useLevelWords()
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
  const display = botGrantRowDisplay(grant, { detail })
  let lead: ReactNode
  let name: string
  let line: string
  let production = false
  if (grant.kind === 'ssh') {
    const server = servers.find((s) => s.id === grant.serverId)
    lead = <Icon icon={ServerStack02Icon} size={16} />
    name = server?.alias ?? grant.name ?? grant.serverId
    production = server?.tier === 'production'
    const parts: string[] = []
    if (server) parts.push(`${server.username}@${server.host}`)
    else parts.push(t('grants.sshKind'))
    if (production) parts.push(t('grants.highRisk'))
    line = parts.join(' · ')
  } else {
    const host = liveHost
    if (grant.kind === 'computer') {
      const computerPlatform = hostOf(targets, grant.hostId)?.platform ?? hostInfo.platform
      lead = <HostIcon platform={computerPlatform} className="size-4" />
      name = host
      line = detail
        ? `${t('grants.wholeComputer')} · ${t('grants.wholeComputerHint')}`
        : t('grants.wholeComputer')
    } else {
      const platform = hostOf(targets, grant.hostId)?.platform ?? 'linux'
      lead = (
        <Icon icon={display.iconKind === 'project' ? CodeFolderIcon : Folder01Icon} size={16} />
      )
      name = grant.name ?? botProjectBasename(grant.path, platform)
      line = detail
        ? `${host} · ${grant.path}`
        : grant.kind === 'project'
          ? host
          : `${host} · ${t('grants.folderKind')}`
    }
  }
  const kindBadge =
    display.badgeKind === 'project'
      ? t('grants.projectKind')
      : display.badgeKind === 'folder'
        ? t('grants.folderKind')
        : null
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
            {kindBadge && <Pill>{kindBadge}</Pill>}
            {production && <Pill tone="warning">{t('grants.production')}</Pill>}
          </b>
          <small title={line}>{line}</small>
        </span>
        <span className="ui-sg-control">
          {grant.kind === 'ssh' ? (
            <LevelMenu
              label={t('grants.levelLabel', { name })}
              value={grant.level}
              levels={BOT_SSH_GRANT_LEVELS}
              words={words.ssh}
              onChange={(level) => onChange({ ...grant, level })}
              onRemove={detail ? onRemove : undefined}
            />
          ) : (
            <LevelMenu
              label={t('grants.levelLabel', { name })}
              value={grant.level}
              levels={BOT_GRANT_LEVELS}
              words={words.level}
              onChange={(level) => onChange({ ...grant, level })}
              onRemove={detail ? onRemove : undefined}
            />
          )}
          {!detail && (
            <Button
              type="button"
              variant="ghost"
              size="md"
              icon={<Icon icon={Cancel01Icon} size={14} />}
              aria-label={t('grants.removeNamed', { name })}
              title={t('grants.remove')}
              onClick={onRemove}
            />
          )}
        </span>
      </div>
    </div>
  )
}

type Tab = 'projects' | 'ssh'

interface RemoteFolderBrowseTarget {
  hostId: string
  hostName: string
  platform: Platform
  level: BotGrantLevel
}

/**
 * The last row of a grants card, which opens a popover upward to add projects, whole computers,
 * a folder (on the home computer or any online paired computer) or SSH servers.
 */
export function AddGrantRow({
  home,
  grants,
  targets,
  servers,
  tabs = ['projects', 'ssh'],
  level = 'commands',
  label,
  onAdd,
}: {
  home: string | null
  grants: readonly BotGrant[]
  targets: readonly BotHostTarget[]
  servers: readonly ManagedSshServer[]
  tabs?: readonly Tab[]
  level?: BotGrantLevel
  label: string
  onAdd: (grants: BotGrant[]) => void
}) {
  const { t } = useTranslation('bots')
  const checkFolder = useBotsStore((s) => s.checkFolder)
  const [open, setOpen] = useState(false)
  const [browseTarget, setBrowseTarget] = useState<RemoteFolderBrowseTarget | null>(null)
  const button = useRef<HTMLButtonElement>(null)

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
      const candidate: BotGrant = {
        kind: 'folder',
        hostId: target.hostId,
        hostName: resolveHostLabel(target.hostId, target.hostName, { homeHostId: home }),
        path: checked.path,
        name: checked.name || botProjectBasename(checked.path, target.platform),
        level: target.level,
      }
      setBrowseTarget(null)
      if (!grants.some((g) => sameResource(g, candidate, target.platform))) {
        onAdd([candidate])
      }
      button.current?.focus()
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    }
  }

  return (
    <div className="k-row kbg-add">
      <span className="ui-as-anchor kbg-add__anchor">
        <button
          ref={button}
          type="button"
          className="kbg-add__row"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          <Icon icon={Add01Icon} size={15} />
          {label}
        </button>
        <Popover
          open={open}
          onClose={() => setOpen(false)}
          side="top"
          align="start"
          className="ui-as-menu kbg-pop"
        >
          {open && (
            <AddGrantPanel
              home={home}
              grants={grants}
              targets={targets}
              servers={servers}
              tabs={tabs}
              level={level}
              onBrowseRemote={(target) => {
                setOpen(false)
                setBrowseTarget(target)
              }}
              onAdd={(added) => {
                onAdd(added)
                setOpen(false)
                button.current?.focus()
              }}
            />
          )}
        </Popover>
      </span>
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

function AddGrantPanel({
  home,
  grants,
  targets,
  servers,
  tabs,
  level: startLevel,
  onBrowseRemote,
  onAdd,
}: {
  home: string | null
  grants: readonly BotGrant[]
  targets: readonly BotHostTarget[]
  servers: readonly ManagedSshServer[]
  tabs: readonly Tab[]
  level: BotGrantLevel
  onBrowseRemote: (target: RemoteFolderBrowseTarget) => void
  onAdd: (grants: BotGrant[]) => void
}) {
  const { t } = useTranslation('bots')
  const words = useLevelWords()
  const [tab, setTab] = useState<Tab>(tabs[0] ?? 'projects')
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<Map<string, Pick>>(() => new Map())
  const [level, setLevel] = useState<BotGrantLevel>(startLevel)
  const [sshLevel, setSshLevel] = useState<BotSshGrantLevel>('read')
  const [folderOpen, setFolderOpen] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list || !supportsFineHover()) return
    return attachGlideFill(list, {
      resolve: (target) => {
        const row = target.closest('.kbg-pick')
        if (row && list.contains(row)) return row.matches(':disabled') ? null : row
        if (target.closest('.kbg-group__head, .kbg-pop__empty, .kbg-pop__none')) return null
        return undefined
      },
      followFocus: true,
    })
  }, [])
  const needle = query.trim().toLowerCase()

  const toggle = (pick: Pick) => {
    setPicked((prev) => {
      const next = new Map(prev)
      const key = pickKey(pick)
      if (next.has(key)) next.delete(key)
      else next.set(key, pick)
      return next
    })
  }

  const isGranted = (candidate: BotGrant, platform: Platform) =>
    grants.some((g) => sameResource(g, candidate, platform))

  const pickedHere = [...picked.values()].filter((p) =>
    tab === 'ssh' ? p.kind === 'ssh' : p.kind !== 'ssh',
  )

  const add = () => {
    const added: BotGrant[] = pickedHere.map((p) => {
      if (p.kind === 'ssh')
        return { kind: 'ssh', serverId: p.serverId, name: p.name, level: sshLevel }
      if (p.kind === 'computer') {
        return { kind: 'computer', hostId: p.hostId, hostName: p.hostName, level }
      }
      return {
        kind: 'project',
        hostId: p.hostId,
        hostName: p.hostName,
        path: p.path,
        name: p.name,
        level,
      }
    })
    if (added.length > 0) onAdd(added)
  }

  const resolveTargetName = useResolveHostLabel(home)
  const hosts = useMemo(
    () =>
      targets
        .map((target) => ({
          ...target,
          name: resolveTargetName(target.hostId, target.name),
        }))
        .sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name)),
    [targets, resolveTargetName],
  )

  return (
    <div className="kbg-pop__panel" role="dialog" aria-label={t('grants.addTitle')}>
      {tabs.length > 1 && (
        <div className="kbg-pop__tabs">
          <Segmented
            label={t('grants.addTitle')}
            value={tab}
            size="md"
            fullWidth
            options={[
              { value: 'projects', label: t('grants.tabProjects') },
              { value: 'ssh', label: t('grants.tabSsh') },
            ]}
            onChange={(next) => {
              setTab(next)
              setQuery('')
            }}
          />
        </div>
      )}
      <label className="kbg-pop__search">
        <Icon icon={Search01Icon} size={14} />
        <input
          autoFocus
          value={query}
          placeholder={tab === 'ssh' ? t('grants.searchSsh') : t('grants.searchProjects')}
          aria-label={tab === 'ssh' ? t('grants.searchSsh') : t('grants.searchProjects')}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      <div ref={listRef} className="kbg-pop__list">
        {tab === 'projects' ? (
          <>
            {hosts.map((host) => {
              const projects = host.projects.filter(
                (p) =>
                  !needle ||
                  p.name.toLowerCase().includes(needle) ||
                  p.path.toLowerCase().includes(needle),
              )
              const hostMatches = !needle || host.name.toLowerCase().includes(needle)
              if (!hostMatches && projects.length === 0) return null
              const computer: Pick = { kind: 'computer', hostId: host.hostId, hostName: host.name }
              const computerGranted = isGranted(
                { kind: 'computer', hostId: host.hostId, level: 'read' },
                host.platform,
              )
              const status =
                host.self && home === null
                  ? t('grants.thisComputer')
                  : host.online
                    ? t('grants.online', { platform: platformName(host.platform) })
                    : t('grants.offline')
              return (
                <div
                  key={host.hostId ?? ''}
                  className="kbg-group"
                  data-offline={!host.online || undefined}
                >
                  <div className="kbg-group__head">
                    <span className="kbg-dot" data-on={host.online || undefined} aria-hidden />
                    <span className="kbg-group__name">{host.name}</span>
                    <span className="kbg-group__sub">{status}</span>
                  </div>
                  {hostMatches && (
                    <PickRow
                      lead={<HostIcon platform={host.platform} className="size-[15px]" />}
                      name={t('grants.wholeComputer')}
                      sub={t('grants.wholeComputerHint')}
                      granted={computerGranted}
                      checked={picked.has(pickKey(computer))}
                      onToggle={() => toggle(computer)}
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
                      <PickRow
                        key={project.path}
                        icon={CodeFolderIcon}
                        name={project.name}
                        title={project.path}
                        granted={isGranted(
                          { ...pick, kind: 'project', level: 'read' },
                          host.platform,
                        )}
                        checked={picked.has(pickKey(pick))}
                        onToggle={() => toggle(pick)}
                      />
                    )
                  })}
                  {hostMatches && host.projects.length === 0 && (
                    <p className="kbg-pop__empty">{t('grants.noProjects')}</p>
                  )}
                </div>
              )
            })}
            {targets.length === 0 && <p className="kbg-pop__empty">{t('grants.loading')}</p>}
            <FolderPicker
              home={home}
              hosts={hosts}
              level={level}
              open={folderOpen}
              onOpen={() => setFolderOpen(true)}
              onBrowseRemote={onBrowseRemote}
              onPicked={(grant) => {
                const platform = hostOf(targets, grant.hostId)?.platform ?? 'linux'
                if (!isGranted(grant, platform)) onAdd([{ ...grant, level }])
              }}
            />
          </>
        ) : (
          <SshList
            home={home}
            homeName={resolveTargetName(null, hostOf(targets, null)?.name ?? '')}
            servers={servers}
            needle={needle}
            granted={(id) => grants.some((g) => g.kind === 'ssh' && g.serverId === id)}
            picked={(id) => picked.has(`ssh:${id}`)}
            onToggle={(server) => toggle({ kind: 'ssh', serverId: server.id, name: server.alias })}
          />
        )}
      </div>
      <footer className="kbg-pop__foot">
        <span className="kbg-pop__level">{t('grants.newLevel')}</span>
        {tab === 'ssh' ? (
          <LevelMenu
            label={t('grants.newLevel')}
            value={sshLevel}
            levels={BOT_SSH_GRANT_LEVELS}
            words={words.ssh}
            onChange={setSshLevel}
            side="top"
          />
        ) : (
          <LevelMenu
            label={t('grants.newLevel')}
            value={level}
            levels={BOT_GRANT_LEVELS}
            words={words.level}
            onChange={setLevel}
            side="top"
          />
        )}
        <span className="kbg-pop__gap" />
        <Button size="md" disabled={pickedHere.length === 0} onClick={add}>
          {t('grants.addCount', { count: pickedHere.length })}
        </Button>
      </footer>
    </div>
  )
}

function PickRow({
  icon,
  lead,
  name,
  sub,
  title,
  granted,
  checked,
  onToggle,
}: {
  icon?: typeof Folder01Icon
  lead?: ReactNode
  name: string
  sub?: string
  title?: string
  granted: boolean
  checked: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation('bots')
  const on = granted || checked
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={on}
      disabled={granted}
      title={title}
      className="kbg-pick"
      onClick={onToggle}
    >
      <span className="kbg-check" data-on={on || undefined} aria-hidden>
        {on && <Icon icon={Tick02Icon} size={11} />}
      </span>
      <span className="kbg-pick__lead" aria-hidden>
        {lead ?? (icon && <Icon icon={icon} size={15} />)}
      </span>
      <span className="kbg-pick__name">{name}</span>
      {sub && <span className="kbg-pick__sub">{sub}</span>}
      {granted && <span className="kbg-pick__tag">{t('grants.added')}</span>}
    </button>
  )
}

/**
 * The SSH servers Kettu holds on the Bot's home computer, to pick from. Its link opens that
 * computer's Settings › SSH servers, where they are added, not this computer's.
 */
function SshList({
  home,
  homeName,
  servers,
  needle,
  granted,
  picked,
  onToggle,
}: {
  home: string | null
  homeName: string
  servers: readonly ManagedSshServer[]
  needle: string
  granted: (id: string) => boolean
  picked: (id: string) => boolean
  onToggle: (server: ManagedSshServer) => void
}) {
  const { t } = useTranslation('bots')
  const openSsh = () => openHostSettingsItem(home, 'ssh-servers', 'servers')
  const note = (
    <p className="kbg-pop__note">
      {t('grants.sshFrom', { home: homeName })}{' '}
      <button type="button" className="kbg-pop__link" onClick={openSsh}>
        {t('grants.openSsh')}
      </button>
      {t('grants.sshProduction')}
    </p>
  )
  if (servers.length === 0) {
    return (
      <>
        <div className="kbg-pop__none">
          <p>{t('grants.noSsh', { home: homeName })}</p>
        </div>
        {note}
      </>
    )
  }
  const shown = servers.filter(
    (s) =>
      !needle ||
      s.alias.toLowerCase().includes(needle) ||
      s.host.toLowerCase().includes(needle) ||
      s.groups.some((g) => g.toLowerCase().includes(needle)),
  )
  return (
    <div className="kbg-group">
      {shown.length === 0 && <p className="kbg-pop__empty">{t('grants.noMatch')}</p>}
      {shown.map((server) => (
        <PickRow
          key={server.id}
          icon={ServerStack02Icon}
          name={server.alias}
          sub={
            (server.tier === 'production' ? `${t('grants.production')} · ` : '') +
            `${server.username}@${server.host}`
          }
          granted={granted(server.id)}
          checked={picked(server.id)}
          onToggle={() => onToggle(server)}
        />
      ))}
      {note}
    </div>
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
  const targetHostId = selectedHost?.hostId ?? null
  const targetName = selectedHost?.name ?? ''
  const platform = selectedHost?.platform ?? 'linux'
  const hasMultipleHosts = hosts.length > 1
  const canNativeBrowse = home === null && targetHostId === null && !isWeb
  const canRemoteBrowse =
    home === null &&
    targetHostId !== null &&
    Boolean(selectedHost?.online) &&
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
                  description: host.online
                    ? host.self && home === null
                      ? t('grants.thisComputer')
                      : platformName(host.platform)
                    : t('grants.offline'),
                  checked: host.hostId === targetHostId,
                  disabled: !host.online,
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
                <Button
                  size="sm"
                  variant="ghost"
                  type="button"
                  disabled={busy}
                  onClick={() => void browse()}
                >
                  {t('grants.folderBrowse')}
                </Button>
              )}
            </div>
          )}
          <form
            className="kbg-folder__form"
            onSubmit={(e) => {
              e.preventDefault()
              void check(path)
            }}
          >
            <input
              autoFocus
              value={path}
              spellCheck={false}
              disabled={selectedHost?.online === false}
              placeholder={t('grants.folderPath', { host: targetName })}
              aria-label={t('grants.folderPath', { host: targetName })}
              onChange={(e) => setPath(e.target.value)}
            />
            <Button
              size="sm"
              variant="secondary"
              type="submit"
              loading={busy}
              disabled={!path.trim() || selectedHost?.online === false}
            >
              {t('grants.folderAdd')}
            </Button>
          </form>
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
  return <div className="ui-sg-card kbg-card">{children}</div>
}
