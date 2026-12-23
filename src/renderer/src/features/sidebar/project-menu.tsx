import {
  Add01Icon,
  Archive01Icon,
  Archive02Icon,
  Clock01Icon,
  ComputerTerminal01Icon,
  Copy01Icon,
  Delete02Icon,
  Folder01Icon,
  FolderEditIcon,
  FolderMinusIcon,
  FolderTransferIcon,
  InboxDownloadIcon,
  PencilEdit02Icon,
  PinIcon,
  PinOffIcon,
  Settings02Icon,
  SquareArrowUpRightIcon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  PINNED_SESSION_SORT_MODES,
  type PinnedSessionSortMode,
  type Project,
  type ProjectGroup,
} from '@shared/agent-host'
import { ARCHIVED_NO_PROJECT_KEY } from '@shared/archived-filter'
import { PROJECT_FOLDER_CHANGE_SINCE } from '@shared/project-move'
import { PROJECT_SORT_MODES, type ProjectSortMode } from '@shared/project-sort'
import { newRoutineDraftKey } from '@shared/routine-new-draft'
import { newSession } from '@renderer/app/actions'
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { mapWslPathToWindows } from '@shared/wsl-path'
import { OpenInEditorMenu } from '@renderer/features/files/open-in-editor-menu'
import { useLocalWslDistroForHost } from '@renderer/features/files/wsl-local'
import { openHostSettingsItem } from '@renderer/features/settings/host-sections'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { MenuSlot } from '@renderer/features/slots/menu-slot'
import { copyWithToast } from '@renderer/lib/clipboard'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { fileManagerName, formatShortcut, isMac, isWeb } from '@renderer/lib/platform'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { cn } from '@renderer/lib/utils'
import { useTerminalAllowed } from '@renderer/stores/hosts'
import {
  canArchiveProject,
  canManageProjectGroups,
  hostProjectGroups,
  useProjectsStore,
} from '@renderer/stores/projects'
import { changeProjectFolder } from '@renderer/stores/project-folder'
import { clearNewRoutineDraft } from '@renderer/stores/routines'
import { openSessionImportDialog } from '@renderer/stores/session-import'
import { openRoutine } from '@renderer/stores/view'
import { windowHost } from '@renderer/stores/window-host'
import {
  hostChangesProjectFolder,
  hostImportsToNoProject,
  isNoProjectMenuItemDisabled,
  isProjectMenuItemDisabled,
  noProjectMenuGroups,
  openProjectTerminal,
  projectCopyPathText,
  projectMenuGroups,
  projectOpenWithItems,
  useProjectHostVersion,
  type NoProjectMenuItem,
  type ProjectMenuItem,
  type ProjectOpenWithItem,
} from './project-menu-model'
import { runSessionMenuAccelerator } from './session-menu-model'
import { MenuWhat } from './sidebar-menu-parts'

/** The keys that run an Open with item while its submenu is open. */
const OPEN_WITH_ACCELERATORS: Partial<Record<ProjectOpenWithItem, string>> = {
  showInFileManager: 'Alt+Mod+R',
  copyPath: 'Shift+Mod+C',
}

/**
 * A project's actions. A context menu is a Base UI menu, so the same items serve the project
 * row's context menu and its More button. Both local and remote projects share the same menu
 * structure, filtered by per-action capabilities and permissions: local-only file manager actions
 * stay local, folder-dependent actions disable while `missing` or `away`, and host-level actions
 * disable while `away`.
 */
