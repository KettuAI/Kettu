import '@renderer/styles/git.css'
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { LinkSquare02Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { githubReferenceOf } from '@shared/git'
import type { ReferenceThread } from '@shared/git-thread'
import { Trans } from '@renderer/components/trans'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { toast } from '@renderer/components/ui/toast'
import { LinkSessionContext, openSessionLink } from '@renderer/features/session/open-link'
import { cn } from '@renderer/lib/utils'
import {
  loadPullPart,
  loadThread,
  referenceHostOf,
  threadKeyOf,
  useReferenceThreadsStore,
  type PullPartName,
} from '@renderer/stores/reference-threads'
import { useGitStore } from '@renderer/stores/git'
import { panelSession } from '@renderer/stores/view-panel-keys'
import { CopyButton } from '../copy-button'
import { GitButton } from '../parts/button'
import { ChecksMark, ReferenceChecks } from './reference-checks'
import { ReferenceCommentBox } from './reference-comment-box'
import { ThreadView } from './reference-conversation'
import { ReferenceFiles } from './reference-files'
import { ReferenceBar, ReferenceTitle } from './reference-head'
import { checksIncomplete, checksUnfinished, type PullView } from './reference-pull-data'
import { useReferenceReading } from './use-reference-reading'

// How often checks still running are read again while a view shows them.
const CHECKS_POLL_MS = 20_000
// Reads of checks whose workflow runs could not be read, before they are left as they are.
const CHECKS_RETRIES = 3
// Scrolled this far down, the title folds away; back near the top, it returns.
const FOLD_AT = 24
const UNFOLD_AT = 4
// How long a view shown again waits for what it shows to be tall enough to scroll back.
const RETURN_MS = 3000

/** What each view reads, so a refresh reads it again. */
const VIEW_PARTS: Record<PullView, readonly PullPartName[]> = {
  conversation: ['threads', 'checks'],
  files: ['files', 'threads'],
  checks: ['checks'],
}

/**
 * A GitHub issue or pull request beside the session: its title, and for a pull request its
 * conversation, the files it changes and its checks, with a box to answer in.
 */
export default function ReferencePane({
  panel,
  projectPath,
  url,
  maximized,
}: {
  panel: string
  projectPath: string | null
  url: string
  maximized: boolean
}) {
  const { t } = useTranslation('git')
  const sessionId = panelSession(panel)
  const hostId = referenceHostOf(panel, projectPath)
  const key = threadKeyOf(hostId, url)
  const entry = useReferenceThreadsStore((s) => s.threads[key])
  const thread = entry?.thread ?? null

  // An entry forgotten, as when gh's account changes, is read again.
  const missing = entry === undefined
  useEffect(() => {
    void loadThread(hostId, url)
  }, [hostId, url, missing])

  const failure = entry?.error ?? null
  // Where the reader is, kept for this tab until it closes or gh's account changes. An account
  // unknown for a moment, as while the host looks again, is not a change.
  const ghNow = useGitStore((s) => {
    const gh = s.byHost[hostId ?? '']?.tools?.gh
    return gh ? `${gh.state}\u0000${gh.account ?? ''}` : null
  })
  const [ghKnown, setGhKnown] = useState(ghNow)
  if (ghNow !== null && ghNow !== ghKnown) setGhKnown(ghNow)
  const reading = useReferenceReading(panel, hostId, url, ghKnown)
  const chosen = reading.state.view
  // An issue has its conversation alone.
  const view: PullView =
    thread?.kind === 'pull' && chosen && Object.hasOwn(VIEW_PARTS, chosen)
      ? (chosen as PullView)
      : 'conversation'
  const pullUrl = thread?.kind === 'pull' ? thread.url : null
  const [refreshing, setRefreshing] = useState(false)

  const root = useRef<HTMLDivElement>(null)
  const titleBox = useRef<HTMLDivElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const folded = useFoldOnScroll(root, titleBox, view)
  useKeptScroll(scrollerRef, reading.scrollOf, reading.keepScroll, view === 'files' ? null : view)
  useChecksPolling(hostId, pullUrl, view !== 'files')

  // Picking a view by hand gives up a jump still under way. Both stay the same for the tab, so the
  // threads that take them are not drawn again with each render.
  const { setView: pickView, jump: jumpTo } = reading

  // A refresh reads the conversation and what the shown view adds to it. One that fails over a
  // shown conversation keeps it and says why.
  const refresh = () => {
    setRefreshing(true)
    const parts = pullUrl
      ? VIEW_PARTS[view].map((part) => loadPullPart(hostId, pullUrl, part, true))
      : []
    const read = loadThread(hostId, url, true).then(() => {
      const now = useReferenceThreadsStore.getState().threads[threadKeyOf(hostId, url)]
      if (now?.thread && now.error && !now.loading) {
        toast(t('thread.refreshFailed', { error: now.error.message }), undefined, {
          tone: 'warning',
        })
      }
    })
    void Promise.allSettled([read, ...parts]).then(() => setRefreshing(false))
  }

  const width = maximized ? 'mx-auto w-full max-w-3xl' : null

  return (
    // Links here are GitHub's, not a session's agent's, so none names a session as their author.
    <LinkSessionContext value={null}>
      <div ref={root} className="flex min-h-0 flex-1 flex-col">
        <ReferenceBar
          url={url}
          thread={thread}
          sessionId={sessionId}
          projectPath={projectPath}
          panel={panel}
          refreshing={refreshing || !!entry?.loading}
          onRefresh={refresh}
        />
        {thread && (
          <ReferenceTitle
            ref={titleBox}
            thread={thread}
            projectPath={projectPath}
            folded={folded}
            onFiles={() => pickView('files')}
          />
        )}
        {thread?.kind === 'pull' && (
          <PullViews thread={thread} hostId={hostId} view={view} onView={pickView} />
        )}
        {thread && view === 'files' ? (
          <ReferenceFiles
            hostId={hostId}
            url={thread.url}
            changedFiles={thread.pull?.changedFiles ?? 0}
            maximized={maximized}
            reading={reading}
          />
        ) : (
          <div
            key={view}
            ref={scrollerRef}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
          >
            <div className={cn('px-3.5 pt-3 pb-4', width)}>
              {thread ? (
                view === 'checks' ? (
                  <ReferenceChecks hostId={hostId} url={thread.url} />
                ) : (
                  <ThreadView
                    url={url}
                    thread={thread}
                    hostId={hostId}
                    onView={pickView}
                    onJump={jumpTo}
                    folds={reading.state.expanded}
                    onFold={reading.expand}
                  />
                )
              ) : failure ? (
                <ThreadFailed url={url} hostId={hostId} error={failure} />
              ) : (
                <ThreadSkeleton />
              )}
            </div>
          </div>
        )}
        {thread && view === 'conversation' && (
          <div data-ref-composer="" className={cn('w-full', maximized && 'mx-auto max-w-3xl')}>
            <ReferenceCommentBox hostId={hostId} url={url} locked={thread.locked} />
          </div>
        )}
      </div>
    </LinkSessionContext>
  )
}

/**
 * Whether the title is folded: a view scrolled down past a little folds it, and scrolling back to
 * the top brings it back. A view too short to scroll without it never folds it.
 */
function useFoldOnScroll(
  root: RefObject<HTMLElement | null>,
  title: RefObject<HTMLElement | null>,
  view: PullView,
): boolean {
  const [folded, setFolded] = useState(false)
  // Another view starts at its top, with the title shown.
  const [foldView, setFoldView] = useState(view)
  if (foldView !== view) {
    setFoldView(view)
    setFolded(false)
  }
  useLayoutEffect(() => {
    const node = root.current
    if (!node) return
    const tops = new WeakMap<Element, number>()
    const onScroll = (event: Event) => {
      const target = event.target
      // The answer box scrolls its own text, which is not the view's.
      if (!(target instanceof HTMLElement) || target.closest('[data-ref-composer]')) return
      const top = target.scrollTop
      const before = tops.get(target) ?? 0
      tops.set(target, top)
      // A sideways scroll, as of a wide diff, leaves the title as it is.
      if (top === before) return
      if (top <= UNFOLD_AT) {
        setFolded(false)
        return
      }
      const height = title.current?.offsetHeight ?? 0
      // Folding gives the view the title's room; it must still scroll past FOLD_AT after that.
      if (top > FOLD_AT && target.scrollHeight - target.clientHeight > height * 2 + FOLD_AT) {
        setFolded(true)
      }
    }
    node.addEventListener('scroll', onScroll, { capture: true, passive: true })
    return () => node.removeEventListener('scroll', onScroll, { capture: true })
  }, [root, title])
  return folded
}

/**
 * Keeps how far down `view` is scrolled for the tab, and scrolls back there as it shows again: at
 * once, and as what it shows grows, until the reader scrolls or it is there.
 */
function useKeptScroll(
  scrollerRef: RefObject<HTMLElement | null>,
  scrollOf: (view: string) => number,
  keepScroll: (view: string, top: number) => void,
  view: PullView | null,
): void {
  useLayoutEffect(() => {
    const node = scrollerRef.current
    if (!node || !view) return
    const want = scrollOf(view)
    let restoring = want > 0
    const settle = () => {
      if (!restoring) return
      node.scrollTop = want
      if (Math.abs(node.scrollTop - want) < 1) restoring = false
    }
    // The reader's own scroll ends the return; what a scroll lands on is kept from then on.
    const mine = () => {
      restoring = false
    }
    const onScroll = () => {
      if (!restoring) keepScroll(view, node.scrollTop)
    }
    settle()
    const inputs = ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const
    for (const input of inputs) node.addEventListener(input, mine, { passive: true })
    node.addEventListener('scroll', onScroll, { passive: true })
    const observer =
      typeof ResizeObserver === 'undefined' || !restoring ? null : new ResizeObserver(settle)
    const content = node.firstElementChild
    if (observer && content) observer.observe(content)
    const giveUp = window.setTimeout(mine, RETURN_MS)
    return () => {
      for (const input of inputs) node.removeEventListener(input, mine)
      node.removeEventListener('scroll', onScroll)
      observer?.disconnect()
      window.clearTimeout(giveUp)
    }
  }, [scrollerRef, scrollOf, keepScroll, view])
}

/**
 * Reads checks again every little while as long as some are unfinished and a view shows them, and
 * a few times, further apart each time, when the workflow runs could not be read.
 */
function useChecksPolling(hostId: string | null, url: string | null, active: boolean): void {
  const mode = useReferenceThreadsStore((s): 'live' | 'retry' | null => {
    const checks = url ? s.pulls[threadKeyOf(hostId, url)]?.checks.data : undefined
    if (!checks) return null
    if (checksUnfinished(checks)) return 'live'
    return checks.workflowsUnread ? 'retry' : null
  })
  // The next read waits for the last to end, however slow, so reads never pile up.
  useEffect(() => {
    if (!url || !active || !mode) return
    let timer = 0
    let stopped = false
    let tries = 0
    // Only a read of its own counts as a try, not one joined or skipped, nor a hidden window's.
    const wait = () => {
      if (stopped || (mode === 'retry' && tries >= CHECKS_RETRIES)) return
      const delay = mode === 'retry' ? CHECKS_POLL_MS * 2 ** tries : CHECKS_POLL_MS
      timer = window.setTimeout(read, delay)
    }
    const read = () => {
      if (document.visibilityState === 'visible') {
        void loadPullPart(hostId, url, 'checks', true, true)
          .then((sent) => {
            if (sent) tries++
          })
          .finally(wait)
      } else {
        wait()
      }
    }
    wait()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [hostId, url, active, mode])
}

/** The views of a pull request: its conversation, the files it changes and its checks. */
function PullViews({
  thread,
  hostId,
  view,
  onView,
}: {
  thread: ReferenceThread
  hostId: string | null
  view: PullView
  onView: (view: PullView) => void
}) {
  const { t } = useTranslation('git')
  const files = thread.pull?.changedFiles ?? 0
  const checks = useReferenceThreadsStore(
    (s) => s.pulls[threadKeyOf(hostId, thread.url)]?.checks.data ?? null,
  )
  return (
    <Tabs value={view} onValueChange={(next) => onView(next as PullView)} className="gap-0">
      <div className="kg-ref-tabs">
        <TabsList variant="line" className="kg-ref-tabs__list" aria-label={t('thread.view.label')}>
          <TabsTrigger value="conversation">
            <span className="truncate">{t('thread.view.conversation')}</span>
            {thread.commentCount > 0 && (
              <span className="kg-ref-tabs__count">{thread.commentCount}</span>
            )}
          </TabsTrigger>
          <TabsTrigger value="files">
            <span className="truncate">{t('thread.view.files')}</span>
            {files > 0 && <span className="kg-ref-tabs__count">{files}</span>}
          </TabsTrigger>
          <TabsTrigger value="checks">
            <span className="truncate">{t('thread.view.checks')}</span>
            {checks && (checks.runs.length > 0 || checksIncomplete(checks)) && (
              <ChecksMark checks={checks} size={13} />
            )}
          </TabsTrigger>
        </TabsList>
      </div>
    </Tabs>
  )
}

function ThreadSkeleton() {
  return (
    <div className="flex flex-col gap-3" aria-busy>
      <Skeleton className="h-5 w-4/5" />
      <Skeleton className="h-3.5 w-2/5" />
      <div className="mt-1 flex flex-col gap-2">
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-11/12" />
        <Skeleton className="h-3.5 w-3/5" />
      </div>
    </div>
  )
}

function ThreadFailed({
  url,
  hostId,
  error,
}: {
  url: string
  hostId: string | null
  error: { message: string; kind: string }
}) {
  const { t } = useTranslation('git')
  const [retrying, setRetrying] = useState(false)
  const place = githubReferenceOf(url)
  return (
    <div className="flex flex-col items-start gap-2.5">
      <p className="text-small font-medium text-primary">{t('thread.failed.title')}</p>
      {error.kind === 'gh-missing' ? (
        <p className="text-small text-secondary">
          <Trans
            t={t}
            i18nKey="ref.installGh"
            components={{
              cli: (
                <a
                  href="https://cli.github.com"
                  target="_blank"
                  rel="noreferrer"
                  className="underline decoration-border-strong underline-offset-2 hover:text-primary hover:decoration-current"
                />
              ),
            }}
          />
        </p>
      ) : error.kind === 'gh-signed-out' ? (
        <div className="flex flex-col items-start gap-2 text-small text-secondary">
          <p>{t('ref.signInGh')}</p>
          <span className="inline-flex items-center gap-1">
            <code className="rounded-sm bg-code-inline px-1.5 py-0.5 font-mono text-meta text-code-inline">
              gh auth login
            </code>
            <CopyButton text="gh auth login" label={t('prPart.copyCommand')} />
          </span>
        </div>
      ) : error.kind === 'not-found' ? (
        <p className="text-small text-secondary">
          {t('ref.notFound', { number: place?.number ?? '' })}
        </p>
      ) : (
        <>
          <p className="text-small text-secondary">
            {error.kind === 'network' ? t('ref.networkFailed') : t('ref.unreadable')}
          </p>
          <p className="font-mono text-meta text-tertiary wrap-anywhere">{error.message}</p>
        </>
      )}
      <div className="flex items-center gap-2">
        <GitButton
          inRow
          icon={RefreshIcon}
          busy={retrying}
          label={t('thread.failed.retry')}
          onClick={() => {
            setRetrying(true)
            void loadThread(hostId, url, true).finally(() => setRetrying(false))
          }}
        />
        <GitButton
          inRow
          icon={LinkSquare02Icon}
          label={t('thread.openOnGitHub')}
          onClick={() => openSessionLink(url, null, { destination: 'browser' })}
        />
      </div>
    </div>
  )
}
