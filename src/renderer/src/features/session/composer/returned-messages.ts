// The first messages of sessions that failed to start, while they are back in New session's draft.
// Several can be in one draft, together with what the user wrote since, so each is known by its own
// id: the retry that sends one takes out what is that message's and nothing else.

import type { SessionMentionRef } from '@shared/bot-session-mentions'
import { browserAnnotationKey, type BrowserElementAnnotation } from '@shared/browser'
import { referencedHostMentions, type HostMentionRef } from '@shared/host-mentions'
import { referencedModelMentions, type ModelMentionRef } from '@shared/model-mentions'
import type { PluginMentionRef } from '@shared/plugin-refs'
import {
  draftAttachments,
  setDraftAttachments,
  type DraftAttachment,
} from '@renderer/stores/attachments'
import {
  draftArtifactAttachments,
  restoreDraftArtifactAttachments,
  setDraftArtifactAttachments,
  type AttachedArtifact,
} from './artifact-attachments'
import {
  draftBrowserAnnotations,
  restoreDraftBrowserAnnotations,
  setDraftBrowserAnnotations,
} from './browser-annotations'
import {
  draftDelegateTarget,
  restoreDraftDelegateTarget,
  setDraftDelegateTarget,
} from './delegation'
import {
  draftQuotes,
  referencedDraftQuotes,
  restoreDraftQuotes,
  setDraftQuotes,
} from './draft-quotes'
import {
  clearDraft,
  flushDraft,
  readDraft,
  writeDraft,
  type DelegateTarget,
  type DraftQuote,
} from './drafts'
import { draftHostMentions, restoreDraftHostMentions, setDraftHostMentions } from './host-mentions'
import {
  draftModelMentions,
  restoreDraftModelMentions,
  setDraftModelMentions,
} from './model-mentions'
import { draftMentions, restoreDraftMentions, setDraftMentions } from './plugin-mentions'
import {
  cutReturnedText,
  moveReturnedText,
  noteDraftText,
  noteReturnedText,
  returnedTextRewritten,
  textAbove,
} from './returned-text'
import {
  draftSessionMentions,
  restoreDraftSessionMentions,
  setDraftSessionMentions,
} from './session-mentions'

/** All a New session draft gives its first message. */
export interface FirstMessage {
  text: string
  attachments: readonly DraftAttachment[]
  artifacts: readonly AttachedArtifact[]
  mentions: readonly PluginMentionRef[]
  quotes: readonly DraftQuote[]
  sessionMentions: readonly SessionMentionRef[]
  modelMentions: readonly ModelMentionRef[]
  hostMentions: readonly HostMentionRef[]
  browserAnnotations: readonly BrowserElementAnnotation[]
  delegateTarget: DelegateTarget | null
}

interface Returned {
  draft: string
  message: FirstMessage
  /** By id and page element: those the draft did not have from the user already. */
  artifacts: ReadonlySet<string>
  annotations: ReadonlySet<string>
  delegate: boolean
}

const returned = new Map<string, Returned>()

function readMessage(draft: string): FirstMessage {
  return {
    text: readDraft(draft),
    attachments: draftAttachments(draft),
    artifacts: draftArtifactAttachments(draft),
    mentions: draftMentions(draft),
    quotes: draftQuotes(draft),
    sessionMentions: draftSessionMentions(draft),
    modelMentions: draftModelMentions(draft),
    hostMentions: draftHostMentions(draft),
    browserAnnotations: draftBrowserAnnotations(draft),
    delegateTarget: draftDelegateTarget(draft),
  }
}

/** Takes all a draft holds, for the first message it is. */
export function takeDraft(draft: string): FirstMessage {
  const message = readMessage(draft)
  setDraftAttachments(draft, [])
  setDraftArtifactAttachments(draft, [])
  setDraftMentions(draft, [])
  setDraftQuotes(draft, [])
  setDraftSessionMentions(draft, [])
  setDraftModelMentions(draft, [])
  setDraftHostMentions(draft, [])
  setDraftBrowserAnnotations(draft, [])
  setDraftDelegateTarget(draft, null)
  clearDraft(draft)
  return message
}

const othersIn = (draft: string, id: string) =>
  [...returned].flatMap(([other, item]) => (other !== id && item.draft === draft ? [item] : []))

/**
 * Puts message `id`, whose session failed to start, back in `draft`: its text above what was
 * written since, its attachments before the draft's own. Stored at once, since a quit can close
 * the window before a later write.
 */
export function putBackMessage(draft: string, id: string, message: FirstMessage): void {
  const others = othersIn(draft, id)
  const artifacts = new Set(draftArtifactAttachments(draft).map((item) => item.id))
  const annotations = new Set(draftBrowserAnnotations(draft).map(browserAnnotationKey))
  returned.set(id, {
    draft,
    message,
    artifacts: new Set(
      message.artifacts
        .map((item) => item.id)
        .filter((key) => !artifacts.has(key) || others.some((other) => other.artifacts.has(key))),
    ),
    annotations: new Set(
      message.browserAnnotations
        .map(browserAnnotationKey)
        .filter(
          (key) => !annotations.has(key) || others.some((other) => other.annotations.has(key)),
        ),
    ),
    delegate: message.delegateTarget !== null && draftDelegateTarget(draft) === null,
  })
  restoreDraftQuotes(draft, message.quotes)
  restoreDraftSessionMentions(draft, message.sessionMentions)
  restoreDraftModelMentions(draft, message.modelMentions)
  restoreDraftHostMentions(draft, message.hostMentions)
  const written = readDraft(draft)
  noteReturnedText(draft, id, message.text, written)
  writeDraft(draft, textAbove(message.text, written))
  if (message.attachments.length > 0) {
    setDraftAttachments(draft, [...message.attachments, ...draftAttachments(draft)])
  }
  restoreDraftMentions(draft, message.mentions)
  restoreDraftArtifactAttachments(draft, message.artifacts)
  restoreDraftBrowserAnnotations(draft, message.browserAnnotations)
  restoreDraftDelegateTarget(draft, message.delegateTarget)
  flushDraft(draft)
}