export function ProjectMenuItems({
  project,
  away,
  finishedCount = 0,
  onSettings,
  onPin,
  onAssignGroup,
  onNewGroupForProject,
  onImport,
  onArchiveFinished,
  onArchive,
  onRemove,
}: {
  project: Project
  away: boolean
  finishedCount?: number
  /** Project settings: the project's name, icon, folders and MCP, with a way to its worktrees. */
  onSettings: () => void
  onPin: (pinned: boolean) => Promise<void>
  onAssignGroup?: (groupId: string | null) => void
  onNewGroupForProject?: () => void
  onImport: () => void
  onArchiveFinished?: () => void
  onArchive: () => void
  onRemove: () => void
}) {
  const { t } = useTranslation('sidebar')
  const hostId = hostOfPath(project.path)
  const local = hostId === null
  const wslDistro = useLocalWslDistroForHost(hostId)
  const localProjectPath = local
    ? project.path
    : wslDistro
      ? mapWslPathToWindows(hostPath(project.path), wslDistro)
      : null
  const terminal = useTerminalAllowed(project.path)
  const gone = project.missing
  // Only this computer's (and same-machine WSL 2 on Windows) folders open in its file manager.
  const revealable = !isWeb && localProjectPath !== null
  const pinned = project.pinnedAt != null
  const canChangeFolder = hostChangesProjectFolder(useProjectHostVersion(hostId))
  const allHostGroups = useProjectsStore((s) => s.projectGroups)
  const hostGroups = hostProjectGroups(allHostGroups, hostId)
  const canGroup =
    Boolean(onAssignGroup || onNewGroupForProject) && canManageProjectGroups(allHostGroups, hostId)

  const groups = projectMenuGroups({
    revealable,
    terminal,
    canPin: project.pinnedAt !== undefined,
    canGroup,
    finishedCount: onArchiveFinished ? finishedCount : 0,
    canArchive: canArchiveProject(project),
    gone,
    away,
  })

  const newSessionShortcut = useFormattedShortcut('newSession')
  const renderOpenWithItem = (item: ProjectOpenWithItem) => {
    const disabled = isProjectMenuItemDisabled(item, { gone, away })
    const accelerator = OPEN_WITH_ACCELERATORS[item]
    const keys = { 'data-accelerator': accelerator }
    const shortcut = accelerator && (
      <DropdownMenuShortcut>{formatShortcut(accelerator)}</DropdownMenuShortcut>
    )
    switch (item) {
      case 'openInTerminal':
        return (
          <DropdownMenuItem
            key={item}
            disabled={disabled}
            onClick={() => void openProjectTerminal(project.path)}
          >
            <MenuGlyph icon={ComputerTerminal01Icon} />
            {t('project.menu.openInTerminal')}
          </DropdownMenuItem>
        )
      case 'showInFileManager':
        return (
          <DropdownMenuItem
            key={item}
            {...keys}
            disabled={disabled}
            onClick={() => {
              if (localProjectPath) void window.kettu.shell.showItem(localProjectPath)
            }}
          >
            <MenuGlyph icon={Folder01Icon} />
            {t('project.menu.showIn', { name: fileManagerName() })}
            {shortcut}
          </DropdownMenuItem>
        )
      case 'copyPath':
        return (
          <DropdownMenuItem
            key={item}
            {...keys}
            disabled={disabled}
            onClick={() => copyWithToast(projectCopyPathText(project), t('project.copiedPath'))}
          >
            <MenuGlyph icon={Copy01Icon} />
            {t('project.menu.copyPath')}
            {shortcut}
          </DropdownMenuItem>
        )
      case 'openInEditor':
        return localProjectPath && !disabled ? (
          <OpenInEditorMenu key={item} path={localProjectPath} />
        ) : null
    }
  }
  const renderItem = (item: ProjectMenuItem) => {
    const disabled = isProjectMenuItemDisabled(item, { gone, away, canChangeFolder })
    switch (item) {
      case 'newSession':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={() => newSession(project.path)}>
            <MenuGlyph icon={PencilEdit02Icon} />
            {t('project.menu.newSession')}
            <DropdownMenuShortcut>{newSessionShortcut}</DropdownMenuShortcut>
          </DropdownMenuItem>
        )
      case 'newRoutine':
        return (
          <DropdownMenuItem
            key={item}
            disabled={disabled}
            onClick={() => {
              const current = windowHost()
              clearNewRoutineDraft(
                newRoutineDraftKey({
                  fixedHost: current.kind === 'one' ? current.hostId : undefined,
                  projectPath: project.path,
                }),
              )
              openRoutine(null, { projectPath: project.path })
            }}
          >
            <MenuGlyph icon={Clock01Icon} />
            {t('project.menu.newRoutine')}
          </DropdownMenuItem>
        )
      case 'pin':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={() => void onPin(!pinned)}>
            <MenuGlyph icon={pinned ? PinOffIcon : PinIcon} />
            {t(pinned ? 'project.menu.unpin' : 'project.menu.pin')}
          </DropdownMenuItem>
        )
      case 'group':
        return (
          <ProjectGroupSubMenu
            key={item}
            groups={hostGroups}
            currentGroupId={project.groupId ?? null}
            disabled={disabled}
            onAssign={(groupId) => onAssignGroup?.(groupId)}
            onCreateGroup={() => onNewGroupForProject?.()}
          />
        )
      case 'openWith':
        return (
          <DropdownMenuSub key={item}>
            <DropdownMenuSubTrigger disabled={disabled}>
              <MenuGlyph icon={SquareArrowUpRightIcon} />
              {t('project.menu.openWith')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent onKeyDown={(event) => runSessionMenuAccelerator(event, isMac)}>
              {projectOpenWithItems({ revealable, terminal }).map(renderOpenWithItem)}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )
      case 'importSessions':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={onImport}>
            <MenuGlyph icon={InboxDownloadIcon} />
            {t('project.importSessions')}
          </DropdownMenuItem>
        )
      case 'archiveFinished':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={onArchiveFinished}>
            <MenuGlyph icon={Archive01Icon} />
            {t('project.menu.archiveFinishedLabel')}
            <DropdownMenuShortcut className="tabular-nums">{finishedCount}</DropdownMenuShortcut>
          </DropdownMenuItem>
        )
      case 'showArchived':
        return (
          <DropdownMenuItem
            key={item}
            disabled={disabled}
            onClick={() =>
              openHostSettingsItem(hostId, 'archived', null, { projectFilter: project.path })
            }
          >
            <MenuGlyph icon={ViewIcon} />
            {t('project.menu.showArchived')}
          </DropdownMenuItem>
        )
      case 'settings':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={onSettings}>
            <MenuGlyph icon={Settings02Icon} />
            {t('project.menu.settings')}
          </DropdownMenuItem>
        )
      case 'changeFolder':
        return (
          <DropdownMenuItem
            key={item}
            disabled={disabled}
            data-reason={canChangeFolder ? undefined : ''}
            className={cn(!canChangeFolder && 'h-auto items-start py-1.5')}
            onClick={() => void changeProjectFolder(project)}
          >
            <MenuGlyph icon={FolderEditIcon} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{t('project.menu.changeFolder')}</span>
              {!canChangeFolder && (
                <span className="mt-0.5 text-caption leading-snug text-tertiary">
                  {t('project.folder.needsVersion', { version: PROJECT_FOLDER_CHANGE_SINCE })}
                </span>
              )}
            </span>
          </DropdownMenuItem>
        )
      case 'archive':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={onArchive}>
            <MenuGlyph icon={Archive02Icon} />
            {t('project.menu.archive')}
          </DropdownMenuItem>
        )
      case 'remove':
        return (
          <DropdownMenuItem key={item} variant="destructive" disabled={disabled} onClick={onRemove}>
            <MenuGlyph icon={Delete02Icon} />
            {t('project.menu.remove')}
          </DropdownMenuItem>
        )
    }
  }

  return (
    <>
      <MenuWhat name={project.name} hostId={hostId} />
      {groups.map((group, index) => (
        <DropdownMenuGroup key={group[0]}>
          {index === groups.length - 1 && (
            <MenuSlot
              place="project"
              hostId={hostId}
              subject={() => ({ kind: 'project', path: hostPath(project.path) })}
            />
          )}
          {index > 0 && <DropdownMenuSeparator />}
          {group.map(renderItem)}
        </DropdownMenuGroup>
      ))}
    </>
  )
}

