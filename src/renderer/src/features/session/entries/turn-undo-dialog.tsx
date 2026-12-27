import { useEffect, useMemo, useState } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  Book02Icon,
  Folder01Icon,
  RefreshIcon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  TurnUndoAction,
  TurnUndoFilePreview,
  TurnUndoPreview,
  TurnUndoReason,
} from '@shared/turn-undo'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath, onHost } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { refreshFiles } from '@renderer/stores/files'
import { loadProjectRepositories, refreshGitProject } from '@renderer/stores/git'
import { findProjectForRepoPath, sameRepoPath } from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { Clamp } from '../clamp'
import { Diff } from '../markdown'
import { rowGlide } from '@renderer/lib/row-glide'
import { PANEL } from './helpers'

const glideFiles = rowGlide('.ks-undo__file-head')

export interface TurnUndoDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  projectPath: string
  toolIds: string[]
  onApplied?: () => void
}

function actionBadgeClass(action: TurnUndoAction): string {
  if (action === 'delete') return 'ks-undo__badge ks-undo__badge--delete'
  if (action === 'restore') return 'ks-undo__badge ks-undo__badge--restore'
  return 'ks-undo__badge ks-undo__badge--revert'
}

function undoFileKey(file: Pick<TurnUndoFilePreview, 'path' | 'rootPath'>): string {
  return file.rootPath ? `${file.rootPath}\0${file.path}` : file.path
}

function defaultExpandedPaths(preview: TurnUndoPreview): Record<string, boolean> {
  const firstReady = preview.affectedFiles.find((file) => file.status === 'ready')
  return firstReady ? { [undoFileKey(firstReady)]: true } : {}
}

interface UndoRootGroup {
  key: string
  rootPath: string | null
  rootName: string | null
  files: TurnUndoFilePreview[]
  conflictCount: number
}

function groupUndoFilesByRoot(files: readonly TurnUndoFilePreview[]): UndoRootGroup[] {
  const groups = new Map<string, UndoRootGroup>()
  for (const file of files) {
    const key = file.rootPath ?? '__other__'
    let group = groups.get(key)
    if (!group) {
      group = {
        key,
        rootPath: file.rootPath ?? null,
        rootName: file.rootName ?? null,
        files: [],
        conflictCount: 0,
      }
      groups.set(key, group)
    }
    group.files.push(file)
    if (file.status !== 'ready') group.conflictCount++
  }
  return [...groups.values()]
}

