// Open project on another host: a browser of that host's folders, which lists only folders and
// marks Git repositories, and a Windows host's drives above their roots. The chosen folder becomes
// a project on that host; nothing is copied here.

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import {
  AlertCircleIcon,
  ArrowRight01Icon,
  ArrowUp02Icon,
  Cancel01Icon,
  FolderAddIcon,
  HardDriveIcon,
  InformationCircleIcon,
  ReloadIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { normalizeFolderName, validateFolderName } from '@shared/folder-name'
import type { Platform } from '@shared/platform'
import type { PathCompletion } from '@shared/remote/host-admin'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@renderer/components/ui/empty'
import { Kbd } from '@renderer/components/ui/kbd'
import { Separator } from '@renderer/components/ui/separator'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { NO_PROJECT_ICON } from '@renderer/features/shell/no-project-icon'
import { ProjectFolderMark } from '@renderer/features/shell/project-icon'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { useHostHas } from '@renderer/lib/host-features'
import { onHost } from '@renderer/lib/host-paths'
import { formatShortcut, hostPlatform, isMac, isMod, isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { HostScopeContext, hostScope, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { noProjectKey, useProjectsStore } from '@renderer/stores/projects'
import { useWebHostStore } from '@renderer/stores/web-host'
import { homeStart, separator } from '@renderer/web/host-path'
import {
  crumbs,
  DRIVES,
  drivesOf,
  foldersOf,
  listing,
  parentOf,
  type HostFolder,
} from './host-folders'

type Read =
  | { folder: string; completion: PathCompletion }
  | { folder: string; drives: string[] }
  | { folder: string; error: string }

// The widths of the placeholder rows while a folder is read.
const SKELETON_WIDTHS = ['w-2/5', 'w-3/5', 'w-1/3', 'w-2/3', 'w-1/2', 'w-2/5', 'w-7/12']

export function HostFolderDialog({
  hostId,
  open,
  onOpenChange,
  onOpened,
  onNoProject,
  pickOnly = false,
  purpose = 'project',
  initialFolder,
}: {
  hostId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The project added on the host, or the picked folder when `pickOnly` is true. */
  onOpened: (projectPath: string) => void | Promise<void>
  /** Optional handler to start in the host's No project scratch workspace instead of picking a folder. */
  onNoProject?: () => void
  /** When true, returns the selected folder without registering it as a separate project. */
  pickOnly?: boolean
  /** `'attach'` uses temporary session-attachment copy and scope hints instead of project copy. */
  purpose?: 'project' | 'attach'
  /** Optional starting directory path on the remote host instead of the home folder. */
  initialFolder?: string
}) {
  // The dialog opens on the folder list, so the arrows work at once.
  const list = useRef<HTMLDivElement>(null)
  const [prevOpen, setPrevOpen] = useState(open)
  const [visit, setVisit] = useState(0)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) setVisit((v) => v + 1)
  }
  const canBrowse = hostId !== null || isWeb
  const scope = hostId !== null ? hostScope(hostId) : LOCAL_SCOPE
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* A zero minimum on the one column, so a long path never widens the dialog past its edge. */}
      <DialogContent
        initialFocus={list}
        className="@container grid-cols-[minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:max-w-[560px]"
      >
        {canBrowse && (
          <HostScopeContext.Provider value={scope}>
            <Browser
              key={`${hostId ?? 'web'}:${purpose}:${initialFolder ?? ''}:${visit}`}
              hostId={hostId}
              open={open}
              list={list}
              onOpened={onOpened}
              onNoProject={onNoProject}
              pickOnly={pickOnly}
              purpose={purpose}
              initialFolder={initialFolder}
            />
          </HostScopeContext.Provider>
        )}
      </DialogContent>
    </Dialog>
  )
}