/**
 * No project's actions: only what fits a group of scratch folders, which is no folder itself.
 * `pinned` is undefined on a host that cannot pin it.
 */
export function NoProjectMenuItems({
  hostId,
  pinned,
  finishedCount = 0,
  away,
  onPin,
  onArchiveFinished,
}: {
  hostId: string | null
  pinned: boolean | undefined
  finishedCount?: number
  away: boolean
  onPin: (pinned: boolean) => Promise<void>
  onArchiveFinished?: () => void
}) {
  const { t } = useTranslation('sidebar')
  const newSessionShortcut = useFormattedShortcut('newSession')
  const hostVersion = useProjectHostVersion(hostId)
  const groups = noProjectMenuGroups({
    local: hostId === null,
    canPin: pinned !== undefined,
    canImport: hostImportsToNoProject(hostVersion),
    finishedCount: onArchiveFinished ? finishedCount : 0,
    away,
  })

  const renderItem = (item: NoProjectMenuItem) => {
    const disabled = isNoProjectMenuItemDisabled(item, { away })
    switch (item) {
      case 'newSession':
        return (
          <DropdownMenuItem
            key={item}
            disabled={disabled}
            onClick={() => newSession(null, true, hostId)}
          >
            <MenuGlyph icon={PencilEdit02Icon} />
            {t('project.menu.newSession')}
            <DropdownMenuShortcut>{newSessionShortcut}</DropdownMenuShortcut>
          </DropdownMenuItem>
        )
      case 'pin':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={() => void onPin(!pinned)}>
            <MenuGlyph icon={pinned ? PinOffIcon : PinIcon} />
            {t(pinned ? 'project.menu.unpinNoProject' : 'project.menu.pinNoProject')}
          </DropdownMenuItem>
        )
      case 'importSessions':
        return (
          <DropdownMenuItem
            key={item}
            disabled={disabled}
            onClick={() => openSessionImportDialog({ noProject: true, hostId })}
          >
            <MenuGlyph icon={InboxDownloadIcon} />
            {t('project.importSessions')}
          </DropdownMenuItem>
        )
      case 'archiveFinished':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={onArchiveFinished}>
            <MenuGlyph icon={Archive01Icon} />
            {t('project.menu.archiveFinishedLabel')}
            <DropdownMenuShortcut className="tabular-nums">{finishedCount}</DropdownMenuShortcut>
          </DropdownMenuItem>
        )
      case 'showArchived':
        return (
          <DropdownMenuItem
            key={item}
            disabled={disabled}
            onClick={() =>
              openHostSettingsItem(hostId, 'archived', null, {
                projectFilter: ARCHIVED_NO_PROJECT_KEY,
              })
            }
          >
            <MenuGlyph icon={ViewIcon} />
            {t('project.menu.showArchived')}
          </DropdownMenuItem>
        )
    }
  }

  return (
    <>
      <MenuWhat name={t('project.noProject')} hostId={hostId} />
      {groups.map((group, index) => (
        <DropdownMenuGroup key={group[0]}>
          {index > 0 && <DropdownMenuSeparator />}
          {group.map(renderItem)}
        </DropdownMenuGroup>
      ))}
    </>
  )
}

