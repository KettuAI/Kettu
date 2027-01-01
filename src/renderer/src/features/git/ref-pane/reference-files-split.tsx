import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { Comment01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ChangedFile } from '@shared/git'
import type { ReferencePullFile } from '@shared/git-thread'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { Glyph } from '@renderer/features/shell/glyph'
import { useUiScale } from '@renderer/lib/ui-scale'
import { cn } from '@renderer/lib/utils'
import { useFileDiffStyle } from '@renderer/stores/diff-style'
import { setFilesViewed } from '@renderer/stores/reference-threads'
import { setMaximizedSplit, SPLIT_BOUNDS, useMaximizedGitPrefs } from '../pane/maximized-prefs'
import { LineCounts } from '../parts/counts'
import { GitFileTree } from '../parts/file-tree'
import { buildGitFileTree, flattenGitFileTree } from '../parts/file-tree-model'
import { GitRowMain } from '../parts/list'
import { gitRowsGlide } from '../parts/list-rows'
import { GitSplitDivider } from '../parts/split-divider'
import { DiffStyleToggle } from './reference-diff-style'
import { PullFileDiff, ThreadList } from './reference-file-diff'
import { FilesCount, ViewedToggle } from './reference-files-count'
import {
  LandingContext,
  useLanding,
  useNoteReading,
  useReturn,
  type LandingLayout,
  type LandTarget,
} from './reference-landing'
import {
  splitPath,
  useViewed,
  type FileThreads,
  type ShownJump,
  type ViewedMark,
} from './reference-pull-data'
import type { Picked, ReferenceReading } from './use-reference-reading'

// The diff keeps at least this much room beside the file tree.
const MIN_RIGHT_WIDTH = 340

/**
 * A maximized tab's files: the tree of changed files on the window gray, and beside it the chosen
 * file's whole diff with the review threads on its lines.
 */