/** Modal dialog that previews reverse changes for one turn and applies them all-or-nothing. */
export function TurnUndoDialog({
  open,
  onOpenChange,
  sessionId,
  projectPath,
  toolIds,
  onApplied,
}: TurnUndoDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="wide" showCloseButton={false} className="ks-undo-dialog">
        {open && (
          <TurnUndoDialogBody
            sessionId={sessionId}
            projectPath={projectPath}
            toolIds={toolIds}
            onClose={() => onOpenChange(false)}
            onApplied={onApplied}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function TurnUndoDialogBody({
  sessionId,
  projectPath,
  toolIds,
  onClose,
  onApplied,
}: {
  sessionId: string
  projectPath: string
  toolIds: string[]
  onClose: () => void
  onApplied?: () => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const [preview, setPreview] = useState<TurnUndoPreview | null>(null)
  const [loading, setLoading] = useState(true)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [stalePaths, setStalePaths] = useState<string[] | null>(null)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    host('sessions.previewUndoTurn', { sessionId, toolIds }).then(
      (next) => {
        if (cancelled) return
        setPreview(next)
        setError(null)
        setStalePaths(null)
        setExpanded((prev) => (Object.keys(prev).length > 0 ? prev : defaultExpandedPaths(next)))
        setLoading(false)
      },
      (err: unknown) => {
        if (cancelled) return
        setError(errorMessage(err))
        setLoading(false)
      },
    )
    return () => {
      cancelled = true
    }
  }, [sessionId, toolIds, attempt])

  const recheck = (): void => {
    setLoading(true)
    setError(null)
    setAttempt((n) => n + 1)
  }

  const reasonLabel = (reason: TurnUndoReason): string => t(`session:undoTurn.reasons.${reason}`)

  const apply = async (): Promise<void> => {
    if (!preview || !preview.canApply || applying || loading) return
    setApplying(true)
    setError(null)
    try {
      const result = await host('sessions.undoTurn', {
        sessionId,
        toolIds,
        expectedDigests: preview.fileDigests,
      })
      if (result.status === 'stale') {
        setPreview(result.preview)
        setStalePaths(result.changedPaths)
        setExpanded(defaultExpandedPaths(result.preview))
        return
      }
      if (result.status === 'conflict') {
        setPreview(result.preview)
        setStalePaths(null)
        if (result.preview.conflicts.some((c) => c.reason === 'already_committed')) {
          refreshGitProject(projectPath)
          const hostId = hostOfPath(projectPath)
          for (const conflict of result.preview.conflicts) {
            if (!conflict.rootPath) continue
            const qualified =
              hostId !== null && hostOfPath(conflict.rootPath) === null
                ? onHost(hostId, conflict.rootPath)
                : conflict.rootPath
            if (!sameRepoPath(qualified, projectPath)) refreshGitProject(qualified)
          }
        }
        return
      }
      const total =
        result.revertedFiles.length + result.deletedFiles.length + result.restoredFiles.length
      toast(t('session:undoTurn.applied', { count: total }))
      refreshGitProject(projectPath)
      refreshFiles(projectPath)
      const hostId = hostOfPath(projectPath)
      for (const root of result.roots ?? []) {
        const qualified =
          hostId !== null && hostOfPath(root.rootPath) === null
            ? onHost(hostId, root.rootPath)
            : root.rootPath
        if (!sameRepoPath(qualified, projectPath)) {
          refreshGitProject(qualified)
          refreshFiles(qualified)
        }
      }
      const owner = findProjectForRepoPath(useProjectsStore.getState().projects, projectPath)
      if (owner) void loadProjectRepositories(owner.path).catch(() => {})
      onApplied?.()
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setApplying(false)
    }
  }

  const toggleFile = (filePath: string, nextOpen: boolean): void => {
    setExpanded((prev) => ({ ...prev, [filePath]: nextOpen }))
  }

  const confirmDisabled = !preview || !preview.canApply || loading || applying
  const rootGroups = useMemo(
    () => (preview ? groupUndoFilesByRoot(preview.affectedFiles) : []),
    [preview],
  )
  const showMultiRoot = useMemo(() => {
    if (!preview) return false
    const distinctRoots = new Set(
      preview.affectedFiles
        .map((file) => file.rootPath)
        .filter((root): root is string => Boolean(root)),
    )
    if (distinctRoots.size >= 2) return true
    if (distinctRoots.size === 1) {
      const only = [...distinctRoots][0]!
      return !sameRepoPath(only, projectPath)
    }
    return false
  }, [preview, projectPath])

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('session:undoTurn.title')}</DialogTitle>
        <DialogDescription>{t('session:undoTurn.description')}</DialogDescription>
      </DialogHeader>

      <div ref={glideFiles} className="ks-undo__body">
        {stalePaths && stalePaths.length > 0 && (
          <div role="status" data-undo-stale="" className="ks-undo__banner ks-undo__banner--warn">
            <span className="mt-0.5 shrink-0">
              <Icon icon={Alert02Icon} size={15} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="font-medium">{t('session:undoTurn.staleTitle')}</p>
              <p className="mt-0.5 text-meta">{t('session:undoTurn.staleBody')}</p>
              <ul className="mt-1.5 list-disc pl-4 font-mono text-xs">
                {stalePaths.map((filePath) => (
                  <li key={filePath} className="truncate" title={filePath}>
                    {filePath}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}

        {error && (
          <div role="alert" data-undo-error="" className="ks-undo__banner ks-undo__banner--danger">
            <span className="mt-0.5 shrink-0">
              <Icon icon={Alert02Icon} size={15} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="font-medium">{t('session:undoTurn.errorTitle')}</p>
              <p className="mt-0.5 text-meta">{error}</p>
            </div>
          </div>
        )}

        {loading && !preview ? (
          <div className="flex flex-col gap-2 py-2" data-undo-loading="">
            <Skeleton className="h-10 w-full rounded-lg" />
            <Skeleton className="h-10 w-full rounded-lg" />
            <Skeleton className="h-32 w-full rounded-lg" />
          </div>
        ) : preview ? (
          <>
            {preview.alreadyUndone && (
              <div role="status" className="ks-undo__banner ks-undo__banner--info">
                <p>{t('session:undoTurn.alreadyUndone')}</p>
              </div>
            )}

            {preview.conflicts.length > 0 && (
              <div
                role="alert"
                data-undo-conflicts=""
                className="ks-undo__banner ks-undo__banner--danger"
              >
                <span className="mt-0.5 shrink-0">
                  <Icon icon={Alert02Icon} size={15} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="font-medium">
                    {t('session:undoTurn.conflictTitle', { count: preview.conflicts.length })}
                  </p>
                  <p className="mt-0.5 text-meta">{t('session:undoTurn.conflictBody')}</p>
                  <ul className="mt-1.5 flex flex-col gap-1 text-xs">
                    {preview.conflicts.map((conflict) => (
                      <li
                        key={undoFileKey(conflict)}
                        className="flex flex-wrap items-baseline gap-1.5"
                      >
                        {showMultiRoot && conflict.rootName && (
                          <span className="ks-undo__repo-pill">{conflict.rootName}</span>
                        )}
                        <span className="font-mono font-medium">{conflict.path}</span>
                        <span className="text-meta">— {reasonLabel(conflict.reason)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}

            {preview.affectedFiles.length === 0 ? (
              <p className="py-6 text-center text-meta text-muted-foreground">
                {t('session:undoTurn.noChanges')}
              </p>
            ) : showMultiRoot ? (
              <div className="ks-undo__groups" data-undo-files="" data-undo-multi-root="">
                {rootGroups.map((group) => (
                  <div
                    key={group.key}
                    className="ks-undo__group"
                    data-undo-repo={group.rootName ?? 'other'}
                  >
                    <div className="ks-undo__group-head">
                      <Glyph
                        icon={group.rootPath ? Book02Icon : Folder01Icon}
                        size={13}
                        className="shrink-0 text-tertiary"
                      />
                      <span className="ks-undo__group-name">
                        {group.rootName ?? t('session:changes.otherGroup')}
                      </span>
                      <span className="ks-undo__group-meta tabular">
                        {t('session:undoTurn.groupFiles', { count: group.files.length })}
                        {group.conflictCount > 0 && (
                          <span className="ks-undo__group-conflict">
                            {' '}
                            · {t('session:undoTurn.groupConflicts', { count: group.conflictCount })}
                          </span>
                        )}
                      </span>
                    </div>
                    <div className="ks-undo__list">
                      {group.files.map((file) => {
                        const key = undoFileKey(file)
                        return (
                          <UndoFileCard
                            key={key}
                            file={file}
                            displayPath={file.rootRelativePath ?? file.path}
                            open={expanded[key] === true}
                            onOpenChange={(nextOpen) => toggleFile(key, nextOpen)}
                            reasonLabel={reasonLabel}
                          />
                        )
                      })}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="ks-undo__list" data-undo-files="">
                {preview.affectedFiles.map((file) => {
                  const key = undoFileKey(file)
                  return (
                    <UndoFileCard
                      key={key}
                      file={file}
                      open={expanded[key] === true}
                      onOpenChange={(nextOpen) => toggleFile(key, nextOpen)}
                      reasonLabel={reasonLabel}
                    />
                  )
                })}
              </div>
            )}
          </>
        ) : null}
      </div>

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          size="md"
          className="sm:mr-auto"
          disabled={loading || applying}
          onClick={recheck}
          data-undo-recheck=""
        >
          {loading ? <Spinner className="size-3.5" /> : <Icon icon={RefreshIcon} size={13} />}
          {t('session:undoTurn.recheck')}
        </Button>

        <Button type="button" variant="outline" size="md" disabled={applying} onClick={onClose}>
          {t('common:actions.cancel')}
        </Button>
        <Button
          type="button"
          size="md"
          disabled={confirmDisabled}
          onClick={() => void apply()}
          data-undo-confirm=""
        >
          {applying ? <Spinner className="size-3.5" /> : <Icon icon={Undo02Icon} size={13} />}
          {applying ? t('session:undoTurn.applying') : t('session:undoTurn.confirm')}
        </Button>
      </DialogFooter>
    </>
  )
}

function UndoFileCard({
  file,
  displayPath,
  open,
  onOpenChange,
  reasonLabel,
}: {
  file: TurnUndoFilePreview
  displayPath?: string
  open: boolean
  onOpenChange: (open: boolean) => void
  reasonLabel: (reason: TurnUndoReason) => string
}) {
  const { t } = useTranslation('session')
  const shown = displayPath ?? file.path
  const cut = shown.lastIndexOf('/') + 1
  const blocked = file.status !== 'ready'

  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      className={cn('ks-undo__file', blocked && 'ks-undo__file--blocked')}
    >
      <CollapsibleTrigger className="ks-undo__file-head focus-ring" title={file.path}>
        <span className={cn('ks-undo__chevron shrink-0', !open && '-rotate-90')}>
          <Icon icon={ArrowDown01Icon} size={14} />
        </span>
        <FileTypeIcon path={shown} className="size-4 shrink-0" />
        <span className="ks-file__name">
          <span className="ks-file__dir">{shown.slice(0, cut)}</span>
          {shown.slice(cut)}
        </span>
        <span className={actionBadgeClass(file.action)}>{t(`undoTurn.action.${file.action}`)}</span>
        {blocked && (
          <span className="ks-undo__badge ks-undo__badge--conflict">
            {file.status === 'conflict'
              ? t('undoTurn.status.conflict')
              : t('undoTurn.status.unsupported')}
          </span>
        )}
      </CollapsibleTrigger>

      <CollapsibleContent className={PANEL} keepMounted={false}>
        <div className="ks-undo__file-body">
          {blocked && file.reason ? (
            <p className="ks-undo__file-reason">{reasonLabel(file.reason)}</p>
          ) : (
            <>
              {file.action === 'delete' && (
                <p className="ks-undo__file-hint">{t('undoTurn.deleteHint')}</p>
              )}
              {file.action === 'restore' && (
                <p className="ks-undo__file-hint">{t('undoTurn.restoreHint')}</p>
              )}
              <div
                data-diff-block=""
                className="flex flex-col overflow-hidden rounded-code border border-subtle"
              >
                <Clamp maxHeight={320} more={t('tool.showFullDiff')} buttonClassName="mx-2 my-1">
                  <Diff
                    path={file.path}
                    oldText={file.action === 'restore' ? null : file.beforeText}
                    newText={file.action === 'delete' ? '' : (file.afterText ?? '')}
                  />
                </Clamp>
              </div>
            </>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}
