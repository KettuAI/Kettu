import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { DiffLineAnnotation } from '@pierre/diffs'
import { useTranslation } from 'react-i18next'
import type { PullRequestDiscussionThread } from '@shared/git-discussions'
import type { ReferencePullFile } from '@shared/git-thread'
import { toUnifiedLineAnnotations } from '@renderer/features/files/diff-discussions'
import { FilesDiff } from '@renderer/features/files/files-diff'
import { parseUnifiedFileDiff } from '@renderer/features/session/markdown/structured-diff'
import type { DiffStyle } from '@renderer/stores/diff-style'
import { PrDiscussionThread } from '../pane/pr-discussion-thread'
import { useLandingSignals } from './reference-landing'
import { ReferenceReplyContext, type ReferenceReply } from './reference-reply'
import { anchorPatchThreads } from './reference-pull-data'
import { SpanningNotes } from './reference-spanning-notes'
import { ThreadFoldContext } from './use-reference-reading'

// A file whose patch has more lines than this waits with a placeholder no taller than it.
const WAIT_LINES = 400
// How far ahead of the view a file's diff is drawn, so scrolling seldom meets a blank.
const DRAW_AHEAD = '800px 0px'
const NO_THREADS: readonly PullRequestDiscussionThread[] = []

// Without a way to answer from the tab, a thread offers none, rather than the project's own.
function answerable(
  thread: PullRequestDiscussionThread,
  reply: ReferenceReply | null,
): PullRequestDiscussionThread {
  return reply || !thread.canReply ? thread : { ...thread, canReply: false }
}

/** How many lines a patch has. */
function lineCount(patch: string | null): number {
  if (!patch) return 0
  let lines = 1
  for (let i = 0; i < patch.length; i++) if (patch.charCodeAt(i) === 10) lines++
  return lines
}

// The patch with the headers a parser needs; GitHub gives the hunks alone.
function patchText(file: ReferencePullFile): string {
  const before = file.oldPath ?? file.path
  const from = file.status === 'added' ? '/dev/null' : `a/${before}`
  const to = file.status === 'deleted' ? '/dev/null' : `b/${file.path}`
  return `diff --git a/${before} b/${file.path}\n--- ${from}\n+++ ${to}\n${file.patch}\n`
}

/**
 * One file's diff as GitHub gave it, with the review threads on its lines, drawn once it nears the
 * view. A thread is answered from here where GitHub allows it, and resolved only on GitHub.
 */
