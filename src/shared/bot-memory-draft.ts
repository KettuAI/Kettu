// Pure draft normalization, loading guards, dirty tracking, and validation for Bot memory editor.

export interface BotMemoryDraftFields {
  title: string
  description: string
  body: string
}

export interface BotMemoryTargetLike {
  botId: string
  mode: 'create' | 'edit'
  entryId?: string
  from: 'chat' | 'settings'
}

export type BotMemoryValidationError = 'titleRequired'

export function normalizeBotMemoryDraft(fields: BotMemoryDraftFields): BotMemoryDraftFields {
  return {
    title: fields.title.trim(),
    description: fields.description.trim(),
    body: fields.body.replace(/\r\n?/g, '\n').trim(),
  }
}

/** True while an existing Bot memory entry is still being fetched and cannot be edited or saved. */
export function isBotMemoryLoading(params: {
  mode: 'create' | 'edit'
  loadedEntry: boolean
  degraded: boolean
}): boolean {
  return !params.degraded && params.mode === 'edit' && !params.loadedEntry
}

/**
 * Prevents async `memory.get` responses from hydrating over in-progress user input or re-hydrating
 * an already-loaded entry.
 */
export function shouldHydrateBotMemory(params: {
  entryKey: string
  hydratedKey: string | null
  userEdited: boolean
  found: boolean
}): boolean {
  return params.found && !params.userEdited && params.hydratedKey !== params.entryKey
}

export function isBotMemoryDraftEqual(a: BotMemoryDraftFields, b: BotMemoryDraftFields): boolean {
  const normA = normalizeBotMemoryDraft(a)
  const normB = normalizeBotMemoryDraft(b)
  return (
    normA.title === normB.title &&
    normA.description === normB.description &&
    normA.body === normB.body
  )
}

/**
 * Returns true when normalized fields differ from the loaded entry (or empty baseline in create
 * mode, or the already-created entry baseline after an in-place save). Reverting edits back to the
 * baseline clears dirty; loading, missing, degraded, or read-only states are never dirty.
 */
export function isBotMemoryDraftDirty(params: {
  mode: 'create' | 'edit'
  loadedEntry: boolean
  entry: BotMemoryDraftFields | null
  draft: BotMemoryDraftFields
  isReadOnly: boolean
  degraded: boolean
}): boolean {
  if (params.isReadOnly || params.degraded) return false
  if (params.mode === 'create') {
    if (params.entry) return !isBotMemoryDraftEqual(params.draft, params.entry)
    const current = normalizeBotMemoryDraft(params.draft)
    return current.title !== '' || current.description !== '' || current.body !== ''
  }
  if (!params.loadedEntry || !params.entry) return false
  return !isBotMemoryDraftEqual(params.draft, params.entry)
}

export function validateBotMemoryDraft(
  draft: Pick<BotMemoryDraftFields, 'title'>,
): BotMemoryValidationError | null {
  if (draft.title.trim().length === 0) return 'titleRequired'
  return null
}

/**
 * Guards submit button enablement, keyboard save shortcuts, and submit early-return so an
 * unloaded edit target can never overwrite existing memory content.
 */
export function canSubmitBotMemory(params: {
  mode: 'create' | 'edit'
  loadedEntry: boolean
  entry: BotMemoryDraftFields | null
  draft: BotMemoryDraftFields
  isReadOnly: boolean
  degraded: boolean
  busy: boolean
}): boolean {
  if (params.busy || params.isReadOnly || params.degraded) return false
  if (params.mode === 'edit' && (!params.loadedEntry || !params.entry)) return false
  if (validateBotMemoryDraft(params.draft) !== null) return false
  return isBotMemoryDraftDirty(params)
}

export function sameBotMemoryTarget(
  a: BotMemoryTargetLike | null,
  b: BotMemoryTargetLike | null,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.botId !== b.botId || a.mode !== b.mode) return false
  if (a.mode === 'edit' && b.mode === 'edit') return a.entryId === b.entryId
  return a.from === b.from
}
