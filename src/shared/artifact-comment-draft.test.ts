import { describe, expect, it } from 'vitest'
import {
  beginCommentDraftSubmit,
  createCommentDraftState,
  editCommentDraft,
  failCommentDraftSubmit,
  succeedCommentDraftSubmit,
} from './artifact-comment-draft'

describe('artifact comment draft submission state', () => {
  it('clears and signals close when the draft is unchanged on completion', () => {
    let state = createCommentDraftState()
    state = editCommentDraft(state, 'Comment A')
    const started = beginCommentDraftSubmit(state, 1)
    expect(started.submission).toEqual({ id: 1, body: 'Comment A', revision: 1 })
    expect(started.state.inFlight).toEqual(started.submission)

    const settled = succeedCommentDraftSubmit(started.state, started.submission!)
    expect(settled.unchanged).toBe(true)
    expect(settled.state).toMatchObject({
      text: '',
      inFlight: null,
      savedBody: null,
      error: null,
    })
  })

  it('preserves newer edits typed while a comment save or reply request is in flight', () => {
    const state = editCommentDraft(createCommentDraftState(), 'A')
    const started = beginCommentDraftSubmit(state, 1)
    expect(started.submission?.body).toBe('A')

    // User keeps editing while request for A is still in flight.
    const edited = editCommentDraft(started.state, 'B')
    expect(edited.text).toBe('B')
    expect(edited.inFlight?.body).toBe('A')

    // Request for A succeeds: keep B in the draft and report which earlier version succeeded.
    const settled = succeedCommentDraftSubmit(edited, started.submission!)
    expect(settled.unchanged).toBe(false)
    expect(settled.state).toMatchObject({
      text: 'B',
      inFlight: null,
      savedBody: 'A',
      error: null,
    })

    // Submitting B next without further edits clears and signals close.
    const second = beginCommentDraftSubmit(settled.state, 2)
    expect(second.submission?.body).toBe('B')
    expect(second.state.savedBody).toBeNull()
    const secondSettled = succeedCommentDraftSubmit(second.state, second.submission!)
    expect(secondSettled.unchanged).toBe(true)
    expect(secondSettled.state.text).toBe('')
    expect(secondSettled.state.savedBody).toBeNull()
  })

  it('keeps the draft open if the user cleared it while a prior submission was in flight', () => {
    const started = beginCommentDraftSubmit(editCommentDraft(createCommentDraftState(), 'A'), 1)
    const cleared = editCommentDraft(started.state, '')
    const settled = succeedCommentDraftSubmit(cleared, started.submission!)
    expect(settled.unchanged).toBe(false)
    expect(settled.state.text).toBe('')
    expect(settled.state.savedBody).toBe('A')
  })

  it('clears and signals close when edits revert back to the exact submitted snapshot', () => {
    const started = beginCommentDraftSubmit(editCommentDraft(createCommentDraftState(), 'A'), 1)
    const edited = editCommentDraft(started.state, 'AB')
    const reverted = editCommentDraft(edited, 'A')
    const settled = succeedCommentDraftSubmit(reverted, started.submission!)
    expect(settled.unchanged).toBe(true)
    expect(settled.state.text).toBe('')
    expect(settled.state.savedBody).toBeNull()
  })

  it('preserves newer edits when the in-flight request fails and allows retrying with them', () => {
    const started = beginCommentDraftSubmit(editCommentDraft(createCommentDraftState(), 'A'), 1)
    const edited = editCommentDraft(started.state, 'B')
    const failed = failCommentDraftSubmit(edited, started.submission!, 'network error')
    expect(failed).toMatchObject({
      text: 'B',
      inFlight: null,
      savedBody: null,
      error: 'network error',
    })

    const retry = beginCommentDraftSubmit(failed, 2)
    expect(retry.submission?.body).toBe('B')
    expect(retry.state.error).toBeNull()
  })

  it('rejects blank submissions, concurrent submits, and stale settlements', () => {
    const empty = createCommentDraftState('   ')
    expect(beginCommentDraftSubmit(empty, 1).submission).toBeNull()

    const started = beginCommentDraftSubmit(editCommentDraft(createCommentDraftState(), 'A'), 1)
    expect(beginCommentDraftSubmit(started.state, 2).submission).toBeNull()

    const staleSubmission = { id: 99, body: 'A', revision: 1 }
    expect(succeedCommentDraftSubmit(started.state, staleSubmission)).toEqual({
      state: started.state,
      unchanged: false,
    })
    expect(failCommentDraftSubmit(started.state, staleSubmission, 'stale')).toBe(started.state)
  })
})
