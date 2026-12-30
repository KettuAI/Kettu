// Full-filesystem browser modal for any paired remote host (or the local host), powered by `fs.*` RPCs
// and built-in streaming download / archive / upload transfers.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react'
import {
  ArrowReloadHorizontalIcon,
  ArrowUp01Icon,
  Copy01Icon,
  Delete02Icon,
  Download01Icon,
  EyeIcon,
  File01Icon,
  FileUploadIcon,
  FloppyDiskIcon,
  Folder01Icon,
  FolderAddIcon,
  FolderOpenIcon,
  PencilEdit02Icon,
  ViewOffIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  createHostBrowserDeleteRunner,
  createHostFileBrowserState,
  createHostFilePreviewState,
  getHostFileSaveTarget,
  hostFileBrowserReducer,
  hostFilePreviewReducer,
  isHostFilePreviewDirty,
  isHostPathWithin,
  resolveHostBrowserCloseAttempt,
  resolveHostInlineInputKeyDown,
  resolveHostPathDraftInput,
  resolveHostRenameName,
  shouldReloadHostBrowserDir,
  type HostBrowserDeleteTarget,
  type HostFilePreviewAction,
  type HostFsEntry,
} from '@shared/files'
import type { Platform } from '@shared/platform'
import { mapWslPathToWindows } from '@shared/wsl-path'
import { onAppEvent } from '@renderer/app/events'
import { useLocalWslDistroForHost } from '@renderer/features/files/wsl-local'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { UnsavedDot } from '@renderer/components/unsaved-prompt'
import { copyOrTell } from '@renderer/lib/clipboard'
import { glideRef } from '@renderer/lib/row-glide'
import { errorCode, errorMessage, hostAt } from '@renderer/lib/host'
import { hostPlatform, isMod, isWeb } from '@renderer/lib/platform'
import { selectFileRenameText } from '@renderer/lib/rename-selection'
import { isShortcutRecordingActive } from '@renderer/lib/shortcuts'
import { useOtherHost } from '@renderer/stores/hosts'
import { formatStorageBytes } from '@renderer/stores/remote-data-services'
import { downloadHostArchive, downloadHostFile, uploadHostFiles } from '@renderer/stores/transfers'
import {
  getUnsavedGuardSnapshot,
  guardSettingsNavigation,
  useUnsavedGuard,
} from '@renderer/stores/unsaved-guard'
import { useWebHostStore } from '@renderer/stores/web-host'

const attachRootsGlide = glideRef({
  // Only gaps and padding lie between the folders, so the fill waits there.
  resolve: (target) => target.closest('button') ?? undefined,
  ownsFill: (row) => row.matches('[aria-current]'),
})

const attachEntriesGlide = glideRef({
  resolve: (target) => target.closest('[data-host-entry]'),
  ownsFill: (row) => row.matches('[data-active]'),
})

function joinHostPath(dir: string, name: string, sep: '/' | '\\'): string {
  if (!dir) return name
  const endsWithSep = dir.endsWith('/') || dir.endsWith('\\')
  return endsWithSep ? `${dir}${name}` : `${dir}${sep}${name}`
}

function isEntryDir(entry: HostFsEntry): boolean {
  return entry.kind === 'dir' || (entry.kind === 'symlink' && entry.targetKind === 'dir')
}

function isComposingKeyboardEvent(event: Event | undefined): boolean {
  if (!event) return false
  const keyEvent = event as Partial<KeyboardEvent>
  return Boolean(keyEvent.isComposing || keyEvent.keyCode === 229)
}