function Browser({
  hostId,
  open,
  list,
  onOpened,
  onNoProject,
  pickOnly,
  purpose,
  initialFolder,
}: {
  hostId: string | null
  open: boolean
  list: RefObject<HTMLDivElement | null>
  onOpened: (path: string) => void | Promise<void>
  onNoProject?: () => void
  pickOnly: boolean
  purpose: 'project' | 'attach'
  initialFolder?: string
}) {
  const { t } = useTranslation(['session', 'common', 'composer'])
  const otherHost = useOtherHost(hostId)
  const webHost = useWebHostStore((s) => s.host)
  const activeHost = hostId !== null ? otherHost : isWeb ? webHost : null
  const platform = activeHost?.platform ?? (isWeb ? hostPlatform() : 'linux')
  const name = activeHost?.name?.trim() ?? ''
  const hostOffline = activeHost === null || isAway(activeHost.connection)
  const attaching = purpose === 'attach'
  // An older host lists no drives, so a drive's root stays the top, as before.
  const drives = useHostHas('drives') === true && platform === 'win32'
  // An older host without `paths.mkdir` hides the New folder action once its info arrives;
  // attaching an existing folder does not create directories on the remote host.
  const hasMkdir = useHostHas('mkdir')
  const hasFolderAttachments = useHostHas('folderAttachments')
  const supportsMkdir = !attaching && hasMkdir !== false
  const supportsFolderAttachments = !attaching || hasFolderAttachments !== false
  const listId = useId()
  // The home folder, as `~` until the host's answer says where it is.
  const [folder, setFolder] = useState(() => initialFolder || homeStart(platform))
  const [read, setRead] = useState<Read | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [selected, setSelected] = useState<string | null>(null)
  const [opening, setOpening] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const pendingScrollPath = useRef<string | null>(null)
  const trail = useRef<HTMLElement>(null)
  const newFolderInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open || hostOffline) return
    let live = true
    const reading: Promise<Read> =
      folder === DRIVES
        ? hostAt(hostId, 'paths.drives', undefined).then((roots) => ({ folder, drives: roots }))
        : hostAt(hostId, 'paths.complete', { path: listing(folder, platform) }).then(
            (completion) => ({ folder, completion }),
          )
    reading.then(
      (next) => live && setRead(next),
      (error: unknown) => live && setRead({ folder, error: errorMessage(error) }),
    )
    return () => {
      live = false
    }
  }, [hostId, folder, platform, attempt, open, hostOffline])

  const current = read && read.folder === folder ? read : null
  const completion = current && 'completion' in current ? current.completion : null
  const completionError = completion?.error ?? null
  // The drives are a place to go into, not a folder to open.
  const atDrives = folder === DRIVES
  const folders = useMemo(
    () =>
      completion
        ? foldersOf(completion, platform)
        : current && 'drives' in current
          ? drivesOf(current.drives)
          : [],
    [completion, current, platform],
  )
  const shownFolder = completion?.folder ?? folder
  const path = selected ?? (completion ? completion.folder : null)
  // A folder that cannot be read still has a parent to go back to.
  const parent = completion
    ? parentOf(completion.folder, platform, drives)
    : current
      ? parentOf(folder, platform, drives)
      : null
  const trailCrumbs = crumbs(shownFolder, platform, drives)
  const thisPc = t('newSession.hostFolders.thisPc')

  // A deep path keeps its end, the folder shown, in view.
  useEffect(() => {
    const nav = trail.current
    if (nav) nav.scrollLeft = nav.scrollWidth
  }, [shownFolder])

  // Auto-focus the inline folder-name input as soon as folder creation starts.
  useEffect(() => {
    if (!creatingFolder) return
    newFolderInput.current?.focus()
  }, [creatingFolder])

  // Scroll the newly created folder into view once the refreshed directory listing arrives.
  useEffect(() => {
    const target = pendingScrollPath.current
    if (!target) return
    const idx = folders.findIndex((f) => f.path === target)
    if (idx < 0) return
    document.getElementById(`${listId}-${idx}`)?.scrollIntoView({ block: 'nearest' })
    pendingScrollPath.current = null
  }, [folders, listId])

  const go = (next: string) => {
    setSelected(null)
    setFailed(null)
    setCreatingFolder(false)
    setNewFolderName('')
    setCreateError(null)
    setFolder(next)
    list.current?.focus()
  }

  const retry = () => {
    setRead(null)
    setAttempt((n) => n + 1)
  }

  const canCreateFolder =
    supportsMkdir &&
    !hostOffline &&
    !atDrives &&
    !!completion &&
    !completionError &&
    !opening &&
    !creating

  const startCreatingFolder = () => {
    if (!canCreateFolder) return
    if (creatingFolder) {
      newFolderInput.current?.focus()
      newFolderInput.current?.select()
      return
    }
    setCreatingFolder(true)
    setNewFolderName('')
    setCreateError(null)
    setFailed(null)
  }

  const cancelCreatingFolder = () => {
    if (creating) return
    setCreatingFolder(false)
    setNewFolderName('')
    setCreateError(null)
    list.current?.focus()
  }

  const submitCreateFolder = async () => {
    if (!completion || creating) return
    const trimmed = normalizeFolderName(newFolderName)
    const problem = validateFolderName(trimmed, platform)
    if (problem !== null) {
      setCreateError(t(`newSession.hostFolders.folderError.${problem}`))
      newFolderInput.current?.focus()
      return
    }
    setCreating(true)
    setCreateError(null)
    try {
      const created = await hostAt(hostId, 'paths.mkdir', {
        parent: completion.folder,
        name: trimmed,
      })
      setCreatingFolder(false)
      setNewFolderName('')
      setCreateError(null)
      setSelected(created.path)
      pendingScrollPath.current = created.path
      setAttempt((n) => n + 1)
      list.current?.focus()
    } catch (error) {
      setCreateError(errorMessage(error))
      requestAnimationFrame(() => newFolderInput.current?.focus())
    } finally {
      setCreating(false)
    }
  }

  const chooseNoProject = () => {
    if (!onNoProject || opening || creating) return
    if (useProjectsStore.getState().noProjects[noProjectKey(hostId)] === undefined) {
      void hostAt(hostId, 'projects.noProject', undefined)
        .then((noProjectState) => useProjectsStore.getState().setNoProject(hostId, noProjectState))
        .catch(() => {})
    }
    onNoProject()
  }

  const canOpen =
    !hostOffline &&
    supportsFolderAttachments &&
    !!path &&
    !opening &&
    !!completion &&
    !completionError &&
    !creatingFolder

  const openProject = async () => {
    if (!path || !canOpen) return
    setOpening(true)
    setFailed(null)
    try {
      if (pickOnly) {
        await onOpened(hostId !== null ? onHost(hostId, path) : path)
      } else {
        const project = await useProjectsStore
          .getState()
          .add(hostId !== null ? onHost(hostId, path) : path)
        await onOpened(project.path)
      }
      setOpening(false)
    } catch (error) {
      setFailed(errorMessage(error))
      setOpening(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = folders.findIndex((f) => f.path === selected)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (folders.length === 0) return
      const next =
        event.key === 'ArrowDown'
          ? Math.min(folders.length - 1, at + 1)
          : at < 0
            ? folders.length - 1
            : Math.max(0, at - 1)
      setSelected(folders[next]!.path)
      document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: 'nearest' })
    } else if (event.key === 'Enter' && selected && !event.metaKey && !event.ctrlKey) {
      event.preventDefault()
      go(selected)
    } else if (event.key === 'Backspace' && parent) {
      event.preventDefault()
      go(parent)
    }
  }

  // Mod+Enter anywhere in the dialog opens what Open would: the selected folder, else the one shown.
  const onDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' || !isMod(event) || event.altKey || event.shiftKey) return
    event.preventDefault()
    void openProject()
  }

  const activeIndex = folders.findIndex((f) => f.path === selected)
  const note = t('newSession.hostFolders.note', { host: name })
  const titleText = attaching
    ? name
      ? t('newSession.hostFolders.attachTitle', { host: name })
      : t('newSession.hostFolders.attachTitleUnnamed')
    : t('newSession.hostFolders.title', { host: name })
  const descriptionText = attaching
    ? name
      ? t('newSession.hostFolders.attachDescription', { host: name })
      : t('newSession.hostFolders.attachDescriptionUnnamed')
    : t('newSession.hostFolders.description', { host: name })
  const unsupportedReason =
    attaching && !supportsFolderAttachments
      ? name
        ? t('composer:attachments.remoteFolderUnsupported', { host: name })
        : t('composer:attachments.remoteFolderUnsupportedUnnamed')
      : null
  const footerError = failed ?? unsupportedReason
  return (
    <div className="contents" onKeyDown={onDialogKeyDown}>
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-48 bg-[radial-gradient(180px_100px_at_40px_36px,color-mix(in_srgb,var(--control-on)_13%,transparent),transparent)]"
      />
      <DialogHeader className="flex-row items-start gap-3.5 px-5 pt-5 pr-12 pb-4">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-(--shell-logo-bg) text-primary shadow-card">
          <HostIcon platform={platform} className="size-5" />
        </span>
        <div className="flex min-w-0 flex-col gap-1">
          <DialogTitle>{titleText}</DialogTitle>
          <DialogDescription>{descriptionText}</DialogDescription>
        </div>
      </DialogHeader>
      {attaching && (
        <div className="px-5 pb-3">
          <div className="flex items-center gap-2 rounded-xl bg-(--tray) px-3 py-2 text-hint text-secondary shadow-outline [--tray:var(--bg-subtle)] dark:[--tray:var(--bg-app)]">
            <Glyph icon={InformationCircleIcon} size={14} className="shrink-0 text-tertiary" />
            <span className="min-w-0 leading-snug">
              {t('newSession.hostFolders.attachScopeNotice')}
            </span>
          </div>
        </div>
      )}
      <div className="px-5 pb-4">
        <div className="flex h-9 items-center rounded-xl bg-card px-1 shadow-outline">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t('newSession.hostFolders.up')}
            disabled={!parent}
            onClick={() => parent && go(parent)}
          >
            <Glyph icon={ArrowUp02Icon} />
          </Button>
          <Separator orientation="vertical" className="mx-1.5 h-4 data-vertical:self-center" />
          <nav
            ref={trail}
            aria-label={t('newSession.hostFolders.location')}
            className="no-scrollbar flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto scroll-fade-x font-mono text-xs whitespace-nowrap text-tertiary"
          >
            {trailCrumbs.map((crumb, i, all) => {
              // This PC is a place, not a path; a root already ends with its separator.
              const place = crumb.path === DRIVES
              const label = place ? thisPc : crumb.name
              return i === all.length - 1 ? (
                <span
                  key={crumb.path}
                  aria-current="location"
                  className={cn('shrink-0 px-1.5 font-medium text-primary', place && 'font-sans')}
                >
                  {label}
                </span>
              ) : (
                <span key={crumb.path} className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => go(crumb.path)}
                    className={cn(
                      'rounded-md px-1.5 py-0.5 outline-none hover:bg-hover hover:text-primary focus-ring',
                      place && 'font-sans',
                    )}
                  >
                    {label}
                  </button>
                  {!place && !crumb.name.endsWith(separator(platform)) && (
                    <span aria-hidden>{separator(platform)}</span>
                  )}
                </span>
              )
            })}
          </nav>
          {supportsMkdir && (
            <>
              <Separator orientation="vertical" className="mx-1.5 h-4 data-vertical:self-center" />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={!canCreateFolder}
                onClick={startCreatingFolder}
                className="h-7 shrink-0 gap-1 rounded-lg px-2 text-xs text-secondary hover:text-primary"
              >
                <Glyph icon={FolderAddIcon} size={14} />
                <span>{t('newSession.hostFolders.newFolder')}</span>
              </Button>
            </>
          )}
        </div>
      </div>
      <div className="flex h-7 items-center justify-between gap-3 px-6 text-hint text-tertiary">
        <span className="inline-flex items-center gap-1.5">
          {atDrives ? t('newSession.hostFolders.drives') : t('newSession.hostFolders.folders')}
          {!hostOffline && current && !('error' in current) && !completionError && (
            <span className="tabular-nums">{folders.length}</span>
          )}
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={note}
                  className="grid size-4 place-items-center rounded-full outline-none hover:text-primary focus-ring"
                />
              }
            >
              <Glyph icon={InformationCircleIcon} size={13} />
            </TooltipTrigger>
            <TooltipContent>{note}</TooltipContent>
          </Tooltip>
        </span>
        {folders.length > 0 && (
          <span className="hidden items-center gap-3.5 @md:inline-flex">
            <span className="inline-flex items-center gap-1.5">
              <Kbd>↵</Kbd>
              {t('newSession.hostFolders.goIn')}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Kbd>⌫</Kbd>
              {t('newSession.hostFolders.goUp')}
            </span>
          </span>
        )}
      </div>
      <div
        ref={list}
        role="listbox"
        tabIndex={0}
        aria-label={
          atDrives
            ? t('newSession.hostFolders.drives')
            : t('newSession.hostFolders.list', {
                folder: trailCrumbs.at(-1)?.name ?? shownFolder,
              })
        }
        aria-activedescendant={activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
        aria-busy={!current || opening}
        onKeyDown={onKeyDown}
        className={cn(
          'relative mx-5 h-68 overflow-y-auto overscroll-contain rounded-xl bg-(--tray) p-1 shadow-sunk outline-none [--tray:var(--bg-subtle)] focus-ring dark:[--tray:var(--bg-app)]',
          opening && 'pointer-events-none opacity-60',
        )}
      >
        {hostOffline ? (
          <Empty className="h-full border-0 p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon" className="text-danger">
                <Glyph icon={AlertCircleIcon} />
              </EmptyMedia>
              <EmptyTitle className="text-control">
                {name
                  ? t('newSession.hostFolders.hostOfflineTitle', { host: name })
                  : t('newSession.hostFolders.hostOfflineTitleUnnamed')}
              </EmptyTitle>
              <EmptyDescription>{t('newSession.hostFolders.hostOfflineHint')}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : !current ? (
          SKELETON_WIDTHS.map((width, i) => (
            <div key={i} className="flex h-9 items-center gap-2.5 px-2.5">
              <Skeleton className="size-6.5 rounded-md bg-selected" />
              <Skeleton className={cn('h-2.5 rounded-full bg-selected', width)} />
            </div>
          ))
        ) : 'error' in current ? (
          <Empty className="h-full border-0 p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon" className="text-danger">
                <Glyph icon={AlertCircleIcon} />
              </EmptyMedia>
              <EmptyTitle className="text-control">{current.error}</EmptyTitle>
              {!atDrives && (
                <EmptyDescription>{t('newSession.hostFolders.errorHint')}</EmptyDescription>
              )}
            </EmptyHeader>
            <EmptyContent>
              <div className="flex items-center gap-2">
                {parent && (
                  <Button variant="outline" size="dialog" onClick={() => go(parent)}>
                    <Glyph icon={ArrowUp02Icon} data-icon="inline-start" />
                    {t('newSession.hostFolders.goUp')}
                  </Button>
                )}
                <Button variant="outline" size="dialog" onClick={retry}>
                  <Glyph icon={ReloadIcon} data-icon="inline-start" />
                  {t('newSession.hostFolders.retry')}
                </Button>
              </div>
            </EmptyContent>
          </Empty>
        ) : completionError ? (
          <Empty className="h-full border-0 p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon" className="text-danger">
                <Glyph icon={AlertCircleIcon} />
              </EmptyMedia>
              <EmptyTitle className="text-control">
                {completionError === 'denied'
                  ? t('newSession.hostFolders.permissionDenied')
                  : completionError === 'missing'
                    ? t('newSession.hostFolders.folderMissing')
                    : t('newSession.hostFolders.folderUnreadable')}
              </EmptyTitle>
              <EmptyDescription>
                {completionError === 'denied'
                  ? t('newSession.hostFolders.permissionDeniedHint')
                  : t('newSession.hostFolders.errorHint')}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <div className="flex items-center gap-2">
                {parent && (
                  <Button variant="outline" size="dialog" onClick={() => go(parent)}>
                    <Glyph icon={ArrowUp02Icon} data-icon="inline-start" />
                    {t('newSession.hostFolders.goUp')}
                  </Button>
                )}
                <Button variant="outline" size="dialog" onClick={retry}>
                  <Glyph icon={ReloadIcon} data-icon="inline-start" />
                  {t('newSession.hostFolders.retry')}
                </Button>
              </div>
            </EmptyContent>
          </Empty>
        ) : folders.length === 0 && atDrives ? (
          <Empty className="h-full border-0 p-6">
            <EmptyHeader>
              <EmptyTitle className="text-control">
                {t('newSession.hostFolders.noDrives')}
              </EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : folders.length === 0 && !creatingFolder ? (
          <Empty className="h-full border-0 p-6">
            <EmptyHeader>
              <EmptyMedia className="size-14 [&_svg]:size-full!">
                <ProjectFolderMark size={56} />
              </EmptyMedia>
              <EmptyTitle className="text-control">{t('newSession.hostFolders.empty')}</EmptyTitle>
              <EmptyDescription>
                {attaching
                  ? t('newSession.hostFolders.attachEmptyHint')
                  : t('newSession.hostFolders.emptyHint')}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            {creatingFolder && completion && !atDrives && (
              <div className="mb-1 rounded-lg bg-raised px-2.5 py-1.5 shadow-raised">
                <div className="flex items-center gap-2">
                  <span className="size-6.5 shrink-0 [&_svg]:size-full!">
                    <ProjectFolderMark size={26} />
                  </span>
                  <input
                    ref={newFolderInput}
                    type="text"
                    value={newFolderName}
                    disabled={creating}
                    placeholder={t('newSession.hostFolders.newFolderPlaceholder')}
                    aria-label={t('newSession.hostFolders.newFolderLabel')}
                    aria-invalid={createError !== null || undefined}
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    onChange={(event) => {
                      setNewFolderName(event.target.value)
                      if (createError) setCreateError(null)
                    }}
                    onKeyDown={(event) => {
                      event.stopPropagation()
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        cancelCreatingFolder()
                      } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                        event.preventDefault()
                        void submitCreateFolder()
                      }
                    }}
                    className="h-7 min-w-0 flex-1 rounded-md bg-card px-2 text-ui text-primary shadow-outline outline-none placeholder:text-tertiary focus-ring disabled:opacity-60"
                  />
                  <Button
                    type="button"
                    size="icon-sm"
                    disabled={creating}
                    aria-label={t('newSession.hostFolders.createFolder')}
                    onClick={() => void submitCreateFolder()}
                  >
                    {creating ? <Spinner /> : <Glyph icon={Tick02Icon} size={14} />}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={creating}
                    aria-label={t('newSession.hostFolders.cancelNewFolder')}
                    onClick={cancelCreatingFolder}
                  >
                    <Glyph icon={Cancel01Icon} size={14} />
                  </Button>
                </div>
                {createError && (
                  <p
                    role="alert"
                    className="mt-1.5 flex items-center gap-1.5 pl-8.5 text-xs text-danger"
                  >
                    <Glyph icon={AlertCircleIcon} size={13} className="shrink-0" />
                    <span className="min-w-0 break-words">{createError}</span>
                  </p>
                )}
              </div>
            )}
            {folders.length > 0 && <GlideHighlight className="bg-raised shadow-raised" />}
            {folders.map((entry, i) => (
              <FolderRow
                key={entry.path}
                id={`${listId}-${i}`}
                entry={entry}
                drive={atDrives}
                selected={entry.path === selected}
                onSelect={() => setSelected(entry.path)}
                onEnter={() => go(entry.path)}
              />
            ))}
          </>
        )}
      </div>
      {onNoProject && !pickOnly && (
        <div className="px-5 pt-3">
          <button
            type="button"
            disabled={opening || creating}
            onClick={chooseNoProject}
            className="group flex w-full items-center gap-2.5 rounded-xl bg-(--tray) px-3 py-2 text-left shadow-outline outline-none transition-colors hover:bg-hover focus-ring disabled:pointer-events-none disabled:opacity-50 [--tray:var(--bg-subtle)] dark:[--tray:var(--bg-app)]"
          >
            <span className="grid size-6.5 shrink-0 place-items-center rounded-md bg-card text-secondary shadow-outline">
              <Glyph icon={NO_PROJECT_ICON} size={15} />
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-ui font-medium text-primary">
                {t('newSession.noProject')}
              </span>
              <span className="truncate text-hint text-tertiary">
                {t('newSession.hostFolders.noProjectHint', { host: name })}
              </span>
            </span>
            <Glyph
              icon={ArrowRight01Icon}
              size={13}
              className="shrink-0 text-tertiary transition-transform group-hover:translate-x-0.5 group-hover:text-primary"
            />
          </button>
        </div>
      )}
      <DialogFooter className="flex-row items-center justify-between gap-3 px-5 pt-4 pb-5 sm:justify-between">
        {footerError ? (
          <p role="alert" className="flex min-w-0 items-center gap-1.5 text-xs text-danger">
            <Glyph icon={AlertCircleIcon} size={14} className="shrink-0" />
            <span className="truncate" title={footerError}>
              {footerError}
            </span>
          </p>
        ) : (
          <Target
            path={atDrives ? thisPc : (path ?? shownFolder)}
            platform={platform}
            label={
              attaching ? t('newSession.hostFolders.attaches') : t('newSession.hostFolders.opens')
            }
            dim={hostOffline || atDrives || !path || !!completionError}
            place={atDrives}
            repo={Boolean(
              !atDrives && selected && folders.find((item) => item.path === selected)?.repo,
            )}
          />
        )}
        <div className="flex shrink-0 gap-1.5">
          <DialogClose render={<Button variant="outline" size="dialog" />}>
            {t('common:actions.cancel')}
          </DialogClose>
          <Button
            size="dialog"
            disabled={!canOpen}
            aria-keyshortcuts={isMac ? 'Meta+Enter' : 'Control+Enter'}
            onClick={() => void openProject()}
          >
            {opening && <Spinner data-icon="inline-start" />}
            {attaching ? t('newSession.hostFolders.attach') : t('newSession.hostFolders.open')}
            <Kbd className="h-4.5 min-w-4.5 rounded-sm bg-[color-mix(in_srgb,var(--primary-foreground)_14%,transparent)] px-1 text-key text-[color-mix(in_srgb,var(--primary-foreground)_70%,transparent)] shadow-none">
              {formatShortcut('Mod+Enter')}
            </Kbd>
          </Button>
        </div>
      </DialogFooter>
    </div>
  )
}

