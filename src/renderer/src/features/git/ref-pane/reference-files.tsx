import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Comment01Icon,
  LinkSquare02Icon,
  MinusSignSquareIcon,
  PlusSignSquareIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PullRequestDiscussionThread } from '@shared/git-discussions'
import type { ReferencePullFile } from '@shared/git-thread'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { openSessionLink } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { useUiScale } from '@renderer/lib/ui-scale'
import { useFileDiffStyle } from '@renderer/stores/diff-style'
import { i18n } from '@renderer/lib/i18n'
import { useGitStore } from '@renderer/stores/git'
import {
  loadPullPart,
  referenceReplyDraftKey,
  replyToReferenceThread,
  setFilesViewed,
} from '@renderer/stores/reference-threads'
import { GitIconButton } from '../parts/button'
import { LineCounts } from '../parts/counts'
import { GitFileLabel, GitRowMain } from '../parts/list'
import { gitRowsGlide, moveInGitList } from '../parts/list-rows'
import { DiffStyleToggle } from './reference-diff-style'
import { PullFileDiff, ThreadList } from './reference-file-diff'
import { FilesCount, ViewedToggle } from './reference-files-count'
import { ReferenceFilesSplit } from './reference-files-split'
import {
  ELSEWHERE,
  LandingContext,
  useLanding,
  useNoteReading,
  useReturn,
  type LandingLayout,
  type LandTarget,
} from './reference-landing'
import { PullPartFailed } from './reference-pull-failed'
import { ReferenceReplyContext, type ReferenceReply } from './reference-reply'
import {
  useFileThreads,
  usePullPart,
  useShownJump,
  useViewed,
  type FileThreads,
  type ShownJump,
  type ViewedMark,
} from './reference-pull-data'
import {
  threadExpanded,
  ThreadFoldContext,
  type ReferenceReading,
  type ThreadFold,
} from './use-reference-reading'

// Narrower than this, a maximized tab lists its files over their diffs instead of beside them.
const SPLIT_WIDTH = 640
// Wider than this, a diff in the list may show the old and new file side by side.
const SIDE_BY_SIDE_WIDTH = 720
const NO_FILES: ReadonlySet<string> = new Set()

/**
 * The files a pull request changes: a compact list whose rows open their diffs, with the review
 * threads on their lines, or a file tree beside one diff when the tab is maximized and wide. Where
 * the reader is stays with the tab, so it survives a change of layout or a trip to another view.
 * A thread is answered from here where GitHub allows it; a viewed mark stays on this device.
 */
