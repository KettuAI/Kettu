// The conversations of GitHub issues and pull requests open in side-panel tabs, with the comment
// each tab is writing. Kept per host, since each host reads GitHub with its own account, and
// forgotten when that account changes or the host goes.

import { create } from 'zustand'
import { githubReferenceOf, type ReferenceErrorKind } from '@shared/git'
import type {
  ReferencePullChecks,
  ReferencePullFiles,
  ReferencePullThreads,
  ReferenceThread,
  ReferenceThreadItem,
} from '@shared/git-thread'
import { errorCode, errorMessage, hostAt, sessionHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { panelSession } from './view-panel-keys'
import { classifyReferenceError, useGitStore } from './git'

export interface ThreadEntry {
  thread: ReferenceThread | null
  loading: boolean
  loadingOlder: boolean
  error: { message: string; kind: ReferenceErrorKind } | null
  /** Why the comments ahead of the page could not be read, until the next try. */
  olderError: string | null
}

export interface CommentDraft {
  body: string
  posting: boolean
  error: string | null
  /**
   * The answer went missing, so the comment may be on GitHub already. Posting waits for a read of
   * the conversation, which clears the draft when the comment is there.
   */
  unconfirmed: boolean
}

/** A pull request's files, review threads or checks, read when a view first needs them. */
export interface PullPart<T> {
  data: T | null
  loading: boolean
  error: { message: string; kind: ReferenceErrorKind } | null
}

export interface PullParts {
  files: PullPart<ReferencePullFiles>
  threads: PullPart<ReferencePullThreads>
  checks: PullPart<ReferencePullChecks>
}

const PULL_PARTS: readonly PullPartName[] = ['files', 'threads', 'checks']

export type PullPartName = keyof PullParts

interface ReferenceThreadsStore {
  threads: Record<string, ThreadEntry>
  drafts: Record<string, CommentDraft>
  pulls: Record<string, PullParts>
  /**
   * The files marked viewed on this device, by pull request and path, each with the blob it was
   * viewed at, so a file that changes since reads as not viewed. Never sent to GitHub.
   */
  viewed: Record<string, Record<string, string>>
}

// Drafts kept for tabs not shown; the oldest empty ones go first.
const MAX_DRAFTS = 30
// Conversations kept; the oldest that are not loading go first, and come back when shown again.
const MAX_THREADS = 24
// Pull requests whose files and checks are kept; a diff is large, so fewer.
const MAX_PULLS = 6
// Pull requests whose viewed files are remembered while the app runs.
const MAX_VIEWED = 30

export const EMPTY_DRAFT: CommentDraft = {
  body: '',
  posting: false,
  error: null,
  unconfirmed: false,
}

const EMPTY_ENTRY: ThreadEntry = {
  thread: null,
  loading: false,
  loadingOlder: false,
  error: null,
  olderError: null,
}

const EMPTY_PART = { data: null, loading: false, error: null }
const EMPTY_PULL: PullParts = { files: EMPTY_PART, threads: EMPTY_PART, checks: EMPTY_PART }

export const useReferenceThreadsStore = create<ReferenceThreadsStore>()(() => ({
  threads: {},
  drafts: {},
  pulls: {},
  viewed: {},
}))

/**
 * One key per host and issue or pull request: `/issues/12` and `/pull/12` name one conversation,
 * whatever the case of its owner and repository.
 */
export function threadKeyOf(hostId: string | null, url: string): string {
  const ref = githubReferenceOf(url)
  const place = ref ? `${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase() : url
  return `${hostId ?? ''}\u0000${place}`
}

function hostPrefix(hostId: string | null): string {
  return `${hostId ?? ''}\u0000`
}

function patchThread(key: string, patch: Partial<ThreadEntry>): void {
  useReferenceThreadsStore.setState((s) => {
    const threads = { ...s.threads, [key]: { ...(s.threads[key] ?? EMPTY_ENTRY), ...patch } }
    for (const other of Object.keys(threads)) {
      if (Object.keys(threads).length <= MAX_THREADS) break
      const entry = threads[other]!
      if (other !== key && !entry.loading && !entry.loadingOlder) forgetKey(other, threads)
    }
    return { threads }
  })
}

function patchDraft(key: string, patch: Partial<CommentDraft>): void {
  useReferenceThreadsStore.setState((s) => {
    const drafts = { ...s.drafts, [key]: { ...(s.drafts[key] ?? EMPTY_DRAFT), ...patch } }
    for (const other of Object.keys(drafts)) {
      if (Object.keys(drafts).length <= MAX_DRAFTS) break
      const draft = drafts[other]!
      if (other !== key && !draft.posting && draft.body === '') delete drafts[other]
    }
    return { drafts }
  })
}

/** The host whose `gh` reads the conversations of a panel's tabs. */
export function referenceHostOf(panel: string, projectPath: string | null): string | null {
  if (projectPath) return hostOfPath(projectPath)
  const sessionId = panelSession(panel)
  return sessionId ? sessionHost(sessionId) : null
}

const loads = new Map<string, Promise<void>>()
const pullLoads = new Map<string, Promise<void>>()
// Bumped when a comment was sent, so a read that started before it is read again.
const writes = new Map<string, number>()
// Bumped when a read replaced the page, so a page of comments asked for before it is dropped.
const pages = new Map<string, number>()
// Bumped when a host's account changed or the host went, so no answer of before lands after it.
const epochs = new Map<string, number>()
// An unconfirmed comment: what it said, the account it went up as, the comments shown before it and
// when it was sent, to tell it in the next read from another one alike.
interface SentComment {
  body: string
  account: string
  before: ReadonlySet<string>
  at: number
}
const unconfirmedSent = new Map<string, SentComment>()
// How far GitHub's clock may run behind this one's when a comment's time is compared.
const CLOCK_SKEW_MS = 5 * 60_000
// When each part of a pull request was last read, so a poll soon after any read waits its turn.
const pullReadAt = new Map<string, number>()
const POLL_GAP_MS = 10_000
const countOf = (counts: Map<string, number>, key: string) => counts.get(key) ?? 0
const bump = (counts: Map<string, number>, key: string) => counts.set(key, countOf(counts, key) + 1)

function epochOf(hostId: string | null): number {
  return countOf(epochs, hostPrefix(hostId))
}

/** Drops what is kept for `key` outside the store, and its entry from `threads`. */
function forgetKey(key: string, threads: Record<string, ThreadEntry>): void {
  delete threads[key]
  loads.delete(key)
  writes.delete(key)
  pages.delete(key)
}

function forgetPull(key: string, pulls: Record<string, PullParts>): void {
  delete pulls[key]
  for (const part of PULL_PARTS) {
    pullLoads.delete(`${key}\u0000${part}`)
    pullReadAt.delete(`${key}\u0000${part}`)
  }
}

/** Forgets every conversation and draft read with `hostId`'s account. */
export function forgetReferenceHost(hostId: string | null): void {
  const prefix = hostPrefix(hostId)
  bump(epochs, prefix)
  for (const key of unconfirmedSent.keys()) if (key.startsWith(prefix)) unconfirmedSent.delete(key)
  useReferenceThreadsStore.setState((s) => {
    const threads = { ...s.threads }
    const drafts = { ...s.drafts }
    const pulls = { ...s.pulls }
    const viewed = { ...s.viewed }
    for (const key of Object.keys(threads)) if (key.startsWith(prefix)) forgetKey(key, threads)
    for (const key of Object.keys(drafts)) if (key.startsWith(prefix)) delete drafts[key]
    for (const key of Object.keys(pulls)) if (key.startsWith(prefix)) forgetPull(key, pulls)
    for (const key of Object.keys(viewed)) if (key.startsWith(prefix)) delete viewed[key]
    return { threads, drafts, pulls, viewed }
  })
}

/**
 * Forgets the conversation of a closed tab, unless another tab still shows it. A draft with words
 * in it stays, within the drafts kept.
 */
export function releaseReferenceThread(
  hostId: string | null,
  url: string,
  stillOpen: (key: string) => boolean,
): void {
  const key = threadKeyOf(hostId, url)
  if (stillOpen(key)) return
  useReferenceThreadsStore.setState((s) => {
    if (!s.threads[key] && !s.pulls[key]) return s
    const threads = { ...s.threads }
    const pulls = { ...s.pulls }
    forgetKey(key, threads)
    forgetPull(key, pulls)
    return { threads, pulls }
  })
}

function patchPull<K extends PullPartName>(
  key: string,
  part: K,
  patch: Partial<PullParts[K]>,
): void {
  useReferenceThreadsStore.setState((s) => {
    const current = s.pulls[key] ?? EMPTY_PULL
    const pulls = { ...s.pulls, [key]: { ...current, [part]: { ...current[part], ...patch } } }
    for (const other of Object.keys(pulls)) {
      if (Object.keys(pulls).length <= MAX_PULLS) break
      const entry = pulls[other]!
      if (other !== key && PULL_PARTS.every((name) => !entry[name].loading)) {
        forgetPull(other, pulls)
      }
    }
    return { pulls }
  })
}

/**
 * Reads a pull request's files or checks, at `url`, the address its conversation gave. A refresh
 * (`fresh`) reads again over what is shown, which stays if the read fails.
 */
export function loadPullPart(
  hostId: string | null,
  url: string,
  part: PullPartName,
  fresh = false,
  /** A poll's refresh joins a read under way, and skips one just made. */
  poll = false,
): Promise<boolean> {
  const key = threadKeyOf(hostId, url)
  const loadKey = `${key}\u0000${part}`
  const running = pullLoads.get(loadKey)
  // Resolves true only for a read of its own, not one joined or skipped.
  if (running && (!fresh || poll)) return running.then(() => false)
  if (poll && Date.now() - (pullReadAt.get(loadKey) ?? -Infinity) < POLL_GAP_MS) {
    return Promise.resolve(false)
  }
  const epoch = epochOf(hostId)
  patchPull(key, part, { loading: true })
  const params = fresh ? { url, fresh: true } : { url }
  const read: Promise<ReferencePullFiles | ReferencePullThreads | ReferencePullChecks> =
    part === 'files'
      ? hostAt(hostId, 'git.referencePullFiles', params)
      : part === 'threads'
        ? hostAt(hostId, 'git.referencePullThreads', params)
        : hostAt(hostId, 'git.referencePullChecks', params)
  const load = read
    .then(
      (data) => {
        if (pullLoads.get(loadKey) !== load || epochOf(hostId) !== epoch) return
        pullReadAt.set(loadKey, Date.now())
        patchPull(key, part, { data, loading: false, error: null } as Partial<
          PullParts[typeof part]
        >)
      },
      (error: unknown) => {
        if (pullLoads.get(loadKey) !== load || epochOf(hostId) !== epoch) return
        patchPull(key, part, {
          loading: false,
          error: { message: errorMessage(error), kind: classifyReferenceError(error) },
        })
      },
    )
    .finally(() => {
      if (pullLoads.get(loadKey) === load) pullLoads.delete(loadKey)
    })
  pullLoads.set(loadKey, load)
  return load.then(() => true)
}

/** A page read again over one already shown keeps the comments read ahead of it. */
function merged(shown: ReferenceThread, read: ReferenceThread): ReferenceThread {
  const oldestShown = shown.items[0]?.createdAt ?? Infinity
  const oldestRead = read.items[0]?.createdAt ?? Infinity
  if (oldestShown >= oldestRead) return read
  const known = new Set(read.items.map((item) => item.id))
  const items = [...shown.items.filter((item) => !known.has(item.id)), ...read.items].sort(
    (a, b) => a.createdAt - b.createdAt,
  )
  return { ...read, items, olderCursor: shown.olderCursor }
}

/** Clears an unconfirmed draft once a read shows whether its comment went up. */
function settleUnconfirmed(key: string, thread: ReferenceThread): void {
  const sent = unconfirmedSent.get(key)
  const draft = useReferenceThreadsStore.getState().drafts[key]
  if (sent === undefined || !draft?.unconfirmed) return
  unconfirmedSent.delete(key)
  // Only a comment new since the send, as its account, with its words, is taken for it; short of
  // that the draft stays for its writer to judge.
  const posted = thread.items.some((item) => isSentComment(item, sent))
  patchDraft(key, {
    unconfirmed: false,
    error: null,
    body: posted && draft.body === sent.body ? '' : draft.body,
  })
}

/** Whether `item` is the comment `sent` put up, as far as a read can tell. */
function isSentComment(item: ReferenceThreadItem, sent: SentComment): boolean {
  return item.kind === 'comment' && matchesSent(item, sent)
}

function matchesSent(
  comment: { id: string; body: string; createdAt: number; author: { login: string } | null },
  sent: SentComment,
): boolean {
  if (sent.before.has(comment.id) || comment.body.trim() !== sent.body.trim()) return false
  // Short of both the account it went up as and the comment's author, it is never taken for it.
  const author = comment.author?.login
  if (!author || author.toLowerCase() !== sent.account.toLowerCase()) return false
  return comment.createdAt >= sent.at - CLOCK_SKEW_MS
}

/** The gh account `hostId` last said it signs in with, or null when it said none. */
function ghAccountOf(hostId: string | null): string | null {
  const gh = useGitStore.getState().byHost[hostId ?? '']?.tools?.gh
  return gh?.state === 'ready' ? gh.account : null
}

/**
 * Reads the conversation. A refresh (`fresh`) starts it over; otherwise what was read ahead of the
 * latest page is kept, as when a tab is shown again.
 */
export function loadThread(hostId: string | null, url: string, fresh = false): Promise<void> {
  const key = threadKeyOf(hostId, url)
  const running = loads.get(key)
  if (running && !fresh) return running
  patchThread(key, { loading: true })
  const written = countOf(writes, key)
  const epoch = epochOf(hostId)
  // A refresh asked for since has the last word; a host forgotten since, none. A comment sent
  // meanwhile may be missing from the answer, so it is asked for again past it.
  const superseded = () => {
    if (loads.get(key) !== load || epochOf(hostId) !== epoch) return true
    if (countOf(writes, key) === written) return false
    loads.delete(key)
    void loadThread(hostId, url, true)
    return true
  }
  const load = hostAt(hostId, 'git.referenceThread', fresh ? { url, fresh: true } : { url })
    .then(
      (thread) => {
        if (superseded()) return
        const shown = useReferenceThreadsStore.getState().threads[key]?.thread
        const next = !fresh && shown ? merged(shown, thread) : thread
        if (next.olderCursor !== shown?.olderCursor || next === thread) bump(pages, key)
        patchThread(key, { thread: next, loading: false, error: null, olderError: null })
        settleUnconfirmed(key, next)
      },
      (error: unknown) => {
        if (superseded()) return
        patchThread(key, {
          loading: false,
          error: { message: errorMessage(error), kind: classifyReferenceError(error) },
        })
      },
    )
    .finally(() => {
      if (loads.get(key) === load) loads.delete(key)
    })
  loads.set(key, load)
  return load
}

/** Reads the comments ahead of those shown. */
export async function loadOlderComments(hostId: string | null, url: string): Promise<void> {
  const key = threadKeyOf(hostId, url)
  const entry = useReferenceThreadsStore.getState().threads[key]
  const before = entry?.thread?.olderCursor
  if (!entry?.thread || !before || entry.loadingOlder) return
  const read = countOf(pages, key)
  const epoch = epochOf(hostId)
  patchThread(key, { loadingOlder: true, olderError: null })
  try {
    // Asked where the conversation lives now, which a transfer may have changed.
    const page = await hostAt(hostId, 'git.referenceThreadPage', {
      url: entry.thread.url,
      before,
    })
    if (epochOf(hostId) !== epoch) return
    const current = useReferenceThreadsStore.getState().threads[key]?.thread
    // A refresh in between started the conversation over; this page belongs to the old one.
    if (!current || countOf(pages, key) !== read || current.olderCursor !== before) {
      patchThread(key, { loadingOlder: false })
      return
    }
    const known = new Set(current.items.map((item) => item.id))
    // Reviews read with the first page may be older than these comments; time sorts them.
    const items = [...page.items.filter((item) => !known.has(item.id)), ...current.items].sort(
      (a, b) => a.createdAt - b.createdAt,
    )
    patchThread(key, {
      loadingOlder: false,
      thread: { ...current, items, olderCursor: page.olderCursor },
    })
  } catch (error) {
    if (epochOf(hostId) !== epoch) return
    if (countOf(pages, key) !== read) patchThread(key, { loadingOlder: false })
    else patchThread(key, { loadingOlder: false, olderError: errorMessage(error) })
  }
}

export function setDraft(hostId: string | null, url: string, body: string): void {
  const key = threadKeyOf(hostId, url)
  const draft = useReferenceThreadsStore.getState().drafts[key]
  if (draft?.posting) return
  patchDraft(key, { body, error: null })
}

// Answers that say for sure the comment never went up; anything else, such as a lost reply from
// the host, may have followed a comment GitHub took.
const REFUSED_REASONS = new Set([
  'refused',
  'gh-missing',
  'gh-signed-out',
  'not-found',
  'account-changed',
  'account-unconfirmed',
])
const REFUSED_CODES = new Set(['invalid_params', 'forbidden', 'auth_required', 'not_found'])

function isUnconfirmed(error: unknown): boolean {
  const data = (error as { data?: unknown } | null)?.data
  const reason =
    typeof data === 'object' && data !== null ? (data as { reason?: unknown }).reason : undefined
  if (reason === 'unconfirmed') return true
  if (typeof reason === 'string' && REFUSED_REASONS.has(reason)) return false
  const code = errorCode(error)
  return !(code && REFUSED_CODES.has(code))
}

/**
 * Posts the draft as a comment, once at a time, and never again over one that may have gone up
 * until a read settles it. The draft is cleared only when it still holds what was sent, so words
 * typed while it was on its way are kept.
 */
export async function postComment(hostId: string | null, url: string): Promise<boolean> {
  const key = threadKeyOf(hostId, url)
  // Where the conversation lives now, which a transfer may have moved since the tab opened.
  const target = useReferenceThreadsStore.getState().threads[key]?.thread?.url ?? url
  const draft = useReferenceThreadsStore.getState().drafts[key]
  if (!draft || draft.posting || draft.unconfirmed || draft.body.trim() === '') return false
  const sent = draft.body
  const epoch = epochOf(hostId)
  // It goes up only as the account the window knows; the host refuses it under another. Short of
  // a known one it is not sent, and the draft stays.
  const account = ghAccountOf(hostId)
  if (!account) {
    patchDraft(key, { error: i18n.t('git:thread.accountUnknown') })
    return false
  }
  const shown = useReferenceThreadsStore.getState().threads[key]?.thread?.items ?? []
  const record: SentComment = {
    body: sent,
    account,
    before: new Set(shown.map((item) => item.id)),
    at: Date.now(),
  }
  patchDraft(key, { posting: true, error: null })
  try {
    const item: ReferenceThreadItem = await hostAt(hostId, 'git.commentOnReference', {
      url: target,
      body: sent,
      account,
    })
    if (epochOf(hostId) !== epoch) return false
    bump(writes, key)
    const current = useReferenceThreadsStore.getState().drafts[key]
    patchDraft(key, { posting: false, body: current?.body === sent ? '' : (current?.body ?? '') })
    const entry = useReferenceThreadsStore.getState().threads[key]
    if (entry?.thread && !entry.thread.items.some((other) => other.id === item.id)) {
      patchThread(key, {
        thread: {
          ...entry.thread,
          items: [...entry.thread.items, item],
          commentCount: entry.thread.commentCount + 1,
        },
      })
    }
    return true
  } catch (error) {
    if (epochOf(hostId) !== epoch) return false
    const unconfirmed = isUnconfirmed(error)
    if (unconfirmed) {
      bump(writes, key)
      unconfirmedSent.set(key, record)
    }
    patchDraft(key, { posting: false, error: errorMessage(error), unconfirmed })
    return false
  }
}

/** Where a reply to a review thread is drafted: by host, gh account, pull request and thread. */
export function referenceReplyDraftKey(
  hostId: string | null,
  account: string,
  url: string,
  threadId: string,
): string {
  return `ref\u0000${threadKeyOf(hostId, url)}\u0000${account}\u0000${threadId}`
}

/**
 * Replies to a review thread of the pull request at `url` as `account`, the gh account the window
 * knows, and reads the threads again. Throws when it did not go up, keeping the draft to the
 * caller; one whose answer went missing counts as sent only when the threads read again show it.
 */
export async function replyToReferenceThread(
  hostId: string | null,
  url: string,
  account: string,
  threadId: string,
  body: string,
): Promise<void> {
  const key = threadKeyOf(hostId, url)
  // Where the pull request lives now, which a move may have changed since the tab opened.
  const target = useReferenceThreadsStore.getState().threads[key]?.thread?.url ?? url
  const epoch = epochOf(hostId)
  const shown = () =>
    useReferenceThreadsStore
      .getState()
      .pulls[key]?.threads.data?.threads.find((thread) => thread.id === threadId)?.comments ?? []
  const sent: SentComment = {
    body,
    account,
    before: new Set(shown().map((each) => each.id)),
    at: Date.now(),
  }
  try {
    await hostAt(hostId, 'git.replyToReferenceThread', { url: target, threadId, body, account })
  } catch (error) {
    if (!isUnconfirmed(error) || epochOf(hostId) !== epoch) throw error
    // It may have gone up: it did only if the threads read again show it, new since, as sent.
    await loadPullPart(hostId, url, 'threads', true)
    if (!shown().some((each) => matchesSent(each, sent))) throw error
    return
  }
  if (epochOf(hostId) === epoch) await loadPullPart(hostId, url, 'threads', true)
}

/** The conversation read for `url` on `hostId`, or null. */
export function shownThreadOf(
  state: Pick<ReferenceThreadsStore, 'threads'>,
  hostId: string | null,
  url: string,
): ReferenceThread | null {
  return state.threads[threadKeyOf(hostId, url)]?.thread ?? null
}

// A host whose gh account changed or signed out answers for someone else now. Each host's last
// known account is kept, so one that goes unknown for a while, as while the host reconnects, and
// comes back as another is still caught.
const knownGh = new Map<string, string>()
useGitStore.subscribe((state) => {
  for (const [host, git] of Object.entries(state.byHost)) {
    const gh = git.tools?.gh
    if (!gh) continue
    const identity = `${gh.state}\u0000${gh.account ?? ''}`
    const before = knownGh.get(host)
    knownGh.set(host, identity)
    if (before !== undefined && before !== identity) forgetReferenceHost(host === '' ? null : host)
  }
})

/** The key of a file's viewed mark: its blob when GitHub gave one, else its patch's length. */
export function viewedStamp(file: { sha: string | null; patch: string | null }): string {
  return file.sha ?? `len:${file.patch?.length ?? 0}`
}

/** Marks files of a pull request viewed or not, on this device only. */
export function setFilesViewed(
  hostId: string | null,
  url: string,
  files: readonly { path: string; sha: string | null; patch: string | null }[],
  viewed: boolean,
): void {
  const key = threadKeyOf(hostId, url)
  useReferenceThreadsStore.setState((s) => {
    const marks = { ...s.viewed[key] }
    for (const file of files) {
      if (viewed) marks[file.path] = viewedStamp(file)
      else delete marks[file.path]
    }
    // Set last, so the pull requests looked at longest ago are the ones forgotten.
    const next = { ...s.viewed }
    delete next[key]
    next[key] = marks
    const keys = Object.keys(next)
    for (const other of keys.slice(0, Math.max(0, keys.length - MAX_VIEWED))) delete next[other]
    return { viewed: next }
  })
}