export function HostFileBrowserDialog({
  open,
  onOpenChange,
  hostId,
  hostName,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** `null` for the local host (or Web's connected host). */
  hostId: string | null
  hostName: string
}) {
  const { t } = useTranslation(['files', 'common'])
  const otherHost = useOtherHost(hostId)
  const wslDistro = useLocalWslDistroForHost(hostId)
  const webHost = useWebHostStore((s) => s.host)
  const webHostId = webHost?.id ?? 'web'
  const transferHostId = hostId ?? (isWeb ? webHostId : null)
  const canDownload = transferHostId !== null
  const canUpload = !isWeb && hostId !== null

  const [browserState, dispatchBrowser] = useReducer(
    hostFileBrowserReducer,
    hostId,
    createHostFileBrowserState,
  )
  const isSameHost = browserState.hostId === hostId
  const browser = isSameHost ? browserState : createHostFileBrowserState(hostId, open)
  const { sep, roots, currentPath, pathDraft, parentPath, entries, truncated, loading, error } =
    browser
  const targetPlatform: Platform =
    hostId !== null
      ? (otherHost?.platform ?? (sep === '\\' ? 'win32' : 'linux'))
      : isWeb
        ? (webHost?.platform ?? (sep === '\\' ? 'win32' : hostPlatform()))
        : hostPlatform()
  const [showHidden, setShowHidden] = useState(false)
  const [filter, setFilter] = useState('')

  const [previewState, dispatchPreview] = useReducer(
    hostFilePreviewReducer,
    hostId,
    createHostFilePreviewState,
  )
  const {
    selected,
    preview,
    loading: previewLoading,
    error: previewError,
    draftText,
    saving,
  } = previewState
  const previewStateRef = useRef(previewState)
  const previewSeqRef = useRef(0)
  const selectedPathRef = useRef<string | null>(null)
  const dirSeqRef = useRef(0)
  const openRef = useRef(open)
  const hostIdRef = useRef(hostId)
  const targetPlatformRef = useRef<Platform>(targetPlatform)
  const currentPathRef = useRef('')
  const showHiddenRef = useRef(showHidden)
  const creatingFolderRef = useRef(false)
  const renamingPathRef = useRef<string | null>(null)
  const selectedRenamePathRef = useRef<string | null>(null)
  const handledInlineEscapeRef = useRef<Event | null>(null)

  useLayoutEffect(() => {
    previewStateRef.current = previewState
  }, [previewState])

  useLayoutEffect(() => {
    openRef.current = open
    hostIdRef.current = hostId
    targetPlatformRef.current = targetPlatform
  }, [open, hostId, targetPlatform])

  const dispatchPreviewSynced = useCallback((action: HostFilePreviewAction) => {
    const next = hostFilePreviewReducer(previewStateRef.current, action)
    previewStateRef.current = next
    dispatchPreview(action)
    return next
  }, [])

  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [renamingPath, setRenamingPath] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const cancelCreatingFolder = useCallback(() => {
    creatingFolderRef.current = false
    setCreatingFolder(false)
    setNewFolderName('')
  }, [])
  const cancelRenaming = useCallback(() => {
    renamingPathRef.current = null
    selectedRenamePathRef.current = null
    setRenamingPath(null)
    setRenameDraft('')
  }, [])
  useEffect(() => {
    if (renamingPath === null) selectedRenamePathRef.current = null
  }, [renamingPath])
  const [permanentDelete, setPermanentDelete] = useState<HostBrowserDeleteTarget | null>(null)
  const [shownPermanentDelete, setShownPermanentDelete] = useState<HostBrowserDeleteTarget | null>(
    null,
  )
  if (permanentDelete && permanentDelete !== shownPermanentDelete) {
    setShownPermanentDelete(permanentDelete)
  }
  const permanentDeleteRef = useRef<HostBrowserDeleteTarget | null>(null)
  useLayoutEffect(() => {
    permanentDeleteRef.current = permanentDelete
  }, [permanentDelete])

  useEffect(() => {
    showHiddenRef.current = showHidden
  }, [showHidden])

  const loadDir = useCallback(
    async (targetPath: string, includeHidden: boolean) => {
      const seq = ++dirSeqRef.current
      dispatchBrowser({ type: 'dirStart', hostId })
      try {
        const res = await hostAt(hostId, 'fs.listDir', {
          path: targetPath,
          includeHidden,
          limit: 2000,
        })
        if (dirSeqRef.current !== seq || hostIdRef.current !== hostId) return
        currentPathRef.current = res.path
        dispatchBrowser({
          type: 'dirLoaded',
          hostId,
          path: res.path,
          parent: res.parent,
          entries: res.entries,
          truncated: res.truncated,
        })
      } catch (err) {
        if (dirSeqRef.current !== seq || hostIdRef.current !== hostId) return
        dispatchBrowser({ type: 'fail', hostId, error: errorMessage(err) })
      }
    },
    [hostId],
  )

  useEffect(() => {
    openRef.current = open
    hostIdRef.current = hostId
    currentPathRef.current = ''
    creatingFolderRef.current = false
    renamingPathRef.current = null
    handledInlineEscapeRef.current = null
    const previewSeq = ++previewSeqRef.current
    selectedPathRef.current = null
    dirSeqRef.current += 1
    if (!open) {
      previewStateRef.current = hostFilePreviewReducer(previewStateRef.current, {
        type: 'clear',
        seq: previewSeq,
        hostId,
      })
      void Promise.resolve().then(() => {
        if (previewSeqRef.current !== previewSeq) return
        dispatchBrowser({ type: 'reset', hostId, loading: false })
        dispatchPreviewSynced({ type: 'clear', seq: previewSeq, hostId })
        setFilter('')
        creatingFolderRef.current = false
        setCreatingFolder(false)
        setNewFolderName('')
        renamingPathRef.current = null
        setRenamingPath(null)
        setRenameDraft('')
        setPermanentDelete(null)
      })
      return
    }
    let active = true
    previewStateRef.current = hostFilePreviewReducer(previewStateRef.current, {
      type: 'clear',
      seq: previewSeq,
      hostId,
    })
    void Promise.resolve()
      .then(async () => {
        if (!active) return
        dispatchBrowser({ type: 'reset', hostId, loading: true })
        if (previewSeqRef.current === previewSeq) {
          dispatchPreviewSynced({ type: 'clear', seq: previewSeq, hostId })
        }
        setFilter('')
        creatingFolderRef.current = false
        setCreatingFolder(false)
        setNewFolderName('')
        renamingPathRef.current = null
        setRenamingPath(null)
        setRenameDraft('')
        setPermanentDelete(null)
        const res = await hostAt(hostId, 'fs.roots', undefined)
        if (!active) return
        dispatchBrowser({ type: 'rootsLoaded', hostId, sep: res.sep, roots: res.roots })
        await loadDir(res.home, showHiddenRef.current)
      })
      .catch((err: unknown) => {
        if (!active) return
        dispatchBrowser({ type: 'fail', hostId, error: errorMessage(err) })
      })
    return () => {
      active = false
      previewSeqRef.current += 1
      selectedPathRef.current = null
      dirSeqRef.current += 1
      currentPathRef.current = ''
      creatingFolderRef.current = false
      renamingPathRef.current = null
      handledInlineEscapeRef.current = null
    }
    // Load roots on open or host switch; showHidden toggles reload currentPath below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, hostId])

  const openFilePreview = useCallback(
    async (entry: HostFsEntry) => {
      const seq = ++previewSeqRef.current
      selectedPathRef.current = entry.path
      dispatchPreviewSynced({ type: 'startRead', seq, hostId, entry })
      try {
        const content = await hostAt(hostId, 'fs.read', { path: entry.path })
        if (previewSeqRef.current !== seq) return
        dispatchPreviewSynced({ type: 'finishRead', seq, hostId, path: entry.path, content })
      } catch (err) {
        if (previewSeqRef.current !== seq) return
        dispatchPreviewSynced({
          type: 'failRead',
          seq,
          hostId,
          path: entry.path,
          error: errorMessage(err),
        })
      }
    },
    [dispatchPreviewSynced, hostId],
  )

  const handleSaveText = useCallback(async (): Promise<boolean> => {
    const target = getHostFileSaveTarget(previewStateRef.current, hostIdRef.current)
    if (!target || previewSeqRef.current !== target.seq) return false
    dispatchPreviewSynced({
      type: 'startSave',
      seq: target.seq,
      hostId: target.hostId,
      path: target.path,
    })
    try {
      const written = await hostAt(target.hostId, 'fs.write', {
        path: target.path,
        text: target.text,
        version: target.version,
      })
      let stillDirty = false
      if (previewSeqRef.current === target.seq) {
        const next = dispatchPreviewSynced({
          type: 'finishSave',
          seq: target.seq,
          hostId: target.hostId,
          path: target.path,
          savedText: target.text,
          version: written.version,
        })
        stillDirty = isHostFilePreviewDirty(next)
      }
      toast(t('hostBrowser.saved'))
      return !stillDirty
    } catch (err) {
      if (previewSeqRef.current === target.seq) {
        dispatchPreviewSynced({
          type: 'failSave',
          seq: target.seq,
          hostId: target.hostId,
          path: target.path,
        })
      }
      toast(t('preview.saveFailed', { message: errorMessage(err) }))
      return false
    }
  }, [dispatchPreviewSynced, t])

  const handleCreateFolder = async () => {
    const name = newFolderName.trim()
    const targetHostId = hostId
    const targetDir = currentPathRef.current || currentPath
    const targetSep = sep
    if (!name || !targetDir) return
    try {
      await hostAt(targetHostId, 'fs.mkdir', { path: joinHostPath(targetDir, name, targetSep) })
      if (
        !shouldReloadHostBrowserDir(
          { open: openRef.current, hostId: hostIdRef.current, currentPath: currentPathRef.current },
          { hostId: targetHostId, dir: targetDir },
        )
      ) {
        return
      }
      cancelCreatingFolder()
      await loadDir(targetDir, showHiddenRef.current)
    } catch (err) {
      toast(errorMessage(err))
    }
  }

  const handleRenameSubmit = async (entry: HostFsEntry) => {
    if (renamingPathRef.current !== entry.path) return
    renamingPathRef.current = null
    setRenamingPath(null)
    const nextName = resolveHostRenameName(renameDraft, entry.name)
    const targetHostId = hostId
    const targetDir = currentPathRef.current || currentPath
    const targetSep = sep
    const renamePlatform = targetPlatformRef.current
    if (!nextName || !targetDir) return
    const nextPath = joinHostPath(targetDir, nextName, targetSep)
    try {
      await hostAt(targetHostId, 'fs.rename', {
        from: entry.path,
        to: nextPath,
      })
      if (
        hostIdRef.current === targetHostId &&
        selectedPathRef.current &&
        isHostPathWithin(selectedPathRef.current, entry.path, renamePlatform)
      ) {
        const wasLoading = previewStateRef.current.loading
        const next = dispatchPreviewSynced({
          type: 'remapPath',
          seq: ++previewSeqRef.current,
          hostId: targetHostId,
          from: entry.path,
          to: nextPath,
          platform: renamePlatform,
        })
        selectedPathRef.current = next.selected?.path ?? null
        if (wasLoading && next.selected) {
          void openFilePreview(next.selected)
        }
      }
      if (
        shouldReloadHostBrowserDir(
          { open: openRef.current, hostId: hostIdRef.current, currentPath: currentPathRef.current },
          { hostId: targetHostId, dir: targetDir },
        )
      ) {
        await loadDir(targetDir, showHiddenRef.current)
      }
    } catch (err) {
      toast(errorMessage(err))
    }
  }

  const loadDirRef = useRef(loadDir)
  const tRef = useRef(t)
  useLayoutEffect(() => {
    loadDirRef.current = loadDir
    tRef.current = t
  }, [loadDir, t])

  const deleteRunnerRef = useRef<ReturnType<typeof createHostBrowserDeleteRunner> | null>(null)
  deleteRunnerRef.current ??= createHostBrowserDeleteRunner({
    deletePath: (targetHostId, path, permanently) =>
      hostAt(
        targetHostId,
        'fs.delete',
        permanently ? { paths: [path], permanently: true } : { paths: [path] },
      ),
    errorCodeOf: errorCode,
    getContext: () => ({
      open: openRef.current,
      hostId: hostIdRef.current,
      currentPath: currentPathRef.current,
    }),
    onDeleted: async (target, permanently) => {
      if (!permanently) {
        toast(
          tRef.current('hostBrowser.movedToTrash', {
            name: target.entry.name,
            host: target.hostName,
          }),
          undefined,
          { icon: Delete02Icon },
        )
      }
      if (
        hostIdRef.current === target.hostId &&
        selectedPathRef.current &&
        isHostPathWithin(selectedPathRef.current, target.entry.path, targetPlatformRef.current)
      ) {
        const next = dispatchPreviewSynced({
          type: 'clearIfPath',
          seq: ++previewSeqRef.current,
          hostId: target.hostId,
          path: target.entry.path,
          platform: targetPlatformRef.current,
        })
        selectedPathRef.current = next.selected?.path ?? null
      }
      if (
        shouldReloadHostBrowserDir(
          { open: openRef.current, hostId: hostIdRef.current, currentPath: currentPathRef.current },
          { hostId: target.hostId, dir: target.dir },
        )
      ) {
        await loadDirRef.current(target.dir, showHiddenRef.current)
      }
    },
    onNeedPermanentConfirm: (target) => {
      setPermanentDelete(target)
    },
    onError: (err) => {
      toast(errorMessage(err))
    },
  })

  const handleDelete = (entry: HostFsEntry) => {
    const target = {
      hostId,
      hostName,
      dir: currentPathRef.current || currentPath,
      entry,
    }
    const run = () => {
      void deleteRunnerRef.current?.trash(target)
    }
    if (
      selectedPathRef.current &&
      isHostPathWithin(selectedPathRef.current, entry.path, targetPlatformRef.current) &&
      isLiveDirty()
    ) {
      guardSettingsNavigation(run)
      return
    }
    run()
  }

  const handleConfirmPermanentDelete = async () => {
    const target = permanentDelete
    setPermanentDelete(null)
    if (!target) return
    await deleteRunnerRef.current?.deletePermanently(target)
  }

  const filteredEntries = useMemo(() => {
    const q = filter.trim().toLowerCase()
    const list = q ? entries.filter((item) => item.name.toLowerCase().includes(q)) : entries
    return [...list].sort((a, b) => {
      const aDir = isEntryDir(a)
      const bDir = isEntryDir(b)
      if (aDir !== bDir) return aDir ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    })
  }, [entries, filter])

  const isDirty = isHostFilePreviewDirty(previewState)
  const isLiveDirty = useCallback(
    () => openRef.current && isHostFilePreviewDirty(previewStateRef.current),
    [],
  )

  useUnsavedGuard({
    scope: 'settings',
    dirty: open && isDirty,
    isDirty: isLiveDirty,
    name: selected?.name ?? hostName,
    onSave: handleSaveText,
  })

  const requestClose = useCallback(() => {
    if (getUnsavedGuardSnapshot().pending !== null || permanentDeleteRef.current !== null) return
    if (!isLiveDirty()) {
      onOpenChange(false)
      return
    }
    guardSettingsNavigation(() => onOpenChange(false))
  }, [isLiveDirty, onOpenChange])

  const handleOpenChange = useCallback(
    (
      next: boolean,
      details?: {
        reason?: string
        event?: Event
        cancel?: () => void
      },
    ) => {
      if (next) {
        onOpenChange(true)
        return
      }
      // Keep this dialog open while a nested confirmation dialog sits on top, or when an Escape
      // key press cancels an active inline rename / new-folder edit first.
      const action = resolveHostBrowserCloseAttempt({
        reason: details?.reason,
        isEscapeComposing:
          details?.reason === 'escape-key' && isComposingKeyboardEvent(details.event),
        escapeAlreadyHandled:
          details?.reason === 'escape-key' &&
          details.event !== undefined &&
          details.event === handledInlineEscapeRef.current,
        hasNestedDialog:
          getUnsavedGuardSnapshot().pending !== null || permanentDeleteRef.current !== null,
        renaming: renamingPathRef.current !== null,
        creatingFolder: creatingFolderRef.current,
        dirty: isLiveDirty(),
      })
      if (action === 'close') {
        onOpenChange(false)
        return
      }
      details?.cancel?.()
      if (action === 'cancel-rename') {
        cancelRenaming()
      } else if (action === 'cancel-new-folder') {
        cancelCreatingFolder()
      } else if (action === 'guard-unsaved') {
        guardSettingsNavigation(() => onOpenChange(false))
      }
    },
    [cancelCreatingFolder, cancelRenaming, isLiveDirty, onOpenChange],
  )

  const handleSelectFile = useCallback(
    (entry: HostFsEntry) => {
      if (selectedPathRef.current === entry.path) return
      if (!isLiveDirty()) {
        void openFilePreview(entry)
        return
      }
      guardSettingsNavigation(() => {
        void openFilePreview(entry)
      })
    },
    [isLiveDirty, openFilePreview],
  )

  useEffect(() => {
    if (!open) return
    return onAppEvent((event) => {
      if (event.kind === 'close-host-file-browser') requestClose()
    })
  }, [open, requestClose])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (
        isShortcutRecordingActive() ||
        getUnsavedGuardSnapshot().pending !== null ||
        permanentDeleteRef.current !== null
      ) {
        return
      }
      if (isMod(event) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
        event.preventDefault()
        if (isLiveDirty()) void handleSaveText()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, isLiveDirty, handleSaveText])

  return (
    <>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent
          size="viewer"
          showCloseButton
          data-host-file-browser=""
          className="flex h-[82vh] max-h-[min(820px*var(--ui-scale),var(--dialog-room))] flex-col overflow-hidden"
        >
          <DialogHeader className="shrink-0">
            <DialogTitle>{t('hostBrowser.title', { host: hostName })}</DialogTitle>
          </DialogHeader>

          {/* Top navigation and toolbar */}
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-2 text-xs text-foreground transition-colors hover:bg-muted disabled:opacity-40"
              disabled={!parentPath || loading}
              title={t('hostBrowser.up')}
              aria-label={t('hostBrowser.up')}
              onClick={() => {
                if (parentPath) void loadDir(parentPath, showHidden)
              }}
            >
              <HugeiconsIcon icon={ArrowUp01Icon} size={14} strokeWidth={1.9} aria-hidden />
            </button>
            <input
              type="text"
              value={pathDraft}
              aria-label={t('hostBrowser.pathLabel')}
              className="h-8 min-w-48 flex-1 rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary"
              onChange={(event) =>
                dispatchBrowser({ type: 'setPathDraft', pathDraft: event.target.value })
              }
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'Enter') {
                  const nextPath = resolveHostPathDraftInput(pathDraft, currentPath)
                  if (nextPath) {
                    event.preventDefault()
                    void loadDir(nextPath, showHidden)
                  }
                }
              }}
            />
            <button
              type="button"
              className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-2 text-xs text-foreground transition-colors hover:bg-muted"
              title={t('hostBrowser.refresh')}
              aria-label={t('hostBrowser.refresh')}
              onClick={() => {
                if (currentPath) void loadDir(currentPath, showHidden)
              }}
            >
              <HugeiconsIcon
                icon={ArrowReloadHorizontalIcon}
                size={14}
                strokeWidth={1.9}
                aria-hidden
              />
            </button>
            <button
              type="button"
              className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-2 text-xs text-foreground transition-colors hover:bg-muted"
              title={showHidden ? t('hostBrowser.hideHidden') : t('hostBrowser.showHidden')}
              aria-label={showHidden ? t('hostBrowser.hideHidden') : t('hostBrowser.showHidden')}
              onClick={() => {
                const next = !showHidden
                setShowHidden(next)
                if (currentPath) void loadDir(currentPath, next)
              }}
            >
              <HugeiconsIcon
                icon={showHidden ? EyeIcon : ViewOffIcon}
                size={14}
                strokeWidth={1.9}
                aria-hidden
              />
            </button>
            <button
              type="button"
              className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-2.5 text-xs text-foreground transition-colors hover:bg-muted"
              onClick={() => {
                if (creatingFolderRef.current) {
                  cancelCreatingFolder()
                } else {
                  creatingFolderRef.current = true
                  setCreatingFolder(true)
                  setNewFolderName('')
                }
              }}
            >
              <HugeiconsIcon icon={FolderAddIcon} size={14} strokeWidth={1.9} aria-hidden />
              <span>{t('tree.newFolder')}</span>
            </button>
            {canUpload && currentPath && (
              <button
                type="button"
                className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-2.5 text-xs text-foreground transition-colors hover:bg-muted"
                onClick={() => {
                  if (!hostId || !currentPath) return
                  const targetHostId = hostId
                  const targetDir = currentPathRef.current || currentPath
                  void uploadHostFiles(targetHostId, targetDir).then((res) => {
                    if (
                      res &&
                      shouldReloadHostBrowserDir(
                        {
                          open: openRef.current,
                          hostId: hostIdRef.current,
                          currentPath: currentPathRef.current,
                        },
                        { hostId: targetHostId, dir: targetDir },
                      )
                    ) {
                      void loadDir(targetDir, showHiddenRef.current)
                    }
                  })
                }}
              >
                <HugeiconsIcon icon={FileUploadIcon} size={14} strokeWidth={1.9} aria-hidden />
                <span>{t('hostBrowser.uploadHere')}</span>
              </button>
            )}
            {canDownload && currentPath && (
              <button
                type="button"
                className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-2.5 text-xs text-foreground transition-colors hover:bg-muted"
                onClick={() => void downloadHostArchive(transferHostId, [currentPath])}
              >
                <HugeiconsIcon icon={Download01Icon} size={14} strokeWidth={1.9} aria-hidden />
                <span>{t('hostBrowser.downloadFolder')}</span>
              </button>
            )}
          </div>

          {creatingFolder && isSameHost && (
            <div className="flex shrink-0 items-center gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-1.5">
              <input
                type="text"
                autoFocus
                value={newFolderName}
                placeholder={t('hostBrowser.newFolderPlaceholder')}
                className="h-7 flex-1 rounded border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
                onChange={(event) => setNewFolderName(event.target.value)}
                onKeyDown={(event) => {
                  const action = resolveHostInlineInputKeyDown({
                    key: event.key,
                    isComposing: event.nativeEvent.isComposing,
                    keyCode: event.keyCode,
                    preventDefault: () => event.preventDefault(),
                    stopPropagation: () => {
                      handledInlineEscapeRef.current = event.nativeEvent
                      event.stopPropagation()
                    },
                  })
                  if (action === 'submit') void handleCreateFolder()
                  else if (action === 'cancel') cancelCreatingFolder()
                }}
              />
              <button
                type="button"
                className="rounded bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground"
                onClick={() => void handleCreateFolder()}
              >
                {t('hostBrowser.create')}
              </button>
              <button
                type="button"
                className="rounded px-2 py-1 text-xs text-tertiary hover:bg-muted"
                onClick={cancelCreatingFolder}
              >
                {t('transfer.cancel')}
              </button>
            </div>
          )}

          {/* Main 3-column body: roots sidebar, directory list, inline file preview/editor */}
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-hidden md:grid-cols-[170px_minmax(0,1fr)_minmax(0,1.15fr)]">
            {/* Quick Roots */}
            <nav
              ref={attachRootsGlide}
              aria-label={t('hostBrowser.roots')}
              className="relative isolate flex flex-row gap-1 overflow-x-auto rounded-lg border border-border p-1.5 md:flex-col md:overflow-y-auto [--glide-fill-bg:var(--bg-hover)]"
            >
              {roots.map((root) => {
                const active = currentPath === root.path
                return (
                  <button
                    key={root.path}
                    type="button"
                    title={root.path}
                    aria-current={active || undefined}
                    className={
                      active
                        ? 'flex shrink-0 items-center gap-2 rounded-md bg-muted px-2 py-1.5 text-left text-xs font-medium text-foreground'
                        : 'flex shrink-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-tertiary transition-colors hover:text-foreground'
                    }
                    onClick={() => void loadDir(root.path, showHidden)}
                  >
                    <HugeiconsIcon
                      icon={Folder01Icon}
                      size={14}
                      strokeWidth={1.9}
                      className="shrink-0"
                      aria-hidden
                    />
                    <span className="truncate">{root.label}</span>
                  </button>
                )
              })}
            </nav>

            {/* Directory entries */}
            <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-border">
              <div className="shrink-0 border-b border-border p-1.5">
                <input
                  type="text"
                  value={filter}
                  placeholder={t('hostBrowser.filterPlaceholder')}
                  className="h-7 w-full rounded bg-muted/40 px-2 text-xs text-foreground outline-none placeholder:text-tertiary"
                  onChange={(event) => setFilter(event.target.value)}
                />
              </div>
              <div
                ref={attachEntriesGlide}
                className="relative isolate min-h-0 flex-1 overflow-y-auto [--glide-fill-bg:var(--bg-hover)]"
              >
                {error && <p className="p-3 text-xs text-danger">{error}</p>}
                {!error && loading && (
                  <p className="p-3 text-xs text-tertiary">{t('hostBrowser.loading')}</p>
                )}
                {!error && !loading && filteredEntries.length === 0 && (
                  <p className="p-3 text-xs text-tertiary">{t('hostBrowser.empty')}</p>
                )}
                {!error && !loading && filteredEntries.length > 0 && (
                  <ul className="divide-y divide-border/50">
                    {filteredEntries.map((entry) => {
                      const dir = isEntryDir(entry)
                      const isSelected = selected?.path === entry.path
                      const isRenaming = renamingPath === entry.path
                      return (
                        <li
                          key={entry.path}
                          data-host-entry=""
                          data-active={isSelected || undefined}
                          className={
                            isSelected
                              ? 'group flex items-center gap-2 bg-muted/70 px-2.5 py-1.5 text-xs'
                              : 'group flex items-center gap-2 px-2.5 py-1.5 text-xs'
                          }
                        >
                          <HugeiconsIcon
                            icon={dir ? Folder01Icon : File01Icon}
                            size={14}
                            strokeWidth={1.9}
                            className="shrink-0 text-tertiary"
                            aria-hidden
                          />
                          {isRenaming ? (
                            <input
                              type="text"
                              autoFocus
                              value={renameDraft}
                              className="h-6 min-w-0 flex-1 rounded border border-primary bg-background px-1.5 text-xs text-foreground outline-none"
                              onFocus={(event) => {
                                if (selectedRenamePathRef.current === entry.path) return
                                selectedRenamePathRef.current = entry.path
                                selectFileRenameText(event.currentTarget, dir)
                              }}
                              onChange={(event) => setRenameDraft(event.target.value)}
                              onBlur={() => void handleRenameSubmit(entry)}
                              onKeyDown={(event) => {
                                const action = resolveHostInlineInputKeyDown({
                                  key: event.key,
                                  isComposing: event.nativeEvent.isComposing,
                                  keyCode: event.keyCode,
                                  preventDefault: () => event.preventDefault(),
                                  stopPropagation: () => {
                                    handledInlineEscapeRef.current = event.nativeEvent
                                    event.stopPropagation()
                                  },
                                })
                                if (action === 'submit') void handleRenameSubmit(entry)
                                else if (action === 'cancel') cancelRenaming()
                              }}
                            />
                          ) : (
                            <button
                              type="button"
                              className="min-w-0 flex-1 truncate text-left text-foreground"
                              title={entry.path}
                              onClick={() => {
                                if (dir) void loadDir(entry.path, showHidden)
                                else handleSelectFile(entry)
                              }}
                            >
                              {entry.name}
                            </button>
                          )}
                          {!dir && !isRenaming && (
                            <span className="shrink-0 text-[calc(11px*var(--ui-scale))] text-tertiary tabular">
                              {formatStorageBytes(entry.size)}
                            </span>
                          )}
                          {!isRenaming && (
                            <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                              {canDownload && (
                                <button
                                  type="button"
                                  className="rounded p-1 text-tertiary hover:bg-muted hover:text-foreground"
                                  title={dir ? t('transfer.downloadZip') : t('transfer.download')}
                                  aria-label={
                                    dir ? t('transfer.downloadZip') : t('transfer.download')
                                  }
                                  onClick={() =>
                                    dir
                                      ? void downloadHostArchive(transferHostId, [entry.path])
                                      : void downloadHostFile(
                                          transferHostId,
                                          entry.path,
                                          entry.name,
                                        )
                                  }
                                >
                                  <HugeiconsIcon
                                    icon={Download01Icon}
                                    size={13}
                                    strokeWidth={1.9}
                                    aria-hidden
                                  />
                                </button>
                              )}
                              <button
                                type="button"
                                className="rounded p-1 text-tertiary hover:bg-muted hover:text-foreground"
                                title={t('tree.copyPath')}
                                aria-label={t('tree.copyPath')}
                                onClick={() => {
                                  void copyOrTell(entry.path, () =>
                                    toast(t('hostBrowser.copiedPath')),
                                  )
                                }}
                              >
                                <HugeiconsIcon
                                  icon={Copy01Icon}
                                  size={13}
                                  strokeWidth={1.9}
                                  aria-hidden
                                />
                              </button>
                              <button
                                type="button"
                                className="rounded p-1 text-tertiary hover:bg-muted hover:text-foreground"
                                title={t('tree.rename')}
                                aria-label={t('tree.rename')}
                                onClick={() => {
                                  renamingPathRef.current = entry.path
                                  selectedRenamePathRef.current = null
                                  setRenamingPath(entry.path)
                                  setRenameDraft(entry.name)
                                }}
                              >
                                <HugeiconsIcon
                                  icon={PencilEdit02Icon}
                                  size={13}
                                  strokeWidth={1.9}
                                  aria-hidden
                                />
                              </button>
                              <button
                                type="button"
                                className="rounded p-1 text-tertiary hover:bg-muted hover:text-danger"
                                title={t('tree.delete')}
                                aria-label={t('tree.delete')}
                                onClick={() => handleDelete(entry)}
                              >
                                <HugeiconsIcon
                                  icon={Delete02Icon}
                                  size={13}
                                  strokeWidth={1.9}
                                  aria-hidden
                                />
                              </button>
                            </span>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                )}
                {truncated && (
                  <p className="border-t border-border p-2 text-center text-[calc(11px*var(--ui-scale))] text-tertiary">
                    {t('hostBrowser.truncated')}
                  </p>
                )}
              </div>
            </div>

            {/* Inline file preview & text editor */}
            <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-border">
              {!selected ? (
                <div className="flex flex-1 items-center justify-center p-4 text-xs text-tertiary">
                  {t('hostBrowser.selectHint')}
                </div>
              ) : (
                <>
                  <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span
                        className="min-w-0 truncate font-mono text-xs font-medium"
                        title={selected.path}
                      >
                        {selected.name}
                      </span>
                      {isDirty && <UnsavedDot />}
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {isDirty && (
                        <button
                          type="button"
                          disabled={saving}
                          className="inline-flex items-center gap-1 rounded bg-primary px-2 py-1 text-xs font-medium text-primary-foreground disabled:opacity-50"
                          onClick={() => void handleSaveText()}
                        >
                          <HugeiconsIcon
                            icon={FloppyDiskIcon}
                            size={13}
                            strokeWidth={1.9}
                            aria-hidden
                          />
                          <span>{saving ? t('preview.saving') : t('preview.save')}</span>
                        </button>
                      )}
                      {canDownload && (
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
                          onClick={() =>
                            void downloadHostFile(transferHostId, selected.path, selected.name)
                          }
                        >
                          <HugeiconsIcon
                            icon={Download01Icon}
                            size={13}
                            strokeWidth={1.9}
                            aria-hidden
                          />
                          <span>{t('transfer.download')}</span>
                        </button>
                      )}
                      {!isWeb && (hostId === null || wslDistro !== null) && (
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
                          onClick={() => {
                            const target =
                              hostId === null
                                ? selected.path
                                : wslDistro
                                  ? mapWslPathToWindows(selected.path, wslDistro)
                                  : null
                            if (target) void window.kettu.shell.showItem(target)
                          }}
                        >
                          <HugeiconsIcon
                            icon={FolderOpenIcon}
                            size={13}
                            strokeWidth={1.9}
                            aria-hidden
                          />
                        </button>
                      )}
                    </span>
                  </div>
                  <div className="min-h-0 flex-1 overflow-auto p-3">
                    {previewLoading && (
                      <p className="text-xs text-tertiary">{t('hostBrowser.loading')}</p>
                    )}
                    {previewError && <p className="text-xs text-danger">{previewError}</p>}
                    {!previewLoading && !previewError && preview?.kind === 'text' && (
                      <textarea
                        value={draftText ?? preview.text}
                        readOnly={!selected.writable || !preview.editable}
                        spellCheck={false}
                        className="h-full min-h-[260px] w-full resize-none bg-transparent font-mono text-xs leading-relaxed text-foreground outline-none"
                        onChange={(event) =>
                          dispatchPreviewSynced({ type: 'editDraft', text: event.target.value })
                        }
                      />
                    )}
                    {!previewLoading && !previewError && preview && preview.kind !== 'text' && (
                      <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-xs text-tertiary">
                        <p className="font-medium text-foreground">
                          {preview.kind === 'too-large'
                            ? t('preview.tooLargeTitle')
                            : t('preview.binaryTitle')}
                        </p>
                        <p>{formatStorageBytes(selected.size)}</p>
                        {canDownload && (
                          <button
                            type="button"
                            className="mt-1 inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
                            onClick={() =>
                              void downloadHostFile(transferHostId, selected.path, selected.name)
                            }
                          >
                            <HugeiconsIcon
                              icon={Download01Icon}
                              size={14}
                              strokeWidth={1.9}
                              aria-hidden
                            />
                            <span>{t('transfer.download')}</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <AlertDialog
        protected
        surface="confirm"
        open={permanentDelete !== null}
        onOpenChange={(next) => {
          if (!next) setPermanentDelete(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('hostBrowser.deletePermanentTitle', {
                name: shownPermanentDelete?.entry.name ?? '',
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('hostBrowser.deletePermanentDescription', {
                host: shownPermanentDelete?.hostName ?? hostName,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => void handleConfirmPermanentDelete()}
            >
              {t('hostBrowser.deletePermanentAction')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