/** Submenu for moving a project into an existing group, creating a new group, or ungrouping it. */
function ProjectGroupSubMenu({
  groups,
  currentGroupId,
  disabled,
  onAssign,
  onCreateGroup,
}: {
  groups: readonly ProjectGroup[]
  currentGroupId: string | null
  disabled: boolean
  onAssign: (groupId: string | null) => void
  onCreateGroup: () => void
}) {
  const { t } = useTranslation('sidebar')
  const inValidGroup =
    currentGroupId !== null && groups.some((group) => group.id === currentGroupId)
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={disabled}>
        <MenuGlyph icon={FolderTransferIcon} />
        {t('project.menu.moveToGroup')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {groups.length > 0 && (
          <>
            <DropdownMenuRadioGroup
              value={inValidGroup ? currentGroupId : ''}
              onValueChange={(next) => {
                if (next && next !== currentGroupId) onAssign(next)
              }}
            >
              {groups.map((group) => (
                <DropdownMenuRadioItem key={group.id} value={group.id}>
                  <span className="truncate">{group.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
          </>
        )}
        {inValidGroup && (
          <DropdownMenuItem onClick={() => onAssign(null)}>
            <MenuGlyph icon={FolderMinusIcon} />
            {t('project.menu.removeFromGroup')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={onCreateGroup}>
          <MenuGlyph icon={Add01Icon} />
          {t('project.menu.newGroup')}
        </DropdownMenuItem>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}

/** Direct single-level radio menu for choosing how the Pinned group sorts its sessions and tasks. */
export function PinnedSortMenuItems({
  value,
  onChange,
  label,
}: {
  value: PinnedSessionSortMode
  onChange: (next: PinnedSessionSortMode) => void
  /** The group's title, where the menu holds more than this choice. */
  label?: string
}) {
  const { t } = useTranslation('sidebar')
  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel>{label ?? t('project.menu.sortBy')}</DropdownMenuLabel>
      <DropdownMenuRadioGroup
        value={value}
        onValueChange={(next) => onChange(next as PinnedSessionSortMode)}
      >
        {PINNED_SESSION_SORT_MODES.map((mode) => (
          <DropdownMenuRadioItem key={mode} value={mode} closeOnClick>
            {t(`sort.${mode}`)}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </DropdownMenuGroup>
  )
}

/** Direct single-level radio menu for choosing how the sidebar sorts projects and No project. */
export function ProjectSortMenuItems({
  value,
  onChange,
}: {
  value: ProjectSortMode
  onChange: (next: ProjectSortMode) => void
}) {
  const { t } = useTranslation('sidebar')
  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel>{t('projectSort.label')}</DropdownMenuLabel>
      <DropdownMenuRadioGroup
        value={value}
        onValueChange={(next) => onChange(next as ProjectSortMode)}
      >
        {PROJECT_SORT_MODES.map((mode) => (
          <DropdownMenuRadioItem key={mode} value={mode} closeOnClick>
            {t(`projectSort.${mode}`)}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </DropdownMenuGroup>
  )
}
