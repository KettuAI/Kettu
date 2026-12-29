import { useMemo } from 'react'
import type { TFunction } from 'i18next'
import {
  mayHoldReplyCards,
  parseReplyCard,
  replyCardFences,
  replyCardName,
  type ReplyCard,
} from '@shared/reply-cards'
import { useThreadsStore } from '@renderer/stores/threads'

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
  // Older Chinese confirmations are stored verbatim in the thread.
  const legacySend = draftName === null ? '发出去吧' : `发出去吧（${draftName}）`
  if (said === legacySend) return t('cards.draft.sent')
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

/**
 * The distinguishing name of a draft card within its reply, or null when it is the only draft in
 * the reply or when the reply entry is unavailable (e.g. read-only previews).
 */
export function useDraftName(
  source: string,
  sessionId: string | null,
  entryId: string | null,
  t: TFunction<'session'>,
): string | null {
  const markdown = useThreadsStore((s) => {
    if (sessionId === null || entryId === null) return null
    const entry = s.replicas[sessionId]?.state?.byId[entryId]
    return entry?.kind === 'agent' ? entry.markdown : null
  })
  const fences = useMemo(() => draftFencesOf(markdown), [markdown])
  if (fences.length <= 1) return null
  const normalized = normalizeSource(source)
  const index = fences.findIndex((fence) => fence.source === normalized)
  return draftLabelFor(
    fences.map((fence) => fence.card),
    index,
    t,
  )
}