export function ReferenceFilesSplit({
  hostId,
  url,
  files,
  total,
  threads: { byFile, elsewhere },
  threadsReady,
  jump,
  reading,
  width,
  notes,
}: {
  hostId: string | null
  url: string
  files: readonly ReferencePullFile[]
  total: number
  threads: FileThreads
  threadsReady: boolean
  jump: ShownJump | null
  reading: ReferenceReading
  /** The view's width in the interface's own pixels. */
  width: number
  notes: ReactNode
}) {
  const { t } = useTranslation('git')
  const scale = useUiScale()
  const prefs = useMaximizedGitPrefs()
  const splitRef = useRef<HTMLDivElement>(null)
  const isViewed = useViewed(hostId, url)
  const diffStyle = useFileDiffStyle((s) => s.style)

  const changed = useMemo<ChangedFile[]>(
    () =>
      files.map((file) => ({
        path: file.path,
        oldPath: file.oldPath,
        status: file.status,
        insertions: file.additions,
        deletions: file.deletions,
      })),
    [files],
  )
  // The tree's order, so a file marked viewed hands over to the one under it.
  const ordered = useMemo(
    () => flattenGitFileTree(buildGitFileTree(changed)).map((file) => file.path),
    [changed],
  )
  const byFilePath = useMemo(() => new Map(files.map((file) => [file.path, file])), [files])

  const { state, pick, show, end } = reading
  const picked = state.picked
  const setPicked = (next: Picked) => pick(next, true)
  const anchor = reading.anchor
  const scope = state.scope
  const waiting = state.jump !== null
  // Coming from the list, the file being read there is the one shown; else the one chosen last.
  const arrived = useRef(false)
  useLayoutEffect(() => {
    if (arrived.current) return
    arrived.current = true
    const taken = anchor.current
    if (waiting || !taken || taken.scope !== scope || taken.layout !== 'list') return
    if (taken.path === null) pick({ kind: 'elsewhere' }, false)
    else if (byFilePath.has(taken.path)) pick({ kind: 'file', path: taken.path }, false)
  }, [anchor, waiting, scope, byFilePath, pick])
  // A jump chooses the file it goes to, or the conversations on no file listed.
  const jumpSeq = jump?.seq ?? 0
  const jumpPath = jump ? jump.path : undefined
  useLayoutEffect(() => {
    if (!jumpSeq || jumpPath === undefined) return
    show(jumpSeq, jumpPath === null ? { kind: 'elsewhere' } : { kind: 'file', path: jumpPath })
  }, [jumpSeq, jumpPath, show])

  // A file chosen before a rename is found at its path now.
  const pickedPath =
    picked?.kind === 'file'
      ? byFilePath.has(picked.path)
        ? picked.path
        : files.find((file) => file.oldPath === picked.path)?.path
      : undefined
  const active: Picked | null =
    picked?.kind === 'elsewhere' && elsewhere.length > 0
      ? picked
      : pickedPath !== undefined
        ? { kind: 'file', path: pickedPath }
        : ordered[0]
          ? { kind: 'file', path: ordered[0] }
          : elsewhere.length > 0
            ? { kind: 'elsewhere' }
            : null
  const activeFile = active?.kind === 'file' ? (byFilePath.get(active.path) ?? null) : null
  const viewedCount = files.reduce((sum, file) => sum + (isViewed(file) === 'viewed' ? 1 : 0), 0)

  // What the right side shows, and its scroller, which starts at the top for each new choice.
  const shownKey = activeFile ? `file:${activeFile.path}` : (active?.kind ?? '')
  const shownPath = activeFile ? activeFile.path : active?.kind === 'elsewhere' ? null : undefined
  const pane = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (pane.current) pane.current.scrollTop = 0
  }, [shownKey])
  const shown = useRef(shownPath)
  useLayoutEffect(() => {
    shown.current = shownPath
  })
  const layout = useMemo<LandingLayout>(
    () => ({
      layout: 'split',
      fileOf: (path) =>
        shown.current !== undefined && shown.current === path
          ? ((pane.current?.firstElementChild as HTMLElement | null) ?? null)
          : null,
      pathOf: (element) =>
        pane.current?.contains(element) && shown.current !== undefined ? shown.current : undefined,
      reserve: () => 0,
    }),
    [],
  )
  useNoteReading(pane, layout, reading)
  // Back from the list, what was read there shows once chosen above; else only what shows now.
  const [back, clearBack] = useReturn(pane, reading, (taken) =>
    state.jump
      ? false
      : taken.layout === 'list'
        ? taken.path === null
          ? elsewhere.length > 0
          : byFilePath.has(taken.path)
        : taken.path === shown.current,
  )
  useLayoutEffect(() => {
    if (jumpSeq) clearBack()
  }, [jumpSeq, clearBack])
  const jumpTarget = useMemo<LandTarget | null>(
    () =>
      jump
        ? {
            key: `jump:${jump.seq}`,
            path: jump.path,
            threadId: jump.threadId,
            line: null,
            offset: null,
            report: true,
          }
        : null,
    [jump],
  )
  const signals = useLanding(pane, layout, jumpTarget ?? back, threadsReady, (done, how) => {
    if (jump && done.key === jumpTarget?.key) {
      const missed = how === 'missed' && jump.threadId
      end(jump.seq, missed ? { threadId: jump.threadId!, path: jump.path ?? '' } : null)
    } else if (done.key === back?.key) clearBack()
  })

  const maxLeft = Math.max(
    SPLIT_BOUNDS.prLeft.min,
    Math.min(SPLIT_BOUNDS.prLeft.max, Math.floor(width - MIN_RIGHT_WIDTH)),
  )
  const left = Math.min(prefs.splits.prLeft, maxLeft)
  useLayoutEffect(() => {
    splitRef.current?.style.setProperty('--kg-p-left', `${left * scale}px`)
  }, [left, scale])
  const liveResize = useCallback(
    (next: number) => splitRef.current?.style.setProperty('--kg-p-left', `${next * scale}px`),
    [scale],
  )

  const markViewed = (file: ReferencePullFile, viewed: boolean) => {
    setFilesViewed(hostId, url, [file], viewed)
    if (!viewed) return
    // On to the next file not viewed yet, as reading a change goes.
    const at = ordered.indexOf(file.path)
    const next = [...ordered.slice(at + 1), ...ordered.slice(0, at)].find((path) => {
      const other = byFilePath.get(path)
      return other && isViewed(other) !== 'viewed'
    })
    if (next) setPicked({ kind: 'file', path: next })
  }

  return (
    <div
      ref={splitRef}
      style={{ '--kg-p-left': `${left * scale}px` } as CSSProperties}
      className="flex min-h-0 flex-1 overflow-hidden"
    >
      <div className="kg-max-pr-left flex min-h-0 shrink-0 flex-col overflow-hidden">
        <div className="flex h-8 shrink-0 items-center border-b border-(--git-line) px-3">
          <FilesCount files={files} total={total} viewed={viewedCount} />
        </div>
        {notes}
        {elsewhere.length > 0 && (
          <div ref={gitRowsGlide} className="kg-list shrink-0 px-1.5 pt-1">
            <div className="kg-row" data-selected={active?.kind === 'elsewhere' || undefined}>
              <GitRowMain onClick={() => setPicked({ kind: 'elsewhere' })}>
                <Glyph icon={Comment01Icon} size={15} className="shrink-0 text-tertiary" />
                <span className="min-w-0 flex-1 truncate text-ui text-primary">
                  {t('thread.files.elsewhere')}
                </span>
                <span className="shrink-0 text-small text-tertiary tabular">
                  {elsewhere.length}
                </span>
              </GitRowMain>
            </div>
          </div>
        )}
        {files.length === 0 ? (
          <p className="px-3 py-6 text-center text-small text-tertiary">
            {t('thread.files.empty')}
          </p>
        ) : (
          <GitFileTree
            files={changed}
            mode="tree"
            selectedFilePath={activeFile?.path ?? null}
            onSelectKey={(_key, file) => {
              if (file) setPicked({ kind: 'file', path: file.path })
            }}
            onOpenFile={(file) => setPicked({ kind: 'file', path: file.path })}
            fileMuted={(file) => {
              const each = byFilePath.get(file.path)
              return !!each && isViewed(each) === 'viewed'
            }}
            fileComments={(file) => byFile.get(file.path)?.length ?? 0}
            resetKey={url}
            aria-label={t('thread.files.list')}
          />
        )}
      </div>
      <GitSplitDivider
        orientation="vertical"
        edge="prev"
        size={left}
        min={SPLIT_BOUNDS.prLeft.min}
        max={maxLeft}
        defaultSize={SPLIT_BOUNDS.prLeft.defaultSize}
        scale={scale}
        onLiveResize={liveResize}
        onCommit={(next) => setMaximizedSplit('prLeft', next)}
        aria-label={t('thread.files.resize')}
      />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-(--bg-app)">
        {activeFile ? (
          <FileHead
            file={activeFile}
            threads={byFile.get(activeFile.path)?.length ?? 0}
            mark={isViewed(activeFile)}
            onViewed={(viewed) => markViewed(activeFile, viewed)}
          />
        ) : active?.kind === 'elsewhere' ? (
          <div className="flex h-9 shrink-0 items-center gap-2 border-b border-(--git-line) px-3.5">
            <Glyph icon={Comment01Icon} size={15} className="shrink-0 text-tertiary" />
            <span className="min-w-0 truncate text-control font-medium text-primary">
              {t('thread.files.elsewhere')}
            </span>
          </div>
        ) : null}
        {/* One scroller for whatever is shown, so a jump under way keeps it as the choice changes. */}
        <div
          ref={pane}
          className={cn(
            'min-h-0 flex-1 overflow-auto overscroll-contain',
            !activeFile && active?.kind !== 'elsewhere' && 'hidden',
          )}
        >
          <LandingContext value={signals}>
            {activeFile ? (
              <PullFileDiff
                key={activeFile.path}
                file={activeFile}
                threads={byFile.get(activeFile.path) ?? null}
                hostId={hostId}
                url={url}
                diffStyle={diffStyle}
                eager
              />
            ) : active?.kind === 'elsewhere' ? (
              <ThreadList threads={elsewhere} hostId={hostId} url={url} />
            ) : null}
          </LandingContext>
        </div>
        {!activeFile && active?.kind !== 'elsewhere' && (
          <div className="kg-pr-empty">
            <b className="kg-pr-empty__title">{t('thread.files.empty')}</b>
          </div>
        )}
      </div>
    </div>
  )
}

