// Pure submission state machine for artifact comment drafts and thread replies.
// Compares the live draft against the submitted snapshot when a save or reply resolves so edits
// typed while a request is in flight are preserved instead of cleared or closed.

export interface CommentDraftSubmission {
  readonly id: number
  readonly body: string
  readonly revision: number
}

export interface CommentDraftState {
  readonly text: string
  readonly revision: number
  readonly inFlight: CommentDraftSubmission | null
  /** Body of the earlier submission that succeeded while the user continued editing. */
  readonly savedBody: string | null
  readonly error: string | null
}

export function createCommentDraftState(initial = ''): CommentDraftState {
  return {
    text: initial,
    revision: 0,
    inFlight: null,
    savedBody: null,
    error: null,
  }
}

export function editCommentDraft(state: CommentDraftState, nextText: string): CommentDraftState {
  if (nextText === state.text) return state
  return {
    ...state,
    text: nextText,
    revision: state.revision + 1,
  }
}

export function beginCommentDraftSubmit(
  state: CommentDraftState,
  nextId: number,
): { state: CommentDraftState; submission: CommentDraftSubmission | null } {
  if (!state.text.trim() || state.inFlight !== null) {
    return { state, submission: null }
  }
  const submission: CommentDraftSubmission = {
    id: nextId,
    body: state.text,
    revision: state.revision,
  }
  return {
    state: {
      ...state,
      inFlight: submission,
      savedBody: null,
      error: null,
    },
    submission,
  }
}

/**
 * Settles a succeeded comment/reply submission against the current draft.
 * Returns `unchanged: true` and clears the draft only when the current text still matches the
 * submitted snapshot; otherwise keeps the newer text and records which earlier version succeeded.
 */
export function succeedCommentDraftSubmit(
  state: CommentDraftState,
  submission: CommentDraftSubmission,
): { state: CommentDraftState; unchanged: boolean } {
  if (state.inFlight?.id !== submission.id) {
    return { state, unchanged: false }
  }
  if (state.text === submission.body) {
    return {
      state: {
        ...state,
        text: '',
        inFlight: null,
        savedBody: null,
        error: null,
      },
      unchanged: true,
    }
  }
  return {
    state: {
      ...state,
      inFlight: null,
      savedBody: submission.body,
      error: null,
    },
    unchanged: false,
  }
}

export function failCommentDraftSubmit(
  state: CommentDraftState,
  submission: CommentDraftSubmission,
  error: string,
): CommentDraftState {
  if (state.inFlight?.id !== submission.id) return state
  return {
    ...state,
    inFlight: null,
    error,
  }
}
