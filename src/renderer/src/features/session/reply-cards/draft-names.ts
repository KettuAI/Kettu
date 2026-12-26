import { useCallback, useContext, useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import type { TFunction } from 'i18next'
import {
  mayHoldReplyCards,
  parseReplyCard,
  replyCardFences,
  replyCardName,
  type ReplyCard,
} from '@shared/reply-cards'
import { useThreadsStore } from '@renderer/stores/threads'
import { ReplyMarkdownContext } from '../markdown/live'

interface DraftFence {
  source: string
  card: ReplyCard
}

const normalizeSource = (source: string): string =>
  source.replace(/\r\n?/g, '\n').replace(/\n$/, '')

/** All `ui draft` blocks in a reply's Markdown, in document order. */
export function draftFencesOf(markdown: string | null): DraftFence[] {
  if (!markdown || !mayHoldReplyCards(markdown)) return []
  return replyCardFences(markdown.replace(/\r\n?/g, '\n').split('\n'))
    .filter((fence) => replyCardName(fence.meta) === 'draft')
    .map((fence) => ({
      source: normalizeSource(fence.source),
      card: parseReplyCard('draft', fence.source, true),
    }))
}

function candidateOf(card: ReplyCard): string {
  const title = card.set.title?.trim()
  if (title) return title
  return [card.set.to?.trim(), card.set.subject?.trim()].filter(Boolean).join(' · ')
}

/**
 * The label identifying one draft among several in the same reply, or null when the reply holds at
 * most one draft so existing single-draft wording stays unchanged.
 */
export function draftLabelFor(
  drafts: readonly ReplyCard[],
  index: number,
  t: TFunction<'session'>,
): string | null {
  if (drafts.length <= 1 || index < 0 || index >= drafts.length) return null
  const bases = drafts.map(candidateOf)
  const counts = new Map<string, number>()
  for (const base of bases) {
    if (base !== '') counts.set(base, (counts.get(base) ?? 0) + 1)
  }
  const nthLabels = drafts.map((_, i) => t('cards.draft.nth', { n: i + 1 }))
  const nthSet = new Set(nthLabels)
  const base = bases[index]!
  if (base !== '' && counts.get(base) === 1 && !nthSet.has(base)) return base
  return nthLabels[index]!
}

/** Outgoing user message when sending or using a draft. */
export function draftSubmitText(
  card: ReplyCard,
  body: string,
  edited: boolean,
  draftName: string | null,
  t: TFunction<'session'>,
): string {
  if (edited) {
    const head =
      draftName !== null
        ? t('cards.draft.sayEditedNamed', { name: draftName })
        : t('cards.draft.sayEdited')
    return `${head}\n\n${body.trim()}`
  }
  if (draftName !== null) {
    return card.set.to
      ? t('cards.draft.saySendNamed', { name: draftName })
      : t('cards.draft.sayUseNamed', { name: draftName })
  }
  return card.set.to ? t('cards.draft.saySend') : t('cards.draft.sayUse')
}

/** Outgoing user message when asking the agent to adjust a draft's tone or wording. */
export function draftChangeText(
  how: string,
  body: string,
  edited: boolean,
  draftName: string | null,
  t: TFunction<'session'>,
): string {
  const head =
    draftName !== null
      ? t('cards.draft.sayChangeNamed', { how, name: draftName })
      : t('cards.draft.sayChange', { how })
  return head + (edited ? `\n\n${body.trim()}` : '')
}

/**
 * Matches the user's follow-up message against a draft card. When a reply holds multiple drafts,
 * legacy unnamed confirmations are left unmatched so neither draft is falsely marked Sent.
 */
export function draftAnswerOf(
  card: ReplyCard,
  said: string,
  t: TFunction<'session'>,
  draftName: string | null,
): string | null {
  if (draftName !== null) {
    if (said === t('cards.draft.saySendNamed', { name: draftName })) return t('cards.draft.sent')
    if (said === t('cards.draft.sayUseNamed', { name: draftName })) return t('cards.draft.used')
    const edited = t('cards.draft.sayEditedNamed', { name: draftName })
    return said === edited || said.startsWith(`${edited}\n`)
      ? t(card.set.to ? 'cards.draft.sent' : 'cards.draft.used')
      : null
  }
  if (said === t('cards.draft.saySend')) return t('cards.draft.sent')
  if (said === t('cards.draft.sayUse')) return t('cards.draft.used')
  return said.startsWith(t('cards.draft.sayEdited'))
    ? t(card.set.to ? 'cards.draft.sent' : 'cards.draft.used')
    : null
}

// Fallback registry for drafts mounted directly under the same EntryIdContext without Markdown or
// stored agent markdown (such as isolated block mounts).
interface MountedDraft {
  id: string
  card: ReplyCard
}

const mountedByReply = new Map<string, readonly MountedDraft[]>()
const listenersByReply = new Map<string, Set<() => void>>()
const NO_MOUNTED: readonly MountedDraft[] = []

function emitReply(group: string): void {
  const listeners = listenersByReply.get(group)
  if (!listeners) return
  for (const listener of listeners) listener()
}

function subscribeReply(group: string | null, listener: () => void): () => void {
  if (group === null) return () => {}
  let listeners = listenersByReply.get(group)
  if (!listeners) listenersByReply.set(group, (listeners = new Set()))
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) listenersByReply.delete(group)
  }
}

