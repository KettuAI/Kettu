// What is filled in on the pages that make something new (New Bot, New routine, New workflow),
// kept while another page shows: until the thing is made or the user cancels. In this window's
// memory alone, and by computer, so that nothing written for one shows on another. A form gives
// only what may be kept: never a password or a key.

import { useCallback, useEffect, useRef } from 'react'
import { sameFormDraft } from '@shared/form-draft-match'

interface FormDraft {
  hostId: string | null
  values: object
}

const drafts = new Map<string, FormDraft>()

export function readFormDraft<T extends object>(key: string | null): T | null {
  return key === null ? null : ((drafts.get(key)?.values as T | undefined) ?? null)
}

export function keepFormDraft(key: string, hostId: string | null, values: object): void {
  drafts.set(key, { hostId, values })
}

/** Forgets the draft of `key`, or every draft without one. */
export function dropFormDrafts(key?: string): void {
  if (key === undefined) drafts.clear()
  else drafts.delete(key)
}

/**
 * Forgets the draft of `key` only when it still matches `expected`, preserving newer edits written
 * after an earlier submit was sent.
 */
export function dropFormDraftIfMatching<T extends object>(
  key: string | null,
  expected: T,
  matches: (stored: T, expected: T) => boolean = sameFormDraft,
): boolean {
  if (key === null) return false
  const stored = readFormDraft<T>(key)
  if (stored === null || !matches(stored, expected)) return false
  drafts.delete(key)
  return true
}

/** Forgets the drafts for a computer that is no longer paired. */
export function dropHostFormDrafts(hostId: string): void {
  for (const [key, draft] of drafts) if (draft.hostId === hostId) drafts.delete(key)
}

/** New Bot's draft: one for the plain form, and one for each entry that brings its fields. */
export function newBotDraftKey(
  hostId: string | null,
  { example, prefill }: { example?: string | null; prefill?: BotPrefill | null } = {},
): string {
  const template = prefill?.fromTemplate?.templateId
  const brought = template
    ? `template:${template}`
    : prefill
      ? `card:${prefill.proposal?.entryId ?? ''}`
      : `example:${example ?? ''}`
  return `bot:${hostId ?? ''}:${brought}`
}

interface BotPrefill {
  proposal?: { entryId: string }
  fromTemplate?: { templateId: string }
}

export function newWorkflowDraftKey(hostId: string | null): string {
  return `workflow:${hostId ?? ''}`
}

function sameValues<T extends object>(a: T, b: T): boolean {
  return (Object.keys(b) as (keyof T)[]).every((name) => Object.is(a[name], b[name]))
}

/**
 * Keeps `values` under `key` from the first change on; with a null key, nothing. Returns what
 * forgets them for good, for when the thing is made or the user cancels.
 */
export function useFormDraft<T extends object>(
  key: string | null,
  hostId: string | null,
  values: T,
): () => void {
  const first = useRef(values)
  const done = useRef(false)
  useEffect(() => {
    if (key === null || done.current) return
    if (!drafts.has(key) && sameValues(first.current, values)) return
    keepFormDraft(key, hostId, values)
  })
  return useCallback(() => {
    done.current = true
    if (key !== null) dropFormDrafts(key)
  }, [key])
}
