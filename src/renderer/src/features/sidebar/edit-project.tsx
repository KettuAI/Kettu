import { useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import {
  Cancel01Icon,
  Folder01Icon,
  FolderAddIcon,
  GitBranchIcon,
  PlusSignIcon,
  RefreshIcon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Project, ProjectIcon } from '@shared/agent-host'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@renderer/components/ui/input-group'
import { Spinner } from '@renderer/components/ui/spinner'
import { HostFolderDialog } from '@renderer/features/session/new-session/host-folder-dialog'
import { Glyph } from '@renderer/features/shell/glyph'
import { ProjectFolderMark } from '@renderer/features/shell/project-icon'
import { basename } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { loadProjectRepositories, useGitStore } from '@renderer/stores/git'
import {
  compactDisplayPath,
  isProjectRepository,
  needsRepositorySummaries,
  normalizeRepoPathKey,
} from '@renderer/stores/project-repos'
import { isFolderMissing, projectFolders, useProjectsStore } from '@renderer/stores/projects'
import { carryActiveNewSessionDraftToProject } from '@renderer/features/session/new-session/draft-transfer'
import { chooseNewSessionProject, useViewStore } from '@renderer/stores/view'
import { openWorktreeSettings } from '@renderer/features/worktrees/worktree-settings-model'
import {
  availableSuggestedFolders,
  buildProjectUpdatePatch,
  ignoreRepositoryPath,
  projectsSharing,
  removeSecondaryFolder,
  restoreRepositoryPath,
  validateAdditionalFolder,
  visibleDiscoveredRepositories,
  type FolderValidationError,
} from './edit-project-model'
import { EditProjectMcpSection } from './edit-project-mcp'
import { useProjectWorktreeSettings } from './project-menu-model'
import { ProjectIconPicker } from './project-icon-picker'

/**
 * Project settings: a sidebar project's display name, icon, discovered repositories, added source
 * folders, `.code-workspace` external folder suggestions and MCP in one dialog, and the way to its
 * worktree settings.
 */
export function EditProjectDialog({
  project,
  open,
  onOpenChange,
  onRequestRemove,
}: {
  project: Project
  open: boolean
  onOpenChange: (open: boolean) => void
  onRequestRemove: (project: Project) => void
}) {
  // Worktree settings open once this dialog has closed, so its focus return cannot take theirs.
  const afterClose = useRef<(() => void) | null>(null)
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(next) => {
        if (next) return
        const run = afterClose.current
        afterClose.current = null
        run?.()
      }}
    >
      <DialogContent showCloseButton={false} className="flex flex-col overflow-hidden">
        {open && (
          <EditProjectForm
            key={project.path}
            project={project}
            onClose={() => onOpenChange(false)}
            onOpenWorktreeSettings={(target) => {
              afterClose.current = () => openWorktreeSettings(target)
              onOpenChange(false)
            }}
            onRequestRemove={() => {
              onOpenChange(false)
              onRequestRemove(project)
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function EditProjectForm({
  project,
  onClose,
  onOpenWorktreeSettings,
  onRequestRemove,
}: {
  project: Project
  onClose: () => void
  onOpenWorktreeSettings: (project: Project) => void
  onRequestRemove: () => void
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const id = useId()
  const allProjects = useProjectsStore((s) => s.projects)
  // Follow live project updates (e.g. after Rescan) without resetting local form drafts.
  const liveProject = useMemo(
    () => allProjects.find((p) => p.path === project.path) ?? project,
    [allProjects, project],
  )
  const summaries = useGitStore((s) => s.repositories[project.path])
  const statusMap = useGitStore((s) => s.status)
  const hostId = hostOfPath(project.path)
  const local = hostId === null
  const worktreeSettings = useProjectWorktreeSettings(liveProject)
  const defaultName = basename(hostPath(project.path))
  const [opened] = useState(project)
  const [name, setName] = useState(project.name)
  const [icon, setIcon] = useState<ProjectIcon | null>(() => project.icon ?? null)
  const [folders, setFolders] = useState<string[]>(() => projectFolders(project))
  const [ignored, setIgnored] = useState<string[]>(() => [...(project.ignoreRepositories ?? [])])
  const [typingPath, setTypingPath] = useState(false)
  const [pathDraft, setPathDraft] = useState('')
  const [browsing, setBrowsing] = useState(false)
  const [rescanning, setRescanning] = useState(false)
  const [mcpRefreshNonce, setMcpRefreshNonce] = useState(0)
  const [folderError, setFolderError] = useState<string | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const branchByPath = useMemo(() => {
    const map = new Map<string, string>()
    for (const [keyPath, status] of Object.entries(statusMap)) {
      const branch = status.repo
        ? (status.head.branch ??
          (status.head.detached ? (status.head.oid?.slice(0, 7) ?? null) : null))
        : null
      if (branch) map.set(normalizeRepoPathKey(keyPath), branch)
    }
    if (summaries) {
      for (const summary of summaries) {
        const key = normalizeRepoPathKey(summary.root)
        if (!map.has(key) && summary.branch) map.set(key, summary.branch)
      }
    }
    return map
  }, [statusMap, summaries])

  const repoMetaByPath = useMemo(() => {
    const map = new Map<string, { git: boolean; missing?: true }>()
    for (const repo of liveProject.repositories ?? []) {
      map.set(normalizeRepoPathKey(repo.path), { git: repo.git, missing: repo.missing })
    }
    return map
  }, [liveProject.repositories])

  const discovered = useMemo(
    () => visibleDiscoveredRepositories(liveProject, ignored),
    [liveProject, ignored],
  )
  const addedFolders = useMemo(
    () => folders.filter((folder) => folder !== project.path),
    [folders, project.path],
  )
  const suggestions = useMemo(
    () => availableSuggestedFolders(liveProject, folders),
    [liveProject, folders],
  )

  const formatValidationError = (error: FolderValidationError): string => {
    switch (error.kind) {
      case 'empty':
        return t('project.edit.errorEmptyPath')
      case 'notAbsolute':
        return t('project.edit.errorNotAbsolute')
      case 'duplicate':
        return t('project.edit.errorDuplicate')
    }
  }

  const appendFolder = (raw: string): boolean => {
    const check = validateAdditionalFolder(raw, liveProject, folders)
    if (!check.ok) {
      setFolderError(formatValidationError(check.error))
      return false
    }
    setFolders((list) => [...list, check.path])
    setFolderError(null)
    setSubmitError(null)
    return true
  }

  const pickFolder = async () => {
    setFolderError(null)
    if (!local) {
      setBrowsing(true)
      return
    }
    if (isWeb) {
      setTypingPath(true)
      return
    }
    try {
      const picked = await window.kettu.dialogs.openProject()
      if (picked) appendFolder(picked)
    } catch (error) {
      setFolderError(errorMessage(error))
    }
  }

  const addTypedPath = () => {
    if (appendFolder(pathDraft)) {
      setPathDraft('')
      setTypingPath(false)
    }
  }

  const removeFolder = (target: string) => {
    setFolders((list) => removeSecondaryFolder(list, project.path, target))
    setFolderError(null)
    setSubmitError(null)
  }

  const ignoreRepo = (relativePath: string) => {
    setIgnored((list) => ignoreRepositoryPath(list, relativePath, project.path))
    setSubmitError(null)
  }

  const restoreRepo = (relativePath: string) => {
    setIgnored((list) => restoreRepositoryPath(list, relativePath, project.path))
    setSubmitError(null)
  }

  const rescan = async () => {
    if (rescanning || saving) return
    setRescanning(true)
    setSubmitError(null)
    try {
      const rescanned = await useProjectsStore.getState().rescan(project.path)
      setMcpRefreshNonce((n) => n + 1)
      if (needsRepositorySummaries(rescanned)) {
        void loadProjectRepositories(project.path, { force: true }).catch(() => {})
      }
    } catch (error) {
      setSubmitError(errorMessage(error))
    } finally {
      setRescanning(false)
    }
  }

  const save = async () => {
    if (saving) return
    setSaving(true)
    setSubmitError(null)
    try {
      const patch = buildProjectUpdatePatch(opened, {
        name,
        folders,
        icon,
        ignoreRepositories: ignored,
      })
      const updated = await useProjectsStore.getState().update(project.path, patch)
      if (needsRepositorySummaries(updated)) {
        void loadProjectRepositories(updated.path, { force: true }).catch(() => {})
      }
      // If New session currently targets a secondary folder that was just removed, fall back
      // to the project's primary folder so the composer stays pointing at this project.
      const kept = new Set(projectFolders(updated))
      const previous = projectFolders(project)
      const removed = previous.filter((folder) => !kept.has(folder))
      const selected = useViewStore.getState().projectPath
      if (selected && removed.includes(selected)) {
        carryActiveNewSessionDraftToProject(updated.path)
        chooseNewSessionProject(updated.path)
      }
      onClose()
    } catch (error) {
      setSubmitError(errorMessage(error))
    } finally {
      setSaving(false)
    }
  }

  const onPathKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      addTypedPath()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setTypingPath(false)
      setPathDraft('')
      setFolderError(null)
    }
  }

  const primaryDisplayPath = hostPath(project.path)
  const primaryLabel = basename(primaryDisplayPath)
  const primaryMissing = isFolderMissing(liveProject, project.path)
  const primaryBranch = branchByPath.get(normalizeRepoPathKey(project.path)) ?? null
  const primaryMeta = repoMetaByPath.get(normalizeRepoPathKey(project.path))
  const primaryPlain = primaryMeta !== undefined && !primaryMeta.git
  const primarySubtitle = primaryBranch
    ? `${primaryDisplayPath} · ${primaryBranch}`
    : primaryPlain
      ? `${primaryDisplayPath} · ${t('project.edit.plainFolder')}`
      : primaryDisplayPath

  return (
    <>
      <form
        className="contents"
        onSubmit={(event: FormEvent) => {
          event.preventDefault()
          void save()
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('project.edit.title')}</DialogTitle>
        </DialogHeader>

        <div
          data-slot="edit-project-body"
          className="-mx-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-1"
        >
          <label htmlFor={`${id}-name`} className="mb-1.5 text-control font-medium text-primary">
            {t('project.edit.nameLabel')}
          </label>
          <InputGroup className="h-9.5 rounded-[10px]">
            <InputGroupAddon className="self-stretch cursor-default p-0 has-[>button]:ml-0">
              <ProjectIconPicker
                value={icon}
                projectPath={project.path}
                repo={isProjectRepository(project)}
                disabled={saving}
                onChange={(next) => {
                  setIcon(next)
                  setSubmitError(null)
                }}
              />
            </InputGroupAddon>
            <InputGroupInput
              id={`${id}-name`}
              value={name}
              autoFocus
              disabled={saving}
              placeholder={defaultName}
              spellCheck={false}
              autoComplete="off"
              className="pl-2.5 text-control"
              onChange={(event) => {
                setName(event.target.value)
                setSubmitError(null)
              }}
            />
          </InputGroup>
          <p className="mt-1.5 text-small leading-normal wrap-anywhere text-tertiary">
            {t('project.edit.nameHint', { name: defaultName })}
          </p>

          <div className="mt-4.5 mb-1.5 flex items-center justify-between gap-2">
            <span className="text-control font-medium text-primary">
              {t('project.edit.foldersLabel')}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={saving || rescanning}
                onClick={() => void rescan()}
                className="h-6 gap-1 px-2 text-small text-secondary hover:text-primary"
              >
                {rescanning ? (
                  <Spinner className="size-3" />
                ) : (
                  <Glyph icon={RefreshIcon} size={12} />
                )}
                {rescanning ? t('project.edit.rescanning') : t('project.edit.rescan')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={saving}
                onClick={() => void pickFolder()}
                className="h-6 gap-1 px-2 text-small"
              >
                <Glyph icon={PlusSignIcon} size={12} />
                {t('project.edit.addFolder')}
              </Button>
            </div>
          </div>

          <div className="overflow-hidden rounded-[10px] border border-border bg-card">
            <ul className="max-h-60 divide-y divide-border/70 overflow-y-auto">
              <li
                key={project.path}
                className="flex items-center gap-2.5 px-3 py-2.5"
                data-source-folder={project.path}
              >
                <span className="shrink-0 text-secondary">
                  <ProjectFolderMark repo={Boolean(primaryMeta?.git)} size={18} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-control font-medium text-primary">
                      {primaryLabel}
                    </span>
                    <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[calc(10.5px*var(--ui-scale))] font-medium text-tertiary">
                      {t('project.edit.primary')}
                    </span>
                    {primaryMissing && (
                      <span className="shrink-0 text-[calc(11px*var(--ui-scale))] font-medium text-danger">
                        {t('project.missing')}
                      </span>
                    )}
                  </div>
                  <p
                    className="truncate font-mono text-[calc(11.5px*var(--ui-scale))] leading-snug text-tertiary"
                    title={primaryDisplayPath}
                  >
                    {primarySubtitle}
                  </p>
                </div>
              </li>

              {discovered.map(({ repo, relativePath }) => {
                const branch = branchByPath.get(normalizeRepoPathKey(repo.path)) ?? null
                const subtitle = branch ? `${relativePath} · ${branch}` : relativePath
                return (
                  <li
                    key={repo.path}
                    className="flex items-center gap-2.5 px-3 py-2.5"
                    data-discovered-repo={relativePath}
                  >
                    <span className="shrink-0 text-secondary">
                      <Glyph icon={GitBranchIcon} size={15} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-control font-medium text-primary">
                          {repo.name}
                        </span>
                        <span className="shrink-0 rounded-full bg-control-on-tint px-1.5 py-0.5 text-[calc(10.5px*var(--ui-scale))] font-medium text-control-on">
                          {t('project.edit.discovered')}
                        </span>
                      </div>
                      <p
                        className="truncate font-mono text-[calc(11.5px*var(--ui-scale))] leading-snug text-tertiary"
                        title={hostPath(repo.path)}
                      >
                        {subtitle}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={saving}
                      aria-label={t('project.edit.ignoreRepository', { name: repo.name })}
                      onClick={() => ignoreRepo(relativePath)}
                      className="h-6 shrink-0 px-2 text-small text-secondary hover:text-primary"
                    >
                      {t('project.edit.ignore')}
                    </Button>
                  </li>
                )
              })}

              {addedFolders.map((folder) => {
                const displayPath = hostPath(folder)
                const label = basename(displayPath)
                const missing = isFolderMissing(liveProject, folder)
                const meta = repoMetaByPath.get(normalizeRepoPathKey(folder))
                const branch = branchByPath.get(normalizeRepoPathKey(folder)) ?? null
                const compact = compactDisplayPath(folder)
                const shared = projectsSharing(folder, project, allProjects)
                const sharedNote = shared[0]?.own
                  ? t('project.edit.isProject')
                  : shared.length > 0
                    ? t('project.edit.alsoIn', { name: shared[0]!.project.name })
                    : null
                const subtitle = [compact, branch].filter(Boolean).join(' · ')
                return (
                  <li
                    key={folder}
                    className="flex items-center gap-2.5 px-3 py-2.5"
                    data-source-folder={folder}
                  >
                    <span className="shrink-0 text-secondary">
                      <Glyph icon={meta?.git ? GitBranchIcon : Folder01Icon} size={15} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-control font-medium text-primary">
                          {label}
                        </span>
                        <span className="shrink-0 rounded-full bg-warning-tint px-1.5 py-0.5 text-[calc(10.5px*var(--ui-scale))] font-medium text-warning">
                          {t('project.edit.addedFolder')}
                        </span>
                        {sharedNote && (
                          <span className="min-w-0 truncate text-small text-tertiary">
                            {sharedNote}
                          </span>
                        )}
                        {missing && (
                          <span className="shrink-0 text-[calc(11px*var(--ui-scale))] font-medium text-danger">
                            {t('project.missing')}
                          </span>
                        )}
                      </div>
                      <p
                        className="truncate font-mono text-[calc(11.5px*var(--ui-scale))] leading-snug text-tertiary"
                        title={displayPath}
                      >
                        {subtitle}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={saving}
                      aria-label={t('project.edit.removeFolder', { name: label })}
                      onClick={() => removeFolder(folder)}
                      className="shrink-0 text-tertiary hover:text-primary"
                    >
                      <Glyph icon={Cancel01Icon} size={14} />
                    </Button>
                  </li>
                )
              })}

              {ignored.map((relativePath) => {
                const label = basename(relativePath)
                return (
                  <li
                    key={`ignored:${relativePath}`}
                    className="flex items-center gap-2.5 bg-subtle/40 px-3 py-2"
                    data-ignored-repo={relativePath}
                  >
                    <span className="shrink-0 text-disabled">
                      <Glyph icon={GitBranchIcon} size={15} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-control font-medium text-tertiary line-through">
                          {label}
                        </span>
                        <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[calc(10.5px*var(--ui-scale))] font-medium text-tertiary">
                          {t('project.edit.ignored')}
                        </span>
                      </div>
                      <p
                        className="truncate font-mono text-[calc(11.5px*var(--ui-scale))] leading-snug text-disabled"
                        title={relativePath}
                      >
                        {relativePath}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={saving}
                      aria-label={t('project.edit.restoreRepository', { name: label })}
                      onClick={() => restoreRepo(relativePath)}
                      className="h-6 shrink-0 gap-1 px-2 text-small text-secondary hover:text-primary"
                    >
                      <Glyph icon={Undo02Icon} size={12} />
                      {t('project.edit.restore')}
                    </Button>
                  </li>
                )
              })}
            </ul>

            <div className="border-t border-border/70">
              {typingPath ? (
                <div className="flex items-center gap-1.5 px-2.5 py-2">
                  <Input
                    value={pathDraft}
                    autoFocus
                    disabled={saving}
                    placeholder={t('project.edit.pathPlaceholder')}
                    aria-label={t('project.edit.enterPath')}
                    spellCheck={false}
                    autoComplete="off"
                    className="h-7.5 min-w-0 flex-1 font-mono text-code"
                    onChange={(event) => {
                      setPathDraft(event.target.value)
                      setFolderError(null)
                    }}
                    onKeyDown={onPathKeyDown}
                  />
                  <Button
                    type="button"
                    size="xs"
                    disabled={saving || pathDraft.trim() === ''}
                    onClick={addTypedPath}
                  >
                    {t('project.edit.add')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={saving}
                    aria-label={t('common:actions.cancel')}
                    onClick={() => {
                      setTypingPath(false)
                      setPathDraft('')
                      setFolderError(null)
                    }}
                  >
                    <Glyph icon={Cancel01Icon} size={13} />
                  </Button>
                </div>
              ) : (
                <div className="flex items-center">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void pickFolder()}
                    className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2.5 text-left text-control text-secondary transition-colors hover:bg-muted/60 hover:text-primary disabled:pointer-events-none disabled:opacity-50"
                  >
                    <Glyph icon={FolderAddIcon} size={15} className="shrink-0" />
                    <span className="truncate">{t('project.edit.addFolder')}</span>
                  </button>
                  {local && !isWeb && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => {
                        setFolderError(null)
                        setTypingPath(true)
                      }}
                      className="shrink-0 border-l border-border/70 px-3 py-2.5 text-small text-tertiary transition-colors hover:bg-muted/60 hover:text-primary disabled:pointer-events-none disabled:opacity-50"
                    >
                      {t('project.edit.enterPath')}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          <p className="mt-1.5 text-small leading-normal text-tertiary">
            {t('project.edit.foldersHint')}
          </p>

          {suggestions.length > 0 && (
            <div className="mt-3.5" data-slot="workspace-suggestions">
              <div className="mb-1 flex items-baseline justify-between gap-2">
                <span className="text-small font-medium text-secondary">
                  {t('project.edit.workspaceSuggestions')}
                </span>
              </div>
              <div className="overflow-hidden rounded-[10px] border border-border bg-subtle/40">
                <ul className="max-h-36 divide-y divide-border/70 overflow-y-auto">
                  {suggestions.map((item) => {
                    const displayPath = hostPath(item.path)
                    return (
                      <li
                        key={item.path}
                        className="flex items-center gap-2.5 px-3 py-2"
                        data-suggested-folder={item.path}
                      >
                        <span className="shrink-0 text-tertiary">
                          <Glyph icon={FolderAddIcon} size={14} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <span className="block truncate text-control font-medium text-primary">
                            {item.name}
                          </span>
                          <p
                            className="truncate font-mono text-[calc(11px*var(--ui-scale))] leading-snug text-tertiary"
                            title={displayPath}
                          >
                            {compactDisplayPath(item.path)}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={saving}
                          aria-label={t('project.edit.addSuggested', { name: item.name })}
                          onClick={() => appendFolder(item.path)}
                          className="h-6 shrink-0 px-2 text-small"
                        >
                          {t('project.edit.add')}
                        </Button>
                      </li>
                    )
                  })}
                </ul>
              </div>
              <p className="mt-1 text-small leading-normal text-tertiary">
                {t('project.edit.workspaceSuggestionsHint')}
              </p>
            </div>
          )}

          <EditProjectMcpSection
            project={liveProject}
            disabled={saving}
            refreshNonce={mcpRefreshNonce}
            onClose={onClose}
          />

          {worktreeSettings && (
            <div className="mt-4.5" data-slot="edit-project-worktrees">
              <div className="mb-1.5 text-control font-medium text-primary">
                {t('project.edit.worktreesLabel')}
              </div>
              <div className="flex items-center gap-2.5 rounded-[10px] border border-border bg-card px-3 py-2.5">
                <span className="shrink-0 text-tertiary">
                  <Glyph icon={GitBranchIcon} size={14} />
                </span>
                <p className="min-w-0 flex-1 text-small leading-normal text-tertiary">
                  {t('project.edit.worktreesHint')}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={saving || liveProject.missing}
                  onClick={() => onOpenWorktreeSettings(liveProject)}
                  className="h-6 shrink-0 px-2 text-small"
                >
                  {t('project.edit.worktreeSettings')}
                </Button>
              </div>
            </div>
          )}

          {(folderError || submitError) && (
            <p role="alert" className="mt-2 text-small leading-normal wrap-anywhere text-danger">
              {folderError ?? submitError}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="md"
            disabled={saving}
            onClick={onRequestRemove}
            className="sm:mr-auto"
          >
            {t('project.edit.removeProject')}
          </Button>
          <DialogClose render={<Button type="button" variant="outline" size="md" />}>
            {t('common:actions.cancel')}
          </DialogClose>
          <Button type="submit" size="md" disabled={saving}>
            {saving && <Spinner data-icon="inline-start" />}
            {t('project.edit.save')}
          </Button>
        </DialogFooter>
      </form>

      {!local && (
        <HostFolderDialog
          hostId={hostId}
          open={browsing}
          onOpenChange={setBrowsing}
          pickOnly
          onOpened={(openedPath) => {
            setBrowsing(false)
            appendFolder(openedPath)
          }}
        />
      )}
    </>
  )
}