/** All `draft` holds is message `id`, put back there from what was sent. */
export function noteDraftReturned(draft: string, id: string): void {
  const message = readMessage(draft)
  returned.set(id, {
    draft,
    message,
    artifacts: new Set(message.artifacts.map((item) => item.id)),
    annotations: new Set(message.browserAnnotations.map(browserAnnotationKey)),
    delegate: message.delegateTarget !== null,
  })
  noteReturnedText(draft, id, message.text, '')
}

/**
 * Takes message `id` out of the draft it was put back in, stored at once, so a window reloaded
 * while it is on its way does not offer it again. Null when nothing of it is there, or when the
 * user took some of its text out: what is left is theirs then, and stays.
 */
export function takeReturnedMessage(id: string): { draft: string; message: FirstMessage } | null {
  const item = returned.get(id)
  if (!item) return null
  returned.delete(id)
  const { draft, message } = item
  // Another window may have written the draft since.
  noteDraftText(draft, readDraft(draft))
  if (returnedTextRewritten(draft, id)) return null

  const keys = new Set(message.attachments.map((tile) => tile.key))
  const ids = new Set(message.attachments.flatMap((tile) => tile.attachment?.id ?? []))
  const own = (tile: DraftAttachment) =>
    keys.has(tile.key) || (tile.attachment !== null && ids.has(tile.attachment.id))
  const tiles = draftAttachments(draft)
  const attachments = tiles.filter(own)
  const shownArtifacts = draftArtifactAttachments(draft)
  const artifacts = shownArtifacts.filter((artifact) => item.artifacts.has(artifact.id))
  const shownAnnotations = draftBrowserAnnotations(draft)
  const annotations = shownAnnotations.filter((annotation) =>
    item.annotations.has(browserAnnotationKey(annotation)),
  )
  const text = cutReturnedText(draft, id)
  if (text === null && !attachments.length && !artifacts.length && !annotations.length) return null

  // An artifact or page element two of the messages name is in the draft once, for both.
  const others = othersIn(draft, id)
  setDraftAttachments(
    draft,
    tiles.filter((tile) => !own(tile)),
  )
  setDraftArtifactAttachments(
    draft,
    shownArtifacts.filter(
      ({ id: key }) => !item.artifacts.has(key) || others.some((other) => other.artifacts.has(key)),
    ),
  )
  setDraftBrowserAnnotations(
    draft,
    shownAnnotations.filter((annotation) => {
      const key = browserAnnotationKey(annotation)
      return !item.annotations.has(key) || others.some((other) => other.annotations.has(key))
    }),
  )
  if (item.delegate && draftDelegateTarget(draft) === message.delegateTarget) {
    setDraftDelegateTarget(draft, null)
  }

  const rest = text ?? readDraft(draft)
  const unused = <T extends { id: string }>(items: readonly T[], used: readonly T[]) => {
    const kept = new Set(used.map((ref) => ref.id))
    return new Set(items.flatMap((ref) => (kept.has(ref.id) ? [] : [ref.id])))
  }
  const quotes = unused(message.quotes, referencedDraftQuotes(rest, message.quotes))
  setDraftQuotes(
    draft,
    draftQuotes(draft).filter((ref) => !quotes.has(ref.id)),
  )
  const models = unused(message.modelMentions, referencedModelMentions(rest, message.modelMentions))
  setDraftModelMentions(
    draft,
    draftModelMentions(draft).filter((ref) => !models.has(ref.id)),
  )
  const hosts = unused(message.hostMentions, referencedHostMentions(rest, message.hostMentions))
  setDraftHostMentions(
    draft,
    draftHostMentions(draft).filter((ref) => !hosts.has(ref.id)),
  )
  const sessions = new Set(
    message.sessionMentions.flatMap((ref) =>
      rest.includes(`[[session:${ref.id}]]`) ? [] : [ref.id],
    ),
  )
  setDraftSessionMentions(
    draft,
    draftSessionMentions(draft).filter((ref) => !sessions.has(ref.id)),
  )
  const words = new Set(
    message.mentions.flatMap(({ word }) =>
      rest.includes(`@${word}`) || rest.includes(`\uFF20${word}`) ? [] : [word],
    ),
  )
  setDraftMentions(
    draft,
    draftMentions(draft).filter(({ word }) => !words.has(word)),
  )
  writeDraft(draft, rest)
  flushDraft(draft)
  return {
    draft,
    message: {
      ...message,
      attachments,
      artifacts: message.artifacts.filter((artifact) =>
        shownArtifacts.some((shown) => shown.id === artifact.id),
      ),
    },
  }
}

/** The draft `from` is about to be written to `to`, and its returned messages with it. */
export function moveReturnedMessages(from: string, to: string): void {
  moveReturnedText(from, to)
  for (const [id, item] of returned) {
    if (item.draft === to) returned.delete(id)
    else if (item.draft === from) returned.set(id, { ...item, draft: to })
  }
}