export function ReferenceFiles({
  hostId,
  url,
  changedFiles,
  maximized,
  reading,
}: {
  hostId: string | null
  /** The pull request's address, as its conversation gave it. */
  url: string
  /** How many files GitHub says it changes. */
  changedFiles: number
  maximized: boolean
  reading: ReferenceReading
}) {
  const { t } = useTranslation('git')
  const filesPart = usePullPart(hostId, url, 'files')
  const threadsPart = usePullPart(hostId, url, 'threads')
  const data = filesPart?.data ?? null
  const threads = threadsPart?.data?.threads
  const fileThreads = useFileThreads(threads, data?.files)
  const shownJump = useShownJump(reading.state.jump, data?.files)
  const root = useRef<HTMLDivElement>(null)
  const width = useLogicalWidth(root)
  const filesUrl = `${url}/files`
  const { state, expand, dismissMissed } = reading
  const folds = state.expanded
  const fold = useMemo<ThreadFold>(
    () => ({ expanded: (thread) => threadExpanded(folds, thread), setExpanded: expand }),
    [folds, expand],
  )
  // Replies go up as the account gh uses, drafted apart for each account, and read the threads
  // again once sent; short of a known account nothing is sent and the draft stays.
  const account = useGitStore((s) => {
    const gh = s.byHost[hostId ?? '']?.tools?.gh
    return gh?.state === 'ready' ? gh.account : null
  })
  const reply = useMemo<ReferenceReply>(
    () => (threadId) => ({
      draftKey: referenceReplyDraftKey(hostId, account ?? '', url, threadId),
      send: async (text) => {
        if (!account) throw new Error(i18n.t('git:thread.accountUnknown'))
        await replyToReferenceThread(hostId, url, account, threadId, text)
      },
    }),
    [hostId, url, account],
  )
  const missed = state.missed
  const missedUrl = missed
    ? (threads?.find((each) => each.id === missed.threadId)?.comments[0]?.url ?? filesUrl)
    : null

  let body: ReactNode
  if (!data) {
    body = filesPart?.error ? (
      <div className="px-3.5 pt-3">
        <PullPartFailed
          title={t('thread.files.failed')}
          error={filesPart.error}
          busy={filesPart.loading}
          onRetry={() => void loadPullPart(hostId, url, 'files', true)}
          onOpen={() => openSessionLink(filesUrl, null, { destination: 'browser' })}
        />
      </div>
    ) : (
      <FilesSkeleton />
    )
  } else if (width === 0) {
    // Until its width is known, neither layout is chosen, so neither shows for nothing.
    body = null
  } else {
    const shownAll = !data.truncated && data.files.length >= changedFiles
    const notes = (
      <FilesNotes
        refreshError={filesPart?.error?.message ?? null}
        // A refresh that failed says so too, over the threads read before it.
        threadsError={threadsPart?.error?.message ?? null}
        shown={shownAll ? null : { count: data.files.length, total: changedFiles }}
        threadsTruncated={!!threadsPart?.data?.truncated}
        missed={missedUrl}
        onDismissMissed={dismissMissed}
        onOpen={(link) => openSessionLink(link ?? filesUrl, null, { destination: 'browser' })}
      />
    )
    const threadsReady = !!threadsPart?.data
    body =
      maximized && width >= SPLIT_WIDTH ? (
        <ReferenceFilesSplit
          hostId={hostId}
          url={url}
          files={data.files}
          total={changedFiles || data.files.length}
          threads={fileThreads}
          threadsReady={threadsReady}
          jump={shownJump}
          reading={reading}
          width={width}
          notes={notes}
        />
      ) : (
        <FileList
          hostId={hostId}
          url={url}
          files={data.files}
          total={changedFiles || data.files.length}
          empty={shownAll && data.files.length === 0}
          threads={fileThreads}
          threadsReady={threadsReady}
          jump={shownJump}
          reading={reading}
          sideBySide={width >= SIDE_BY_SIDE_WIDTH}
          notes={notes}
        />
      )
  }
  return (
    <ThreadFoldContext value={fold}>
      <ReferenceReplyContext value={reply}>
        <div ref={root} className="flex min-h-0 flex-1 flex-col">
          {body}
        </div>
      </ReferenceReplyContext>
    </ThreadFoldContext>
  )
}

/** An element's width in the interface's own pixels, as it changes. */
function useLogicalWidth(ref: RefObject<HTMLElement | null>): number {
  const scale = useUiScale()
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    // A view hidden for a while keeps the width it last had, and so its layout.
    const measure = () => {
      if (node.clientWidth > 0) setWidth(node.clientWidth)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [ref])
  return width / (scale > 0 ? scale : 1)
}

/** Whether `file` is open, by its path now or, renamed since, the one it was opened at. */
function isOpenIn(open: ReadonlySet<string>, file: ReferencePullFile): boolean {
  return open.has(file.path) || (file.oldPath !== null && open.has(file.oldPath))
}

