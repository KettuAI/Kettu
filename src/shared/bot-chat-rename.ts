// Shared state and submission orchestration for Bot chat rename dialogs.

export interface BotChatRenameTarget {
  id: string
}

export interface BotChatRenameDialogState {
  targetId: string | null
  draft: string
  saving: boolean
}

export const INITIAL_BOT_CHAT_RENAME_STATE: BotChatRenameDialogState = {
  targetId: null,
  draft: '',
  saving: false,
}

export type BotChatRenameSave<T extends BotChatRenameTarget = BotChatRenameTarget> = (
  target: T,
  nextTitle: string,
) => Promise<boolean>

/**
 * Syncs rename dialog state when the target chat ID changes.
 * Preserves the user's edited draft when the same `target.id` stays open (for example after a
 * failed save or an unrelated Bot store refresh).
 */
export function syncBotChatRenameTarget(
  state: BotChatRenameDialogState,
  target: BotChatRenameTarget | null,
  initialTitle: string,
): BotChatRenameDialogState {
  const nextTargetId = target?.id ?? null
  if (nextTargetId === state.targetId) return state
  return {
    targetId: nextTargetId,
    draft: target ? initialTitle : state.draft,
    saving: false,
  }
}

/** Returns the trimmed title ready to submit, or null when submitting is blocked. */
export function resolveBotChatRenameSubmission(
  state: BotChatRenameDialogState,
  target: BotChatRenameTarget | null,
): string | null {
  if (!target || state.saving) return null
  const nextTitle = state.draft.trim()
  return nextTitle.length > 0 ? nextTitle : null
}

/** Returns true when dismissing the dialog (backdrop, Escape, Cancel) is permitted. */
export function canCloseBotChatRenameDialog(saving: boolean): boolean {
  return !saving
}

/**
 * Runs a Bot chat rename RPC with caller-supplied error reporting and returns whether the save
 * succeeded so `BotChatRenameDialog` only closes after a real success.
 */
export async function saveBotChatRename(params: {
  botId: string
  chatId: string
  nextTitle: string
  renameChat: (botId: string, chatId: string, title: string) => Promise<unknown>
  onError: (error: unknown) => void
}): Promise<boolean> {
  try {
    await params.renameChat(params.botId, params.chatId, params.nextTitle)
    return true
  } catch (error) {
    params.onError(error)
    return false
  }
}

export type BotChatRenameSubmitOutcome = 'skipped' | 'saved' | 'failed' | 'stale'

export interface BotChatRenameSubmitDeps<T extends BotChatRenameTarget> {
  target: T | null
  draft: string
  saving: boolean
  onSave: BotChatRenameSave<T>
  onClose: () => void
  onSavingChange: (saving: boolean) => void
  onUnhandledError?: (error: unknown) => void
  /** Returns false when the dialog unmounted or switched to a different target mid-request. */
  isCurrentAttempt?: () => boolean
}

/**
 * Runs a single Bot chat rename submission from the dialog.
 * Only closes the dialog when `onSave` resolves `true` for the still-active attempt; on handled
 * failure (`false`) or rejection, keeps the dialog open with the user's draft intact and resets
 * `saving` so the user can edit or retry cleanly.
 */
export async function submitBotChatRenameDialog<T extends BotChatRenameTarget>(
  deps: BotChatRenameSubmitDeps<T>,
): Promise<BotChatRenameSubmitOutcome> {
  const nextTitle = resolveBotChatRenameSubmission(
    { targetId: deps.target?.id ?? null, draft: deps.draft, saving: deps.saving },
    deps.target,
  )
  if (!deps.target || nextTitle === null) return 'skipped'

  deps.onSavingChange(true)
  let saved = false
  let unhandledError: { value: unknown } | null = null
  try {
    saved = (await deps.onSave(deps.target, nextTitle)) === true
  } catch (error) {
    unhandledError = { value: error }
  }

  if (deps.isCurrentAttempt && !deps.isCurrentAttempt()) {
    return 'stale'
  }

  deps.onSavingChange(false)
  if (unhandledError !== null) {
    deps.onUnhandledError?.(unhandledError.value)
    return 'failed'
  }
  if (saved) {
    deps.onClose()
    return 'saved'
  }
  return 'failed'
}