export function PullFileDiff({
  file,
  threads,
  hostId,
  url,
  diffStyle,
  eager = false,
}: {
  file: ReferencePullFile
  threads: readonly PullRequestDiscussionThread[] | null
  hostId: string | null
  url: string
  diffStyle: DiffStyle
  /** Drawn at once, far from the view or not, as the file a jump or a return goes to. */
  eager?: boolean
}) {
  const { t } = useTranslation('git')
  const box = useRef<HTMLDivElement>(null)
  const signals = useLandingSignals()
  const fold = useContext(ThreadFoldContext)
  const reply = useContext(ReferenceReplyContext)
  // Without an observer to say when it nears the view, a diff is drawn at once.
  const [nearView, setNear] = useState(() => typeof IntersectionObserver === 'undefined')
  const near = nearView || eager
  const lines = useMemo(() => lineCount(file.patch), [file.patch])

  useEffect(() => {
    const node = box.current
    if (!node || near) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true)
      },
      { rootMargin: DRAW_AHEAD },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [near])

  const fileDiff = useMemo(
    () =>
      near && file.patch !== null
        ? parseUnifiedFileDiff(file.path, patchText(file), file.oldPath)
        : null,
    [near, file],
  )
  const { anchored, loose } = useMemo(
    () => anchorPatchThreads(threads ?? NO_THREADS, fileDiff),
    [threads, fileDiff],
  )
  const lineAnnotations = useMemo(
    () => (anchored.length > 0 ? toUnifiedLineAnnotations(anchored) : undefined),
    [anchored],
  )
  const renderNote = useCallback(
    (thread: PullRequestDiscussionThread) => (
      <PrDiscussionThread
        projectPath=""
        hostId={hostId}
        prUrl={url}
        thread={answerable(thread, reply)}
        foldWhenResolved
        expanded={fold?.expanded(thread)}
        onExpandedChange={(open) => fold?.setExpanded(thread.id, open)}
        reply={reply?.(thread.id)}
      />
    ),
    [hostId, url, fold, reply],
  )
  // Side by side, a thread spans both sides over a slot the diff keeps for it under its line.
  const spanning = diffStyle === 'split'
  const spanned = useMemo(
    () => (spanning ? anchored.map((item) => item.thread) : NO_THREADS),
    [spanning, anchored],
  )
  const placeSpanning = useRef<(() => void) | null>(null)
  const renderAnnotation = useCallback(
    (annotation: DiffLineAnnotation<PullRequestDiscussionThread>) => {
      const thread = annotation.metadata
      if (!thread) return null
      if (spanning) return <div className="kg-ref-slot" data-ref-slot={thread.id} />
      return (
        <div className="kg-ref-note" data-ref-thread={thread.id} ref={signals?.ping ?? undefined}>
          {renderNote(thread)}
        </div>
      )
    },
    [spanning, signals, renderNote],
  )

  // What scrolls to a thread hears when the diff is drawn, or that there is none to draw; threads
  // spanning both sides are laid out first, so it finds them in their places.
  const path = file.path
  const onDrawn = useCallback(() => {
    placeSpanning.current?.()
    signals?.drawn(path, true)
  }, [signals, path])
  const nothingToDraw = file.patch === null || (near && fileDiff === null)
  useEffect(() => {
    if (!signals) return
    if (nothingToDraw) signals.drawn(path, true)
    return () => signals.drawn(path, false)
  }, [signals, path, nothingToDraw])

  // The box stays mounted whatever the patch, so a file whose patch comes later is still watched.
  // Threads off the patch's lines come first, where a diff drawn late cannot push them away.
  return (
    <div ref={box}>
      {(near || file.patch === null) && loose.length > 0 && (
        <ThreadList
          threads={loose}
          hostId={hostId}
          url={url}
          title={t('thread.files.offDiff', { count: loose.length })}
        />
      )}
      {file.patch === null ? (
        <p className="px-3.5 py-2.5 text-small text-tertiary">{t('thread.files.noPatch')}</p>
      ) : fileDiff ? (
        <div className="relative">
          <FilesDiff
            fileDiff={fileDiff}
            diffStyle={diffStyle}
            selectable={false}
            twoNumbers={false}
            lineAnnotations={lineAnnotations}
            renderAnnotation={lineAnnotations ? renderAnnotation : undefined}
            onDrawn={onDrawn}
            className="kg-preview-diff"
          />
          {spanned.length > 0 && (
            <SpanningNotes
              threads={spanned}
              renderNote={renderNote}
              ping={signals?.ping}
              placeRef={placeSpanning}
            />
          )}
        </div>
      ) : near ? (
        <p className="px-3.5 py-2.5 text-small text-tertiary">{t('thread.files.noPatch')}</p>
      ) : (
        <div
          aria-busy
          className="kg-ref-diff-wait"
          style={{ height: `calc(${Math.min(lines, WAIT_LINES)} * var(--kg-ref-line))` }}
        />
      )}
    </div>
  )
}

/**
 * Review threads no diff line here carries, each in a note with its place, so a jump finds them.
 * A thread is answered from here where GitHub allows it, and resolved only on GitHub.
 */
export function ThreadList({
  threads,
  hostId,
  url,
  title,
}: {
  threads: readonly PullRequestDiscussionThread[]
  hostId: string | null
  url: string
  title?: string
}) {
  const signals = useLandingSignals()
  const fold = useContext(ThreadFoldContext)
  const reply = useContext(ReferenceReplyContext)
  return (
    <div>
      {title && (
        <p className="border-b border-(--git-line) px-3.5 py-1.5 text-small text-tertiary">
          {title}
        </p>
      )}
      {threads.map((thread) => (
        <div key={thread.id} data-ref-thread={thread.id} ref={signals?.ping ?? undefined}>
          <PrDiscussionThread
            projectPath=""
            hostId={hostId}
            prUrl={url}
            thread={answerable(thread, reply)}
            showLocation
            foldWhenResolved
            expanded={fold?.expanded(thread)}
            onExpandedChange={(open) => fold?.setExpanded(thread.id, open)}
            reply={reply?.(thread.id)}
          />
        </div>
      ))}
    </div>
  )
}
