// A composer's send that got no answer: its `requestId` is kept in the draft it went back to, so
// the same message sent again runs once, also after a restart of the app. Once the host says it
// arrived, the draft is cleared if it still is what was sent, and kept as it is otherwise.

import {
  fingerprint,
  mayHaveArrived,
  nextSend,
  timedOut,
  type PendingSend,
} from '@shared/pending-send'
import { randomId } from '@shared/random-id'
import type { SessionView } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { askWhetherSent } from '@renderer/lib/send-once'
import { draftAttachments, setDraftAttachments } from '@renderer/stores/attachments'
import { commentsOf, keepComments, removeComments } from '@renderer/stores/reply-comments'
import { draftArtifactAttachments, setDraftArtifactAttachments } from './artifact-attachments'
import { draftBrowserAnnotations, setDraftBrowserAnnotations } from './browser-annotations'
import { draftDelegateTarget, setDraftDelegateTarget } from './delegation'
import { setDraftQuotes } from './draft-quotes'
import {
  clearDraft,
  flushDraft,
  readDraft,
  readDraftComments,
  readPendingSend,
  writePendingSend,
} from './drafts'
import { setDraftModelMentions } from './model-mentions'
import { setDraftMentions } from './plugin-mentions'
import { normalizeLineBreaks } from './editor-selection'
import { setDraftSessionMentions } from './session-mentions'
import type { Taken } from './use-prompt-box'

type Message = Pick<
  Taken,
  'prompt' | 'held' | 'artifacts' | 'browserAnnotations' | 'delegateTarget'
>

/** What the user wrote and put in the box. Its mentions and quotes are named in the text. */
function messageOf(draft: string, message: Message): string {
  return fingerprint([
    normalizeLineBreaks(message.prompt),
    message.held.map((item) => item.attachment?.id ?? item.key),
    commentsOf(draft),
    message.artifacts,
    message.browserAnnotations,
    message.delegateTarget,
  ])
}

/** What a session's own settings decide of how a message in it runs. */
export function runsWith({
  agentId,
  provider,
  config,
}: Pick<SessionView, 'agentId' | 'provider' | 'config'>): unknown {
  return [
    agentId,
    provider ?? null,
    config.map((option) => [option.id, option.pending?.value ?? option.value ?? null]),
  ]
}

/** The boxes that show a draft: what they hold can be ahead of it. */
const boxes = new Map<string, Set<() => string>>()

/** Lets a draft be compared with what `text` says a box holds now. */
export function showsDraft(draft: string, text: () => string): () => void {
  const shown = boxes.get(draft) ?? new Set()
  boxes.set(draft, shown.add(text))
  return () => {
    shown.delete(text)
    if (shown.size === 0 && boxes.get(draft) === shown) boxes.delete(draft)
  }
}

function stillHolds(draft: string, message: string): boolean {
  const now = (prompt: string) =>
    messageOf(draft, {
      prompt,
      held: draftAttachments(draft),
      artifacts: draftArtifactAttachments(draft),
      browserAnnotations: draftBrowserAnnotations(draft),
      delegateTarget: draftDelegateTarget(draft),
    })
  return [readDraft(draft), ...[...(boxes.get(draft) ?? [])].map((text) => text())].every(
    (prompt) => now(prompt) === message,
  )
}

/** Empties a draft whose message arrived, comments aside; its attachments are the host's now. */
function emptyDraft(draft: string): void {
  setDraftAttachments(draft, [])
  setDraftMentions(draft, [])
  setDraftQuotes(draft, [])
  setDraftSessionMentions(draft, [])
  setDraftModelMentions(draft, [])
  setDraftArtifactAttachments(draft, [])
  setDraftBrowserAnnotations(draft, [])
  setDraftDelegateTarget(draft, null)
  clearDraft(draft)
  emitAppEvent({ kind: 'draft-written', draft })
}