function FileList({
  hostId,
  url,
  files,
  total,
  empty,
  threads: { byFile, elsewhere },
  threadsReady,
  jump,
  reading,
  sideBySide,
  notes,
}: {
  hostId: string | null
  url: string
  files: readonly ReferencePullFile[]
  total: number
  empty: boolean
  threads: FileThreads
  threadsReady: boolean
  jump: ShownJump | null
  reading: ReferenceReading
  sideBySide: boolean
  notes: ReactNode
}) {
  const { t } = useTranslation('git')
  const scroller = useRef<HTMLDivElement>(null)
  const isViewed = useViewed(hostId, url)
  const chosenStyle = useFileDiffStyle((s) => s.style)
  const diffStyle = sideBySide ? chosenStyle : 'unified'
  const { state, toggle, fold, openSingle, listShown, show, end } = reading
  const elsewhereOpen = state.elsewhereOpen
  // The files open now, by their paths now, whatever path each was opened at.
  const open = useMemo(
    () => new Set(files.filter((file) => isOpenIn(state.openPaths, file)).map((f) => f.path)),
    [files, state.openPaths],
  )

  // A single file opens by itself, once; with more, every file starts folded to a row.
  const single = files.length === 1 && files[0]!.patch !== null ? files[0]!.path : null
  useLayoutEffect(() => {
    if (single) openSingle(single)
  }, [single, openSingle])
  // The file the split layout chose last opens here too.
  useLayoutEffect(() => listShown(), [listShown])
  // A jump opens the file it goes to, or the conversations on no file listed.
  const jumpSeq = jump?.seq ?? 0
  const jumpPath = jump ? jump.path : undefined
  useLayoutEffect(() => {
    if (!jumpSeq || jumpPath === undefined) return
    show(jumpSeq, jumpPath === null ? { kind: 'elsewhere' } : { kind: 'file', path: jumpPath })
  }, [jumpSeq, jumpPath, show])

  const layout = useMemo<LandingLayout>(
    () => ({
      layout: 'list',
      fileOf: (path) =>
        scroller.current?.querySelector<HTMLElement>(
          `[data-ref-file="${CSS.escape(path ?? ELSEWHERE)}"]`,
        ) ?? null,
      pathOf: (element) => {
        const file = element.closest<HTMLElement>('[data-ref-file]')?.dataset.refFile
        return file === undefined ? undefined : file === ELSEWHERE ? null : file
      },
      // A file's row pins over the list while its body is read.
      reserve: () =>
        scroller.current?.querySelector('[data-ref-file] > .kg-row')?.getBoundingClientRect()
          .height ?? 0,
    }),
    [],
  )
  useNoteReading(scroller, layout, reading)
  const [back, clearBack] = useReturn(scroller, reading, (anchor) =>
    state.jump
      ? false
      : anchor.path === null
        ? state.elsewhereOpen || (state.pickedInSplit && state.picked?.kind === 'elsewhere')
        : state.openPaths.has(anchor.path) ||
          (state.pickedInSplit &&
            state.picked?.kind === 'file' &&
            state.picked.path === anchor.path),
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
  const target = jumpTarget ?? back
  const signals = useLanding(scroller, layout, target, threadsReady, (done, how) => {
    if (jump && done.key === jumpTarget?.key) {
      const missed = how === 'missed' && jump.threadId
      end(jump.seq, missed ? { threadId: jump.threadId!, path: jump.path ?? '' } : null)
    } else if (done.key === back?.key) clearBack()
  })

  const viewedCount = files.reduce((sum, file) => sum + (isViewed(file) === 'viewed' ? 1 : 0), 0)
  const anyOpen = open.size > 0
  // The file last marked, where a Shift-click's range starts.
  const anchor = useRef<string | null>(null)
  const markViewed = useCallback(
    (file: ReferencePullFile, viewed: boolean, range: boolean) => {
      let marked: readonly ReferencePullFile[] = [file]
      const from = range && anchor.current ? files.findIndex((f) => f.path === anchor.current) : -1
      const to = files.indexOf(file)
      if (from !== -1 && to !== -1) {
        marked = files.slice(Math.min(from, to), Math.max(from, to) + 1)
      }
      anchor.current = file.path
      setFilesViewed(hostId, url, marked, viewed)
      // A file just viewed folds away, as reading a change goes.
      if (viewed)
        fold(marked.flatMap((each) => (each.oldPath ? [each.path, each.oldPath] : [each.path])))
    },
    [hostId, url, files, fold],
  )
  const stuck = useStuckFile(scroller, open)
  const stuckFile = stuck ? (files.find((file) => file.path === stuck) ?? null) : null
  // A pinned file that folds puts its row back at the top, where its diff was being read.
  const alignRow = (path: string) => {
    const node = scroller.current
    const row = node?.querySelector<HTMLElement>(`[data-ref-file="${CSS.escape(path)}"]`)
    if (node && row) {
      node.scrollTop += row.getBoundingClientRect().top - node.getBoundingClientRect().top
    }
  }
  const foldStuck = () => {
    if (!stuck) return
    alignRow(stuck)
    toggle(stuck)
  }
  const markStuck = (file: ReferencePullFile, viewed: boolean, range: boolean) => {
    if (viewed) alignRow(file.path)
    markViewed(file, viewed, range)
  }

  return (
    <LandingContext value={signals}>
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-(--git-line) pr-1.5 pl-3.5">
        <FilesCount files={files} total={total} viewed={viewedCount} />
        <span className="flex-1" />
        {sideBySide && <DiffStyleToggle />}
        {files.some((file) => file.patch !== null) && (
          <GitIconButton
            icon={anyOpen ? MinusSignSquareIcon : PlusSignSquareIcon}
            label={anyOpen ? t('thread.files.collapseAll') : t('thread.files.expandAll')}
            onClick={() =>
              reading.open(
                anyOpen
                  ? NO_FILES
                  : new Set(files.filter((file) => file.patch !== null).map((file) => file.path)),
              )
            }
          />
        )}
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        {stuckFile && (
          <div ref={gitRowsGlide} className="kg-list kg-ref-stuck" onKeyDown={moveInGitList}>
            <FileRow
              file={stuckFile}
              threads={byFile.get(stuckFile.path)?.length ?? 0}
              open
              mark={isViewed(stuckFile)}
              onToggle={foldStuck}
              onViewed={markStuck}
            />
          </div>
        )}
        <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-3">
          {notes}
          {empty && (
            <p className="px-3.5 py-6 text-center text-small text-tertiary">
              {t('thread.files.empty')}
            </p>
          )}
          {/* Conversations on files no longer changed still show when no file is. */}
          {(!empty || elsewhere.length > 0) && (
            <div ref={gitRowsGlide} className="kg-list py-1" onKeyDown={moveInGitList}>
              {elsewhere.length > 0 && (
                <div className="kg-ref-file" data-ref-file={ELSEWHERE}>
                  <div className="kg-row mx-1.5">
                    <GitRowMain
                      aria-expanded={elsewhereOpen}
                      onClick={() => reading.setElsewhereOpen(!elsewhereOpen)}
                    >
                      <Glyph
                        icon={elsewhereOpen ? ArrowDown01Icon : ArrowRight01Icon}
                        size={12}
                        className="shrink-0 text-placeholder"
                      />
                      <Glyph icon={Comment01Icon} size={15} className="shrink-0 text-tertiary" />
                      <span className="min-w-0 flex-1 truncate text-ui text-primary">
                        {t('thread.files.elsewhere')}
                      </span>
                      <span className="shrink-0 text-small text-tertiary tabular">
                        {elsewhere.length}
                      </span>
                    </GitRowMain>
                  </div>
                  {elsewhereOpen && (
                    <div className="kg-ref-file__body">
                      <ThreadList threads={elsewhere} hostId={hostId} url={url} />
                    </div>
                  )}
                </div>
              )}
              {files.map((file) => (
                <FileItem
                  key={file.path}
                  file={file}
                  threads={byFile.get(file.path) ?? null}
                  hostId={hostId}
                  url={url}
                  open={open.has(file.path)}
                  eager={target?.path === file.path}
                  mark={isViewed(file)}
                  diffStyle={diffStyle}
                  onToggle={toggle}
                  onViewed={markViewed}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </LandingContext>
  )
}

const FileItem = memo(function FileItem({
  file,
  threads,
  hostId,
  url,
  open,
  eager,
  mark,
  diffStyle,
  onToggle,
  onViewed,
}: {
  file: ReferencePullFile
  threads: readonly PullRequestDiscussionThread[] | null
  hostId: string | null
  url: string
  open: boolean
  eager: boolean
  mark: ViewedMark
  diffStyle: 'split' | 'unified'
  onToggle: (path: string) => void
  onViewed: (file: ReferencePullFile, viewed: boolean, range: boolean) => void
}) {
  return (
    <div
      className="kg-ref-file"
      data-ref-file={file.path}
      data-open={open || undefined}
      data-viewed={mark === 'viewed' || undefined}
    >
      <FileRow
        file={file}
        threads={threads?.length ?? 0}
        open={open}
        mark={mark}
        onToggle={() => onToggle(file.path)}
        onViewed={onViewed}
      />
      {open && (
        <div className="kg-ref-file__body">
          <PullFileDiff
            file={file}
            threads={threads}
            hostId={hostId}
            url={url}
            diffStyle={diffStyle}
            eager={eager}
          />
        </div>
      )}
    </div>
  )
})

/** A file's row: it folds or opens the diff, and says what it changes and whether it was read. */
function FileRow({
  file,
  threads,
  open,
  mark,
  onToggle,
  onViewed,
}: {
  file: ReferencePullFile
  threads: number
  open: boolean
  mark: ViewedMark
  onToggle: () => void
  onViewed: (file: ReferencePullFile, viewed: boolean, range: boolean) => void
}) {
  const { t } = useTranslation('git')
  return (
    <div className="kg-row mx-1.5">
      <GitRowMain
        aria-expanded={open}
        onClick={onToggle}
        title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
      >
        <Glyph
          icon={open ? ArrowDown01Icon : ArrowRight01Icon}
          size={12}
          className="shrink-0 text-placeholder"
        />
        <GitFileLabel path={file.path} status={file.status} />
      </GitRowMain>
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
      <ViewedToggle mark={mark} onToggle={(viewed, range) => onViewed(file, viewed, range)} />
    </div>
  )
}

/**
 * The open file whose row has scrolled out of view while its diff is still in it, so its row can
 * stay pinned over the list; null when there is none.
 */
function useStuckFile(
  scroller: RefObject<HTMLDivElement | null>,
  open: ReadonlySet<string>,
): string | null {
  const [stuck, setStuck] = useState<string | null>(null)
  useEffect(() => {
    const node = scroller.current
    if (!node || open.size === 0) return
    let frame = 0
    const measure = () => {
      frame = 0
      const top = node.getBoundingClientRect().top
      let found: string | null = null
      for (const item of node.querySelectorAll<HTMLElement>('[data-ref-file][data-open]')) {
        const box = item.getBoundingClientRect()
        const row = item.firstElementChild?.getBoundingClientRect().height ?? 0
        // Pinned once its row is under the top edge, until its diff's end rises past the row.
        if (box.top < top - 1 && box.bottom > top + row) {
          found = item.dataset.refFile ?? null
          break
        }
        if (box.top >= top) break
      }
      setStuck(found)
    }
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    frame = requestAnimationFrame(measure)
    node.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      node.removeEventListener('scroll', onScroll)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [scroller, open])
  return stuck && open.has(stuck) ? stuck : null
}

/** What the list leaves out and why, above the files. */
function FilesNotes({
  refreshError,
  threadsError,
  shown,
  threadsTruncated,
  missed,
  onDismissMissed,
  onOpen,
}: {
  refreshError: string | null
  threadsError: string | null
  shown: { count: number; total: number } | null
  threadsTruncated: boolean
  /** Where on GitHub the conversation a jump missed is, when one did. */
  missed: string | null
  onDismissMissed: () => void
  onOpen: (link: string | null) => void
}) {
  const { t } = useTranslation(['git', 'common'])
  if (!refreshError && !threadsError && !shown && !threadsTruncated && !missed) return null
  return (
    <div className="flex flex-col gap-1 border-b border-(--git-line) px-3.5 py-2 text-small">
      {refreshError && (
        <p role="alert" className="break-words text-warning">
          {t('thread.refreshFailed', { error: refreshError })}
        </p>
      )}
      {threadsError && (
        <p role="alert" className="break-words text-warning">
          {t('thread.files.threadsFailed', { error: threadsError })}
        </p>
      )}
      {missed && (
        <p role="status" className="flex flex-wrap items-center gap-x-2 text-warning">
          <span>{t('thread.files.jumpMissed')}</span>
          <button
            type="button"
            onClick={() => onOpen(missed)}
            className="inline-flex items-center gap-1 rounded-sm text-link underline-offset-2 focus-ring hover:underline"
          >
            {t('thread.openOnGitHub')}
            <Glyph icon={LinkSquare02Icon} size={12} />
          </button>
          <button
            type="button"
            onClick={onDismissMissed}
            className="rounded-sm text-tertiary underline-offset-2 focus-ring hover:underline"
          >
            {t('common:actions.dismiss')}
          </button>
        </p>
      )}
      {(shown || threadsTruncated) && (
        <p className="flex flex-wrap items-center gap-x-2 text-tertiary">
          <span>
            {shown
              ? t('thread.files.more', { shown: shown.count, total: shown.total })
              : t('thread.files.threadsMore')}
          </span>
          <button
            type="button"
            onClick={() => onOpen(null)}
            className="inline-flex items-center gap-1 rounded-sm text-link underline-offset-2 focus-ring hover:underline"
          >
            {t('thread.openOnGitHub')}
            <Glyph icon={LinkSquare02Icon} size={12} />
          </button>
        </p>
      )}
    </div>
  )
}

function FilesSkeleton() {
  return (
    <div className="flex flex-col gap-2.5 px-3.5 py-3" aria-busy>
      <Skeleton className="h-4 w-2/5" />
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="flex items-center gap-2">
          <Skeleton className="size-4" />
          <Skeleton className="h-3.5 w-1/2" />
          <span className="flex-1" />
          <Skeleton className="h-3.5 w-10" />
        </div>
      ))}
    </div>
  )
}