function readMounted(group: string | null): readonly MountedDraft[] {
  return group === null ? NO_MOUNTED : (mountedByReply.get(group) ?? NO_MOUNTED)
}

/**
 * The distinguishing name of a draft card within its reply, or null when it is the only draft in
 * the reply. Call only for `card.type === 'draft'`.
 */
export function useDraftName(
  card: ReplyCard,
  source: string,
  sessionId: string | null,
  entryId: string | null,
  instanceId: string,
  t: TFunction<'session'>,
): string | null {
  const contextMarkdown = useContext(ReplyMarkdownContext)
  const storedMarkdown = useThreadsStore((s) => {
    if (sessionId === null || entryId === null) return null
    const entry = s.replicas[sessionId]?.state?.byId[entryId]
    return entry?.kind === 'agent' ? entry.markdown : null
  })
  const markdown = contextMarkdown ?? storedMarkdown
  const fences = useMemo(() => draftFencesOf(markdown), [markdown])
  const fallbackGroup =
    fences.length === 0 && entryId !== null ? `${sessionId ?? ''}\0${entryId}` : null

  useLayoutEffect(() => {
    if (fallbackGroup === null) return
    const current = mountedByReply.get(fallbackGroup) ?? NO_MOUNTED
    const next = [...current.filter((item) => item.id !== instanceId), { id: instanceId, card }]
    mountedByReply.set(fallbackGroup, next)
    emitReply(fallbackGroup)
    return () => {
      const latest = mountedByReply.get(fallbackGroup)
      if (!latest) return
      const kept = latest.filter((item) => item.id !== instanceId)
      if (kept.length === 0) mountedByReply.delete(fallbackGroup)
      else mountedByReply.set(fallbackGroup, kept)
      emitReply(fallbackGroup)
    }
  }, [fallbackGroup, instanceId, card])

  const subscribe = useCallback(
    (listener: () => void) => subscribeReply(fallbackGroup, listener),
    [fallbackGroup],
  )
  const mounted = useSyncExternalStore(
    subscribe,
    () => readMounted(fallbackGroup),
    () => NO_MOUNTED,
  )

  if (fences.length > 0) {
    const normalized = normalizeSource(source)
    const index = fences.findIndex((fence) => fence.source === normalized)
    return draftLabelFor(
      fences.map((fence) => fence.card),
      index,
      t,
    )
  }
  if (mounted.length > 1) {
    const index = mounted.findIndex((item) => item.id === instanceId)
    return draftLabelFor(
      mounted.map((item) => item.card),
      index,
      t,
    )
  }
  return null
}