/**
 * What Open will open: the folder's own name in ink, the path above it quiet and cut at its start;
 * a `place`, This PC, is no path and takes the interface face.
 */
function Target({
  path,
  platform,
  label,
  dim,
  place = false,
  repo = false,
}: {
  path: string
  platform: Platform
  label: string
  dim: boolean
  place?: boolean
  repo?: boolean
}) {
  const sep = separator(platform)
  const cut = path.lastIndexOf(sep, path.length - 2) + 1
  const head = path.slice(0, cut)
  const tail = path.slice(cut)
  return (
    <div
      className={cn('flex min-w-0 items-center gap-2 text-hint text-tertiary', dim && 'opacity-50')}
    >
      <span className="hidden shrink-0 @md:inline">{label}</span>
      <code
        className={cn(
          'inline-flex h-7 min-w-0 items-center gap-1.5 rounded-lg bg-(--tray) pr-2.5 pl-1.5 font-mono text-xs shadow-sunk [--tray:var(--bg-subtle)] dark:[--tray:var(--bg-app)]',
          place && 'font-sans',
        )}
      >
        <span className="size-4.5 shrink-0 [&_svg]:size-full!">
          <ProjectFolderMark size={18} repo={repo} />
        </span>
        <span className="min-w-0 truncate text-left [direction:rtl]">
          <bdo dir="ltr">
            {head}
            <b className="font-medium text-primary">{tail}</b>
          </bdo>
        </span>
      </code>
    </div>
  )
}

