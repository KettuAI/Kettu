// Multi-select remote file picker for remote and web composer sessions, powered by `fs.roots` and
// `fs.listDir`. Selected files stay on the target host and are attached directly by host path.

import {
  useCallback,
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
  Download01Icon,
  EyeIcon,
  File01Icon,
  Folder01Icon,
  HardDriveIcon,
  Home01Icon,
  ReloadIcon,
  Search01Icon,
  ViewOffIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { HostFsEntry, HostFsRoot } from '@shared/files'
import type { Platform } from '@shared/platform'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { ProjectFolderMark } from '@renderer/features/shell/project-icon'
import { bytes } from '@renderer/lib/format'
import { errorCode, errorMessage, hostAt } from '@renderer/lib/host'
import { useHostHas } from '@renderer/lib/host-features'
import { onHost } from '@renderer/lib/host-paths'
import { formatShortcut, hostPlatform, isMac, isMod, isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { HostScopeContext, hostScope, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { useWebHostStore } from '@renderer/stores/web-host'
import type { HostFileSelection } from './attachments'

const SKELETON_WIDTHS = ['w-2/5', 'w-3/5', 'w-1/3', 'w-2/3', 'w-1/2', 'w-2/5', 'w-7/12']
const LIST_LIMIT = 2_000

interface SelectedRemoteFile {
  key: string
  path: string
  name: string
  size: number
}

interface QuickRoot {
  label: string
  path: string
  kind: HostFsRoot['kind'] | 'project'
}

interface DirError {
  code: string | null
  message: string
}

function isEntryDir(entry: HostFsEntry): boolean {
  return entry.kind === 'dir' || (entry.kind === 'symlink' && entry.targetKind === 'dir')
}

function isEntryBroken(entry: HostFsEntry): boolean {
  return entry.kind === 'symlink' && entry.targetKind === 'broken'
}

function isEntrySelectableFile(entry: HostFsEntry): boolean {
  return !isEntryDir(entry) && !isEntryBroken(entry) && entry.readable
}

function selectionKey(filePath: string, platform: Platform): string {
  const normalized = platform === 'win32' ? filePath.replace(/\//g, '\\') : filePath
  const trimmed =
    normalized.length > 1 && !/^[A-Za-z]:\\$/.test(normalized)
      ? normalized.replace(/[\\/]+$/, '')
      : normalized
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

function normalizeInputPath(raw: string, platform: Platform): string {
  const trimmed = raw.trim()
  if (platform === 'win32' && /^[A-Za-z]:$/.test(trimmed)) return `${trimmed}\\`
  return trimmed
}

function parentDirOf(filePath: string, platform: Platform): string | null {
  if (platform === 'win32') {
    const normalized = filePath.replace(/\//g, '\\').replace(/\\+$/, '')
    if (/^[A-Za-z]:$/.test(normalized)) return null
    const slash = normalized.lastIndexOf('\\')
    if (slash < 0) return null
    const head = normalized.slice(0, slash)
    if (/^[A-Za-z]:$/.test(head)) return `${head}\\`
    if (head === '' || head === '\\') return null
    return head
  }
  const normalized = filePath.replace(/\/+$/, '')
  if (!normalized || normalized === '/') return null
  const slash = normalized.lastIndexOf('/')
  if (slash <= 0) return '/'
  return normalized.slice(0, slash)
}

function isImeComposing(event: KeyboardEvent<HTMLElement>): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229
}

export function HostFilePickerDialog({
  hostId,
  open,
  onOpenChange,
  initialFolder,
  maxSelect,
  onAttach,
}: {
  hostId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Initial directory on the target host (current project folder), falling back to host home. */
  initialFolder?: string
  /** Remaining attachment slots available in the composer draft. */
  maxSelect: number
  /** Receives host-qualified paths (on desktop for remote hosts) or raw paths (on web). */
  onAttach: (files: readonly HostFileSelection[]) => void
}) {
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
      <DialogContent
        initialFocus={list}
        className="@container grid-cols-[minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:max-w-[660px]"
      >
        {canBrowse && (
          <HostScopeContext.Provider value={scope}>
            <Browser
              key={`${hostId ?? 'web'}:${initialFolder ?? ''}:${visit}`}
              hostId={hostId}
              open={open}
              list={list}
              initialFolder={initialFolder}
              maxSelect={maxSelect}
              onAttach={onAttach}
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
  initialFolder,
  maxSelect,
  onAttach,
}: {
  hostId: string | null
  open: boolean
  list: RefObject<HTMLDivElement | null>
  initialFolder?: string
  maxSelect: number
  onAttach: (files: readonly HostFileSelection[]) => void
}) {
  const { t } = useTranslation(['composer', 'common'])
  const otherHost = useOtherHost(hostId)
  const webHost = useWebHostStore((s) => s.host)
  const activeHost = hostId !== null ? otherHost : isWeb ? webHost : null
  const platform = activeHost?.platform ?? (isWeb ? hostPlatform() : 'linux')
  const name = activeHost?.name?.trim() ?? ''
  const hostOffline = activeHost === null || isAway(activeHost.connection)
  const hasFileAttachments = useHostHas('fileAttachments')
  const listId = useId()

  const [roots, setRoots] = useState<HostFsRoot[]>([])
  const [rootsUnsupported, setRootsUnsupported] = useState(false)
  const [currentPath, setCurrentPath] = useState('')
  const [pathDraft, setPathDraft] = useState(initialFolder ?? '')
  const [parentPath, setParentPath] = useState<string | null>(null)
  const [entries, setEntries] = useState<HostFsEntry[]>([])
  const [truncated, setTruncated] = useState(false)
  const [showHidden, setShowHidden] = useState(false)
  const [filter, setFilter] = useState('')
  const [loading, setLoading] = useState(true)
  const [dirError, setDirError] = useState<DirError | null>(null)
  const [activePath, setActivePath] = useState<string | null>(null)
  const [selection, setSelection] = useState<{
    items: SelectedRemoteFile[]
    limitWarn: boolean
  }>({ items: [], limitWarn: false })
  const [attempt, setAttempt] = useState(0)

  const reqSeq = useRef(0)
  const rootsLoadedRef = useRef(false)
  const currentPathRef = useRef('')
  const showHiddenRef = useRef(false)
  const maxSelectRef = useRef(maxSelect)

  useEffect(() => {
    currentPathRef.current = currentPath
  }, [currentPath])
  useEffect(() => {
    showHiddenRef.current = showHidden
  }, [showHidden])
  useEffect(() => {
    maxSelectRef.current = maxSelect
  }, [maxSelect])

  const supportsFileAttachments = hasFileAttachments !== false && !rootsUnsupported
  const selected = selection.items
  const limitWarn = selection.limitWarn

  const selectedKeys = useMemo(() => new Set(selected.map((item) => item.key)), [selected])

  const toggleFile = (entry: HostFsEntry) => {
    if (!isEntrySelectableFile(entry)) return
    const key = selectionKey(entry.path, platform)
    setSelection((prev) => {
      if (prev.items.some((item) => item.key === key)) {
        return { items: prev.items.filter((item) => item.key !== key), limitWarn: false }
      }
      if (prev.items.length >= maxSelectRef.current) {
        return { ...prev, limitWarn: true }
      }
      return {
        items: [...prev.items, { key, path: entry.path, name: entry.name, size: entry.size }],
        limitWarn: false,
      }
    })
  }

  const loadDir = useCallback(
    async (
      targetPath: string,
      includeHidden: boolean,
      options?: {
        fallbackPath?: string
        clearFilter?: boolean
        allowDirectFile?: boolean
        focusPath?: string | null
      },
    ) => {
      const run = async (
        nextPath: string,
        nextHidden: boolean,
        nextOptions?: {
          fallbackPath?: string
          clearFilter?: boolean
          allowDirectFile?: boolean
          focusPath?: string | null
        },
      ): Promise<void> => {
        const seq = ++reqSeq.current
        setLoading(true)
        setDirError(null)
        if (nextOptions?.clearFilter !== false) setFilter('')
        try {
          const res = await hostAt(hostId, 'fs.listDir', {
            path: nextPath,
            includeHidden: nextHidden,
            limit: LIST_LIMIT,
          })
          if (seq !== reqSeq.current) return
          currentPathRef.current = res.path
          setCurrentPath(res.path)
          setPathDraft(res.path)
          setParentPath(res.parent)
          setEntries(res.entries)
          setTruncated(res.truncated)
          setActivePath(nextOptions?.focusPath ?? null)
          setLoading(false)
        } catch (error) {
          if (seq !== reqSeq.current) return
          const code = errorCode(error)
          const message = errorMessage(error)
          if (code === 'unknown_method') {
            setRootsUnsupported(true)
            setLoading(false)
            return
          }
          if (
            nextOptions?.fallbackPath &&
            nextOptions.fallbackPath !== nextPath &&
            (code === 'not_found' || code === 'forbidden')
          ) {
            await run(nextOptions.fallbackPath, nextHidden, { clearFilter: true })
            return
          }
          if (
            nextOptions?.allowDirectFile &&
            code === 'invalid_params' &&
            /not a directory/i.test(message)
          ) {
            const statRes = await hostAt(hostId, 'fs.stat', { path: nextPath }).catch(() => null)
            if (seq !== reqSeq.current) return
            if (statRes && isEntrySelectableFile(statRes)) {
              const key = selectionKey(statRes.path, platform)
              setSelection((prev) => {
                if (prev.items.some((item) => item.key === key)) return prev
                if (prev.items.length >= maxSelectRef.current) {
                  return { ...prev, limitWarn: true }
                }
                return {
                  items: [
                    ...prev.items,
                    { key, path: statRes.path, name: statRes.name, size: statRes.size },
                  ],
                  limitWarn: false,
                }
              })
              const parent = parentDirOf(statRes.path, platform)
              if (parent) {
                await run(parent, nextHidden || statRes.hidden, {
                  clearFilter: true,
                  focusPath: statRes.path,
                })
                if (statRes.hidden && !nextHidden) setShowHidden(true)
                return
              }
            }
          }
          setDirError({ code, message })
          setParentPath(parentDirOf(nextPath, platform))
          setLoading(false)
        }
      }
      await run(targetPath, includeHidden, options)
    },
    [hostId, platform],
  )

  useEffect(() => {
    if (!open || hostOffline) return
    let live = true
    const seq = ++reqSeq.current
    const start = async () => {
      try {
        if (rootsLoadedRef.current && currentPathRef.current) {
          await loadDir(currentPathRef.current, showHiddenRef.current, { clearFilter: false })
          return
        }
        const res = await hostAt(hostId, 'fs.roots', undefined)
        if (!live || seq !== reqSeq.current) return
        rootsLoadedRef.current = true
        setRoots(res.roots)
        const target = initialFolder || res.home
        await loadDir(target, showHiddenRef.current, {
          fallbackPath: initialFolder && initialFolder !== res.home ? res.home : undefined,
        })
      } catch (error) {
        if (!live || seq !== reqSeq.current) return
        const code = errorCode(error)
        if (code === 'unknown_method') {
          setRootsUnsupported(true)
        } else {
          setDirError({ code, message: errorMessage(error) })
        }
        setLoading(false)
      }
    }
    void start()
    return () => {
      live = false
    }
  }, [open, hostOffline, hostId, initialFolder, attempt, loadDir])

  const quickRoots = useMemo<QuickRoot[]>(() => {
    const items: QuickRoot[] = []
    const seen = new Set<string>()
    if (initialFolder) {
      const key = selectionKey(initialFolder, platform)
      seen.add(key)
      items.push({
        label: t('attachments.remoteFilePicker.rootProject'),
        path: initialFolder,
        kind: 'project',
      })
    }
    for (const root of roots) {
      const key = selectionKey(root.path, platform)
      if (seen.has(key)) continue
      seen.add(key)
      const label =
        root.kind === 'home'
          ? t('attachments.remoteFilePicker.rootHome')
          : root.kind === 'desktop'
            ? t('attachments.remoteFilePicker.rootDesktop')
            : root.kind === 'downloads'
              ? t('attachments.remoteFilePicker.rootDownloads')
              : root.kind === 'documents'
                ? t('attachments.remoteFilePicker.rootDocuments')
                : root.label
      items.push({ label, path: root.path, kind: root.kind })
    }
    return items
  }, [initialFolder, platform, roots, t])

  const filteredEntries = useMemo(() => {
    const q = filter.trim().toLowerCase()
    const listEntries = q ? entries.filter((item) => item.name.toLowerCase().includes(q)) : entries
    return [...listEntries].sort((a, b) => {
      const aDir = isEntryDir(a)
      const bDir = isEntryDir(b)
      if (aDir !== bDir) return aDir ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    })
  }, [entries, filter])

  const activeIndex = useMemo(
    () => (activePath ? filteredEntries.findIndex((item) => item.path === activePath) : -1),
    [activePath, filteredEntries],
  )

  const go = (nextPath: string, allowDirectFile = false) => {
    const normalized = normalizeInputPath(nextPath, platform)
    if (!normalized || hostOffline) return
    setPathDraft(normalized)
    void loadDir(normalized, showHidden, { allowDirectFile })
    list.current?.focus()
  }

  const retry = () => {
    setDirError(null)
    if (currentPath) {
      void loadDir(currentPath, showHidden, { clearFilter: false })
    } else {
      setLoading(true)
      setAttempt((n) => n + 1)
    }
  }

  const canAttach = !hostOffline && supportsFileAttachments && selected.length > 0

  const handleAttach = () => {
    if (!canAttach) return
    onAttach(
      selected.map((item) => ({
        path: hostId !== null ? onHost(hostId, item.path) : item.path,
        name: item.name,
        size: item.size,
      })),
    )
  }

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (filteredEntries.length === 0) return
      const next =
        event.key === 'ArrowDown'
          ? Math.min(filteredEntries.length - 1, activeIndex + 1)
          : activeIndex < 0
            ? filteredEntries.length - 1
            : Math.max(0, activeIndex - 1)
      const target = filteredEntries[next]!
      setActivePath(target.path)
      document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: 'nearest' })
    } else if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) {
      const current = activeIndex >= 0 ? filteredEntries[activeIndex] : undefined
      if (!current) return
      event.preventDefault()
      if (isEntryDir(current)) go(current.path)
      else toggleFile(current)
    } else if (event.key === ' ') {
      const current = activeIndex >= 0 ? filteredEntries[activeIndex] : undefined
      if (!current || isEntryDir(current)) return
      event.preventDefault()
      toggleFile(current)
    } else if (event.key === 'Backspace' && parentPath) {
      event.preventDefault()
      go(parentPath)
    }
  }

  const onDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) return
    if (event.key !== 'Enter' || !isMod(event) || event.altKey || event.shiftKey) return
    event.preventDefault()
    handleAttach()
  }

  const titleText = name
    ? t('attachments.remoteFilePicker.title', { host: name })
    : t('attachments.remoteFilePicker.titleUnnamed')
  const descriptionText = name
    ? t('attachments.remoteFilePicker.description', { host: name })
    : t('attachments.remoteFilePicker.descriptionUnnamed')
  const unsupportedReason = !supportsFileAttachments
    ? name
      ? t('attachments.remoteFilesUnsupported', { host: name })
      : t('attachments.remoteFilesUnsupportedUnnamed')
    : null
  const hostNote = name
    ? t('attachments.remoteFilePicker.hostNote', { host: name })
    : t('attachments.remoteFilePicker.hostNoteUnnamed')
  const currentKey = currentPath ? selectionKey(currentPath, platform) : ''
  const atLimit = selected.length >= maxSelect

  return (
    <div className="contents" onKeyDown={onDialogKeyDown}>
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-48 bg-[radial-gradient(180px_100px_at_40px_36px,color-mix(in_srgb,var(--control-on)_13%,transparent),transparent)]"
      />
      <DialogHeader className="flex-row items-start gap-3.5 px-5 pt-5 pr-12 pb-3.5">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-(--shell-logo-bg) text-primary shadow-card">
          <HostIcon platform={platform} className="size-5" />
        </span>
        <div className="flex min-w-0 flex-col gap-1">
          <DialogTitle>{titleText}</DialogTitle>
          <DialogDescription>{descriptionText}</DialogDescription>
        </div>
      </DialogHeader>

      {/* Path navigation bar */}
      <div className="flex flex-col gap-2 px-5 pb-3">
        <div className="flex h-9 items-center gap-1 rounded-xl bg-card px-1 shadow-outline">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('attachments.remoteFilePicker.up')}
                  disabled={!parentPath || loading || hostOffline || !supportsFileAttachments}
                  onClick={() => parentPath && go(parentPath)}
                />
              }
            >
              <Glyph icon={ArrowUp02Icon} />
            </TooltipTrigger>
            <TooltipContent>{t('attachments.remoteFilePicker.up')}</TooltipContent>
          </Tooltip>
          <Separator orientation="vertical" className="mx-0.5 h-4 data-vertical:self-center" />
          <input
            type="text"
            value={pathDraft}
            disabled={hostOffline || !supportsFileAttachments}
            aria-label={t('attachments.remoteFilePicker.pathLabel')}
            placeholder={t('attachments.remoteFilePicker.pathPlaceholder')}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(event) => setPathDraft(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === 'Enter' && !isImeComposing(event)) {
                event.preventDefault()
                if (pathDraft.trim()) go(pathDraft, true)
              }
            }}
            className="h-7 min-w-0 flex-1 bg-transparent px-1.5 font-mono text-xs text-primary outline-none placeholder:text-tertiary disabled:opacity-50"
          />
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('attachments.remoteFilePicker.refresh')}
                  disabled={loading || hostOffline || !supportsFileAttachments}
                  onClick={retry}
                />
              }
            >
              <Glyph icon={ReloadIcon} size={14} />
            </TooltipTrigger>
            <TooltipContent>{t('attachments.remoteFilePicker.refresh')}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={
                    showHidden
                      ? t('attachments.remoteFilePicker.hideHidden')
                      : t('attachments.remoteFilePicker.showHidden')
                  }
                  aria-pressed={showHidden}
                  disabled={hostOffline || !supportsFileAttachments}
                  onClick={() => {
                    const next = !showHidden
                    setShowHidden(next)
                    if (currentPath) void loadDir(currentPath, next, { clearFilter: false })
                  }}
                />
              }
            >
              <Glyph icon={showHidden ? EyeIcon : ViewOffIcon} size={14} />
            </TooltipTrigger>
            <TooltipContent>
              {showHidden
                ? t('attachments.remoteFilePicker.hideHidden')
                : t('attachments.remoteFilePicker.showHidden')}
            </TooltipContent>
          </Tooltip>
        </div>

        {/* Quick locations & Windows drives */}
        {quickRoots.length > 0 && !hostOffline && supportsFileAttachments && (
          <nav
            aria-label={t('attachments.remoteFilePicker.roots')}
            className="no-scrollbar flex items-center gap-1 overflow-x-auto py-0.5"
          >
            {quickRoots.map((root) => {
              const active = currentKey !== '' && selectionKey(root.path, platform) === currentKey
              const icon =
                root.kind === 'drive'
                  ? HardDriveIcon
                  : root.kind === 'home'
                    ? Home01Icon
                    : root.kind === 'downloads'
                      ? Download01Icon
                      : Folder01Icon
              return (
                <button
                  key={root.path}
                  type="button"
                  title={root.path}
                  onClick={() => go(root.path)}
                  className={cn(
                    'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs transition-colors outline-none focus-ring',
                    active
                      ? 'bg-raised font-medium text-primary shadow-raised'
                      : 'bg-(--tray) text-secondary hover:bg-hover hover:text-primary [--tray:var(--bg-subtle)] dark:[--tray:var(--bg-app)]',
                  )}
                >
                  <Glyph icon={icon} size={13} className="shrink-0 text-tertiary" />
                  <span className="max-w-36 truncate">{root.label}</span>
                </button>
              )
            })}
          </nav>
        )}

        {/* Filter input + status row */}
        <div className="flex items-center justify-between gap-3">
          <div className="relative flex h-7.5 min-w-0 flex-1 items-center rounded-lg bg-(--tray) px-2 shadow-sunk [--tray:var(--bg-subtle)] dark:[--tray:var(--bg-app)]">
            <Glyph icon={Search01Icon} size={13} className="shrink-0 text-tertiary" />
            <input
              type="text"
              value={filter}
              disabled={hostOffline || !supportsFileAttachments}
              placeholder={t('attachments.remoteFilePicker.filterPlaceholder')}
              aria-label={t('attachments.remoteFilePicker.filterPlaceholder')}
              onChange={(event) => setFilter(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && filter) {
                  event.stopPropagation()
                  event.preventDefault()
                  setFilter('')
                }
              }}
              className="h-full min-w-0 flex-1 bg-transparent px-1.5 text-xs text-primary outline-none placeholder:text-tertiary disabled:opacity-50"
            />
            {filter && (
              <button
                type="button"
                aria-label={t('attachments.remoteFilePicker.clearFilter')}
                onClick={() => setFilter('')}
                className="grid size-5 shrink-0 place-items-center rounded text-tertiary hover:text-primary"
              >
                <Glyph icon={Cancel01Icon} size={12} />
              </button>
            )}
          </div>
          {!hostOffline && supportsFileAttachments && !loading && !dirError && (
            <div className="flex shrink-0 items-center gap-3 text-hint text-tertiary">
              <span className="tabular-nums">
                {t('attachments.remoteFilePicker.itemsCount', { count: filteredEntries.length })}
              </span>
              {filteredEntries.length > 0 && (
                <span className="hidden items-center gap-2.5 @lg:inline-flex">
                  <span className="inline-flex items-center gap-1">
                    <Kbd>↵</Kbd>
                    {t('attachments.remoteFilePicker.openOrToggle')}
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Kbd>⌫</Kbd>
                    {t('attachments.remoteFilePicker.goUp')}
                  </span>
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Directory & file listbox */}
      <div
        ref={list}
        role="listbox"
        aria-multiselectable="true"
        tabIndex={0}
        aria-label={t('attachments.remoteFilePicker.list', {
          folder: currentPath || pathDraft || name,
        })}
        aria-activedescendant={activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
        aria-busy={loading}
        onKeyDown={onListKeyDown}
        className="relative mx-5 h-72 overflow-y-auto overscroll-contain rounded-xl bg-(--tray) p-1 shadow-sunk outline-none [--tray:var(--bg-subtle)] focus-ring dark:[--tray:var(--bg-app)]"
      >
        {hostOffline ? (
          <Empty className="h-full border-0 p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon" className="text-danger">
                <Glyph icon={AlertCircleIcon} />
              </EmptyMedia>
              <EmptyTitle className="text-control">
                {name
                  ? t('attachments.remoteFilePicker.hostOfflineTitle', { host: name })
                  : t('attachments.remoteFilePicker.hostOfflineTitleUnnamed')}
              </EmptyTitle>
              <EmptyDescription>
                {t('attachments.remoteFilePicker.hostOfflineHint')}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : !supportsFileAttachments ? (
          <Empty className="h-full border-0 p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon" className="text-danger">
                <Glyph icon={AlertCircleIcon} />
              </EmptyMedia>
              <EmptyTitle className="text-control">{unsupportedReason}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : loading ? (
          SKELETON_WIDTHS.map((width, i) => (
            <div key={i} className="flex h-9 items-center gap-2.5 px-2.5">
              <Skeleton className="size-4 rounded-sm bg-selected" />
              <Skeleton className="size-5 rounded-md bg-selected" />
              <Skeleton className={cn('h-2.5 rounded-full bg-selected', width)} />
            </div>
          ))
        ) : dirError ? (
          <Empty className="h-full border-0 p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon" className="text-danger">
                <Glyph icon={AlertCircleIcon} />
              </EmptyMedia>
              <EmptyTitle className="text-control">
                {dirError.code === 'forbidden'
                  ? t('attachments.remoteFilePicker.permissionDenied')
                  : dirError.code === 'not_found'
                    ? t('attachments.remoteFilePicker.folderMissing')
                    : dirError.message}
              </EmptyTitle>
              <EmptyDescription>
                {dirError.code === 'forbidden'
                  ? t('attachments.remoteFilePicker.permissionDeniedHint')
                  : t('attachments.remoteFilePicker.errorHint')}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <div className="flex items-center gap-2">
                {parentPath && (
                  <Button variant="outline" size="dialog" onClick={() => go(parentPath)}>
                    <Glyph icon={ArrowUp02Icon} data-icon="inline-start" />
                    {t('attachments.remoteFilePicker.goUp')}
                  </Button>
                )}
                <Button variant="outline" size="dialog" onClick={retry}>
                  <Glyph icon={ReloadIcon} data-icon="inline-start" />
                  {t('attachments.remoteFilePicker.retry')}
                </Button>
              </div>
            </EmptyContent>
          </Empty>
        ) : filteredEntries.length === 0 ? (
          <Empty className="h-full border-0 p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon" className="text-tertiary">
                <Glyph icon={File01Icon} />
              </EmptyMedia>
              <EmptyTitle className="text-control">
                {filter
                  ? t('attachments.remoteFilePicker.noMatches')
                  : t('attachments.remoteFilePicker.empty')}
              </EmptyTitle>
            </EmptyHeader>
            {filter && (
              <EmptyContent>
                <Button variant="outline" size="dialog" onClick={() => setFilter('')}>
                  {t('attachments.remoteFilePicker.clearFilter')}
                </Button>
              </EmptyContent>
            )}
          </Empty>
        ) : (
          <>
            {filteredEntries.map((entry, i) => {
              const dir = isEntryDir(entry)
              const broken = isEntryBroken(entry)
              const selectable = isEntrySelectableFile(entry)
              const key = selectionKey(entry.path, platform)
              const checked = !dir && selectedKeys.has(key)
              const highlighted = entry.path === activePath
              const disabledRow = !dir && (!selectable || (atLimit && !checked))
              return (
                <div
                  key={entry.path}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={dir ? highlighted : checked}
                  aria-disabled={disabledRow || undefined}
                  data-highlighted={highlighted ? '' : undefined}
                  title={entry.path}
                  onMouseMove={() => {
                    if (activePath !== entry.path) setActivePath(entry.path)
                  }}
                  onClick={() => {
                    if (dir) go(entry.path)
                    else if (!disabledRow) toggleFile(entry)
                    else if (selectable && atLimit) {
                      setSelection((prev) => ({ ...prev, limitWarn: true }))
                    }
                  }}
                  className={cn(
                    'group/row relative flex h-9 cursor-default items-center gap-2.5 rounded-lg px-2.5 text-ui select-none',
                    highlighted && 'bg-raised shadow-raised',
                    !highlighted && !disabledRow && 'hover:bg-hover',
                    checked && !highlighted && 'bg-selected/60',
                    disabledRow && 'opacity-50',
                  )}
                >
                  {dir ? (
                    <>
                      <span className="size-4 shrink-0" aria-hidden />
                      <span className="size-5.5 shrink-0 [&_svg]:size-full!">
                        <ProjectFolderMark size={22} />
                      </span>
                      <span className="min-w-0 flex-1 truncate text-primary">{entry.name}</span>
                      <Glyph
                        icon={ArrowRight01Icon}
                        size={13}
                        className="shrink-0 text-tertiary opacity-60 transition-opacity group-hover/row:opacity-100"
                      />
                    </>
                  ) : (
                    <>
                      <Checkbox
                        tabIndex={-1}
                        checked={checked}
                        disabled={disabledRow}
                        aria-hidden
                        className="pointer-events-none"
                      />
                      <FileTypeIcon path={entry.name} className="size-4.5 shrink-0" />
                      <span className="min-w-0 flex-1 truncate text-primary">{entry.name}</span>
                      {broken ? (
                        <span className="shrink-0 text-small text-danger">
                          {t('attachments.remoteFilePicker.brokenLink')}
                        </span>
                      ) : !entry.readable ? (
                        <span className="shrink-0 text-small text-tertiary">
                          {t('attachments.remoteFilePicker.unreadable')}
                        </span>
                      ) : (
                        <span className="shrink-0 text-small text-tertiary tabular-nums">
                          {bytes(entry.size)}
                        </span>
                      )}
                    </>
                  )}
                </div>
              )
            })}
            {truncated && (
              <p className="px-3 py-2 text-center text-small text-tertiary">
                {t('attachments.remoteFilePicker.truncated')}
              </p>
            )}
          </>
        )}
      </div>

      {/* Selected files tray */}
      {selected.length > 0 && (
        <div className="flex flex-col gap-1.5 px-5 pt-3">
          <div className="flex items-center justify-between gap-2 text-hint text-tertiary">
            <span className="flex items-center gap-2">
              <span className="font-medium text-secondary">
                {t('attachments.remoteFilePicker.selectedCount', { count: selected.length })}
              </span>
              {limitWarn && (
                <span role="alert" className="text-danger">
                  {t('attachments.remoteFilePicker.selectedLimit', { count: maxSelect })}
                </span>
              )}
            </span>
            <button
              type="button"
              onClick={() => setSelection({ items: [], limitWarn: false })}
              className="rounded px-1.5 py-0.5 text-hint text-tertiary transition-colors hover:bg-hover hover:text-primary focus-ring"
            >
              {t('attachments.remoteFilePicker.clearSelection')}
            </button>
          </div>
          <div className="flex max-h-20 flex-wrap gap-1.5 overflow-y-auto">
            {selected.map((item) => (
              <span
                key={item.key}
                title={name ? `${name}: ${item.path}` : item.path}
                className="inline-flex max-w-52 items-center gap-1.5 rounded-lg bg-(--tray) py-1 pr-1 pl-2 text-xs text-primary shadow-outline [--tray:var(--bg-subtle)] dark:[--tray:var(--bg-app)]"
              >
                <FileTypeIcon path={item.name} className="size-3.5 shrink-0" />
                <span className="min-w-0 truncate">{item.name}</span>
                <button
                  type="button"
                  aria-label={t('attachments.remoteFilePicker.removeSelected', { name: item.name })}
                  onClick={() =>
                    setSelection((prev) => ({
                      items: prev.items.filter((entry) => entry.key !== item.key),
                      limitWarn: false,
                    }))
                  }
                  className="grid size-4.5 shrink-0 place-items-center rounded text-tertiary transition-colors hover:bg-hover hover:text-primary"
                >
                  <Glyph icon={Cancel01Icon} size={11} />
                </button>
              </span>
            ))}
          </div>
        </div>
      )}

      <DialogFooter className="flex-row items-center justify-between gap-3 px-5 pt-4 pb-5 sm:justify-between">
        {unsupportedReason ? (
          <p role="alert" className="flex min-w-0 items-center gap-1.5 text-xs text-danger">
            <Glyph icon={AlertCircleIcon} size={14} className="shrink-0" />
            <span className="truncate" title={unsupportedReason}>
              {unsupportedReason}
            </span>
          </p>
        ) : (
          <p className="min-w-0 truncate text-hint text-tertiary" title={hostNote}>
            {hostNote}
          </p>
        )}
        <div className="flex shrink-0 gap-1.5">
          <DialogClose render={<Button variant="outline" size="dialog" />}>
            {t('common:actions.cancel')}
          </DialogClose>
          <Button
            size="dialog"
            disabled={!canAttach}
            aria-keyshortcuts={isMac ? 'Meta+Enter' : 'Control+Enter'}
            onClick={handleAttach}
          >
            {selected.length === 0
              ? t('attachments.remoteFilePicker.attachEmpty')
              : t('attachments.remoteFilePicker.attach', { count: selected.length })}
            <Kbd className="h-4.5 min-w-4.5 rounded-sm bg-[color-mix(in_srgb,var(--primary-foreground)_14%,transparent)] px-1 text-key text-[color-mix(in_srgb,var(--primary-foreground)_70%,transparent)] shadow-none">
              {formatShortcut('Mod+Enter')}
            </Kbd>
          </Button>
        </div>
      </DialogFooter>
    </div>
  )
}