function FileHead({
  file,
  threads,
  mark,
  onViewed,
}: {
  file: ReferencePullFile
  threads: number
  mark: ViewedMark
  onViewed: (viewed: boolean) => void
}) {
  const { t } = useTranslation('git')
  const { name, dir } = splitPath(file.path)
  return (
    <div
      className="flex h-9 shrink-0 items-center gap-2 border-b border-(--git-line) pr-1.5 pl-3.5"
      title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
    >
      <FileTypeIcon path={file.path} className="size-4 shrink-0" />
      <span
        className={cn(
          'shrink-0 truncate text-control font-medium text-primary',
          file.status === 'deleted' && 'text-tertiary line-through',
        )}
      >
        {name}
      </span>
      <span className="min-w-0 flex-1 truncate text-small text-tertiary">{dir}</span>
      {threads > 0 && (
        <span
          className="inline-flex shrink-0 items-center gap-0.5 text-small text-tertiary tabular"
          title={t('thread.files.threads', { count: threads })}
        >
          <Glyph icon={Comment01Icon} size={12} />
          {threads}
        </span>
      )}
      <LineCounts insertions={file.additions} deletions={file.deletions} />
      <DiffStyleToggle />
      <ViewedToggle mark={mark} wide onToggle={(viewed) => onViewed(viewed)} />
    </div>
  )
}