function FolderRow({
  id,
  entry,
  drive,
  selected,
  onSelect,
  onEnter,
}: {
  id: string
  entry: HostFolder
  /** A drive of a Windows host, at This PC. */
  drive: boolean
  selected: boolean
  onSelect: () => void
  onEnter: () => void
}) {
  const { t } = useTranslation('session')
  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      // The list's glide highlight draws on the row marked so.
      data-highlighted={selected ? '' : undefined}
      onClick={onSelect}
      onDoubleClick={onEnter}
      className="group/row relative flex h-9 cursor-default items-center gap-2.5 rounded-lg px-2.5 text-ui select-none not-data-highlighted:hover:bg-hover"
    >
      <span
        className={cn(
          'relative size-6.5 shrink-0',
          drive ? 'grid place-items-center text-secondary' : '[&_svg]:size-full!',
        )}
      >
        {drive ? (
          <Glyph icon={HardDriveIcon} size={20} />
        ) : (
          <ProjectFolderMark
            size={26}
            repo={entry.repo}
            label={entry.repo ? t('newSession.hostFolders.repo') : undefined}
          />
        )}
      </span>
      <span className="min-w-0 flex-1 truncate">{entry.name}</span>
      {entry.repo && (
        <span className="shrink-0 text-small text-tertiary opacity-0 group-hover/row:opacity-100 group-data-highlighted/row:opacity-100">
          {t('newSession.hostFolders.repo')}
        </span>
      )}
      <Glyph
        icon={ArrowRight01Icon}
        size={13}
        className="shrink-0 text-tertiary opacity-0 group-hover/row:opacity-100 group-data-highlighted/row:opacity-100"
      />
    </div>
  )
}