/**
 * A box's message that `sendOnce` sent elsewhere, such as to a Bot, had arrived after all: the
 * draft it was put back in is emptied, unless the user changed it since. Its comments stay, as
 * they do when such a message is sent.
 */
export function clearArrived(draft: string, taken: Message): void {
  if (stillHolds(draft, messageOf(draft, taken))) {
    emptyDraft(draft)
    keepComments(draft)
  }
  emitAppEvent({ kind: 'send-arrived', draft })
}

export interface DraftSend {
  pending: PendingSend
  /** It is the send that got no answer before, so it may have run already. */
  again: boolean
}

/** The send of what a box gave up, `taken`; `options` is all else that decides how it runs. */
export function draftSend(
  draft: string,
  scope: string,
  taken: Message & Pick<Taken, 'pending'>,
  options: unknown,
): DraftSend {
  const pending = nextSend(
    taken.pending,
    { scope, message: messageOf(draft, taken), options: fingerprint(options) },
    randomId,
  )
  return { pending, again: pending === taken.pending }
}

/**
 * Keeps a send that got no answer with the draft it was put back in, and asks its host about it.
 * One the host refused is not kept: it did not run. `onArrived` hears of one that had arrived.
 */
export function keepDraftSend(
  draft: string,
  hostId: string | null,
  { pending }: DraftSend,
  error: unknown,
  onArrived?: (cleared: boolean) => void,
): void {
  if (!mayHaveArrived(error)) return
  writePendingSend(draft, timedOut(error) ? { ...pending, unsure: true } : pending)
  flushDraft(draft)
  watchDraftSend(draft, hostId, onArrived)
}

/** Which host is asked about each draft's send, and by whom, so a later ask replaces it. */
const watches = new Map<string, object>()

/** Asks the host whether the draft's send without an answer arrived, if it has one. */
export function watchDraftSend(
  draft: string,
  hostId: string | null,
  onArrived?: (cleared: boolean) => void,
): void {
  const pending = readPendingSend(draft)
  if (!pending) return
  const watch = { requestId: pending.requestId, hostId, onArrived }
  const running = watches.get(draft) as typeof watch | undefined
  // Shown again while it is asked about: what hears of it stays.
  if (!onArrived && running?.requestId === pending.requestId && running.hostId === hostId) return
  watches.set(draft, watch)
  const current = () =>
    watches.get(draft) === watch && readPendingSend(draft)?.requestId === pending.requestId
  void askWhetherSent(hostId, pending, current).then((arrived) => {
    if (watches.get(draft) === watch) watches.delete(draft)
    if (!arrived) return
    writePendingSend(draft, null)
    const cleared = stillHolds(draft, pending.message)
    if (cleared) {
      if (readDraftComments(draft).length > 0) removeComments(draft)
      emptyDraft(draft)
    } else flushDraft(draft)
    emitAppEvent({ kind: 'send-arrived', draft })
    onArrived?.(cleared)
  })
}

/** The sends set aside while a message is edited, by draft, for Put back. */
const aside = new Map<string, PendingSend>()

/**
 * A message the host had went into the draft, from the thread, the queue or a stopped turn: sent
 * now, it is a message of its own, even one cut back to the very words of the send that got no
 * answer, which the host would take for a repeat and drop. `again` when Put back does not return
 * to this draft: an edit was under way, whose draft it returns to, or none began.
 */
export function setSendAside(draft: string, again: boolean): void {
  const pending = readPendingSend(draft)
  if (!again) {
    if (pending) aside.set(draft, pending)
    else aside.delete(draft)
  }
  if (pending) writePendingSend(draft, null)
}

/** Put back: the draft is again the one from before the edit, and so is its send. */
export function bringSendBack(draft: string, hostId: string | null): void {
  writePendingSend(draft, aside.get(draft) ?? null)
  aside.delete(draft)
  watchDraftSend(draft, hostId)
}
