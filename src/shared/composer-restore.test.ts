import { describe, expect, it } from 'vitest'
import type { Attachment, ThreadEntry, ThreadState, UserContent } from './thread'
import {
  decideRestorePlacement,
  EMPTY_SESSION_CANCEL_RESTORE_STATE,
  hasComposerDraftContent,
  inspectActiveTurnUserEntry,
  latestTurnEndId,
  markTrackedPromptQueued,
  recordSentPrompt,
  removeTrackedPrompt,
  resolveCancelRestoreTarget,
  resolveProjectRelativeAttachmentPath,
  userContentAttachmentIds,
  userContentText,
  type CancelRestorePayload,
  type ComposerDraftPresence,
  type SessionCancelRestoreState,
  type UserThreadEntry,
} from './composer-restore'

const EMPTY_DRAFT: ComposerDraftPresence = {
  text: '',
  attachmentCount: 0,
  artifactCount: 0,
  browserAnnotationCount: 0,
  commentCount: 0,
}

function makeAttachment(id: string, overrides: Partial<Attachment> = {}): Attachment {
  return {
    id,
    type: 'image',
    name: `${id}.png`,
    uri: null,
    mimeType: 'image/png',
    size: 1024,
    sent: null,
    thumb: null,
    blob: null,
    ...overrides,
  }
}

function makeUserEntry(
  id: string,
  text: string,
  attachments: Attachment[] = [],
  extra: Partial<UserThreadEntry> = {},
): UserThreadEntry {
  const content: UserContent[] = [
    ...(text ? [{ type: 'text' as const, text }] : []),
    ...attachments.map((attachment) => ({
      type: 'ref' as const,
      ref: { kind: 'attachment' as const, attachment },
    })),
  ]
  return { kind: 'user', id, content, ...extra }
}

function makeThread(entries: readonly ThreadEntry[]): Pick<ThreadState, 'order' | 'byId'> {
  return {
    order: entries.map((entry) => entry.id),
    byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
  }
}

function fallbackPayload(entry: UserThreadEntry): CancelRestorePayload<Attachment> {
  return {
    text: userContentText(entry.content),
    attachments: entry.content.flatMap((item) =>
      item.type === 'ref' && item.ref.kind === 'attachment' ? [item.ref.attachment] : [],
    ),
  }
}

describe('hasComposerDraftContent and decideRestorePlacement', () => {
  it('treats empty or whitespace-only draft without extras as empty and restores directly', () => {
    expect(hasComposerDraftContent(EMPTY_DRAFT)).toBe(false)
    expect(hasComposerDraftContent({ ...EMPTY_DRAFT, text: '   \n\t  ' })).toBe(false)
    expect(decideRestorePlacement({ ...EMPTY_DRAFT, text: '  ' })).toBe('restore_to_composer')
  })

  it('protects any non-empty draft (text, attachments, artifacts, browser annotations, or comments)', () => {
    expect(decideRestorePlacement({ ...EMPTY_DRAFT, text: 'follow up' })).toBe(
      'stash_preserve_draft',
    )
    expect(decideRestorePlacement({ ...EMPTY_DRAFT, attachmentCount: 1 })).toBe(
      'stash_preserve_draft',
    )
    expect(decideRestorePlacement({ ...EMPTY_DRAFT, artifactCount: 1 })).toBe(
      'stash_preserve_draft',
    )
    expect(decideRestorePlacement({ ...EMPTY_DRAFT, browserAnnotationCount: 1 })).toBe(
      'stash_preserve_draft',
    )
    expect(decideRestorePlacement({ ...EMPTY_DRAFT, commentCount: 1 })).toBe('stash_preserve_draft')
  })
})

describe('inspectActiveTurnUserEntry and latestTurnEndId', () => {
  it('returns the latest user-authored entry after the last turn_end', () => {
    const first = makeUserEntry('u1', 'first prompt')
    const second = makeUserEntry('u2', 'second prompt')
    const steered = makeUserEntry('u3', 'steered update', [], { steered: true })
    const thread = makeThread([
      first,
      { kind: 'turn_end', id: 'te1', stopReason: 'end_turn', durationMs: 100 },
      second,
      steered,
    ])
    expect(latestTurnEndId(thread)).toBe('te1')
    expect(inspectActiveTurnUserEntry(thread)).toEqual({ kind: 'user', entry: steered })
  })

  it('returns non_user when the active turn was started by approval, kettu, or another session', () => {
    const prior = makeUserEntry('u1', 'real user prompt')
    const te = { kind: 'turn_end', id: 'te1', stopReason: 'end_turn', durationMs: 50 } as const

    for (const synthetic of [
      makeUserEntry('u2', 'Implement the plan.', [], { approval: true }),
      makeUserEntry('u3', 'Workflow step reminder', [], { kettu: true }),
      makeUserEntry('u4', 'Delegated task', [], {
        from: { sessionId: 'parent', title: 'Parent session' },
      }),
    ]) {
      const thread = makeThread([prior, te, synthetic])
      expect(inspectActiveTurnUserEntry(thread)).toEqual({ kind: 'non_user' })
    }
  })

  it('returns none with latest turn_end id when no user entry follows the last turn_end', () => {
    const thread = makeThread([
      makeUserEntry('u1', 'done'),
      { kind: 'turn_end', id: 'te1', stopReason: 'end_turn', durationMs: 10 },
    ])
    expect(inspectActiveTurnUserEntry(thread)).toEqual({ kind: 'none', lastTurnEndId: 'te1' })
  })
})

describe('resolveCancelRestoreTarget', () => {
  it('skips when opt-in restorePrompt setting is disabled (even if restoreAttachments is true)', () => {
    const entry = makeUserEntry('u1', 'hello', [makeAttachment('a1')])
    const decision = resolveCancelRestoreTarget({
      settings: { restorePrompt: false, restoreAttachments: true },
      sessionActive: true,
      state: EMPTY_SESSION_CANCEL_RESTORE_STATE,
      activeTurn: { kind: 'user', entry },
      currentDraft: EMPTY_DRAFT,
      fallbackFromEntry: fallbackPayload,
    })
    expect(decision.action).toBe('skip')
    if (decision.action === 'skip') expect(decision.reason).toBe('disabled')
  })

  it('skips when the session has no active running turn', () => {
    const entry = makeUserEntry('u1', 'hello')
    const decision = resolveCancelRestoreTarget({
      settings: { restorePrompt: true, restoreAttachments: true },
      sessionActive: false,
      state: EMPTY_SESSION_CANCEL_RESTORE_STATE,
      activeTurn: { kind: 'user', entry },
      currentDraft: EMPTY_DRAFT,
      fallbackFromEntry: fallbackPayload,
    })
    expect(decision.action).toBe('skip')
    if (decision.action === 'skip') expect(decision.reason).toBe('not_running')
  })

  it('restores exact tracked prompt text without attachments when restoreAttachments is off', () => {
    const img = makeAttachment('a1')
    const entry = makeUserEntry('u1', 'Expanded quote\n\nfix bug', [
      { ...img, blob: 'a'.repeat(64), sent: 'image' },
    ])
    let state: SessionCancelRestoreState<Attachment, { quotes: string[] }> =
      EMPTY_SESSION_CANCEL_RESTORE_STATE
    state = recordSentPrompt(state, {
      id: 'snap-1',
      wireText: 'Expanded quote\n\nfix bug',
      attachmentIds: ['a1'],
      payload: {
        text: '[[quote:q1]] fix bug',
        attachments: [img],
        extras: { quotes: ['q1'] },
      },
      afterTurnEndId: null,
      sentAt: 1000,
    })

    const decision = resolveCancelRestoreTarget({
      settings: { restorePrompt: true, restoreAttachments: false },
      sessionActive: true,
      state,
      activeTurn: { kind: 'user', entry },
      currentDraft: EMPTY_DRAFT,
      fallbackFromEntry: fallbackPayload,
    })

    expect(decision.action).toBe('restore_to_composer')
    if (decision.action === 'restore_to_composer') {
      expect(decision.source).toBe('tracked')
      expect(decision.includeAttachments).toBe(false)
      expect(decision.payload.text).toBe('[[quote:q1]] fix bug')
      expect(decision.payload.attachments).toEqual([])
      expect(decision.payload.extras).toEqual({ quotes: ['q1'] })
    }
  })

  it('restores attachments when restoreAttachments is enabled and merges committed entry metadata', () => {
    const img = makeAttachment('a1')
    const committedImg = makeAttachment('a1', {
      blob: 'b'.repeat(64),
      sent: 'image',
      uri: 'file:///tmp/a1.png',
    })
    const entry = makeUserEntry('u1', 'check screenshot', [committedImg])

    let state: SessionCancelRestoreState<Attachment> = EMPTY_SESSION_CANCEL_RESTORE_STATE
    state = recordSentPrompt(state, {
      id: 'snap-1',
      wireText: 'check screenshot',
      attachmentIds: ['a1'],
      payload: { text: 'check screenshot', attachments: [img] },
      afterTurnEndId: null,
      sentAt: 1000,
    })

    const decision = resolveCancelRestoreTarget({
      settings: { restorePrompt: true, restoreAttachments: true },
      sessionActive: true,
      state,
      activeTurn: { kind: 'user', entry },
      currentDraft: EMPTY_DRAFT,
      fallbackFromEntry: fallbackPayload,
      mergeEntryPayload: (tracked, matched) => {
        const byId = new Map(
          matched.content.flatMap((c) =>
            c.type === 'ref' && c.ref.kind === 'attachment'
              ? [[c.ref.attachment.id, c.ref.attachment] as const]
              : [],
          ),
        )
        return {
          ...tracked,
          attachments: tracked.attachments.map((att) => byId.get(att.id) ?? att),
        }
      },
    })

    expect(decision.action).toBe('restore_to_composer')
    if (decision.action === 'restore_to_composer') {
      expect(decision.includeAttachments).toBe(true)
      expect(decision.payload.attachments).toEqual([committedImg])
    }
  })

  it('skips attachment-only prompts cleanly when restoreAttachments is disabled', () => {
    const img = makeAttachment('a1')
    const entry = makeUserEntry('u1', '', [img])
    const decision = resolveCancelRestoreTarget({
      settings: { restorePrompt: true, restoreAttachments: false },
      sessionActive: true,
      state: EMPTY_SESSION_CANCEL_RESTORE_STATE,
      activeTurn: { kind: 'user', entry },
      currentDraft: EMPTY_DRAFT,
      fallbackFromEntry: fallbackPayload,
    })

    expect(decision.action).toBe('skip')
    if (decision.action === 'skip') {
      expect(decision.reason).toBe('empty_payload')
    }
  })

  it('preserves non-empty composer draft by choosing stash_preserve_draft', () => {
    const entry = makeUserEntry('u1', 'original prompt')
    const decision = resolveCancelRestoreTarget({
      settings: { restorePrompt: true, restoreAttachments: true },
      sessionActive: true,
      state: EMPTY_SESSION_CANCEL_RESTORE_STATE,
      activeTurn: { kind: 'user', entry },
      currentDraft: { ...EMPTY_DRAFT, text: 'already typing a new prompt' },
      fallbackFromEntry: fallbackPayload,
    })

    expect(decision.action).toBe('stash_preserve_draft')
    if (decision.action === 'stash_preserve_draft') {
      expect(decision.payload.text).toBe('original prompt')
    }
  })

  it('prevents duplicate restoration on repeated cancel and optimistic-to-real entry replacement', () => {
    const optimistic = makeUserEntry('sending-1', 'fix lint')
    const real = makeUserEntry('entry-42', 'fix lint')

    let state: SessionCancelRestoreState<Attachment> = EMPTY_SESSION_CANCEL_RESTORE_STATE
    state = recordSentPrompt(state, {
      id: 'snap-1',
      wireText: 'fix lint',
      attachmentIds: [],
      payload: { text: 'fix lint', attachments: [] },
      afterTurnEndId: null,
      sentAt: 1000,
    })

    const first = resolveCancelRestoreTarget({
      settings: { restorePrompt: true, restoreAttachments: false },
      sessionActive: true,
      state,
      activeTurn: { kind: 'user', entry: optimistic },
      currentDraft: EMPTY_DRAFT,
      fallbackFromEntry: fallbackPayload,
    })
    expect(first.action).toBe('restore_to_composer')

    // Second cancel for the same optimistic entry skips.
    const dupOptimistic = resolveCancelRestoreTarget({
      settings: { restorePrompt: true, restoreAttachments: false },
      sessionActive: true,
      state: first.nextState,
      activeTurn: { kind: 'user', entry: optimistic },
      currentDraft: EMPTY_DRAFT,
      fallbackFromEntry: fallbackPayload,
    })
    expect(dupOptimistic.action).toBe('skip')
    if (dupOptimistic.action === 'skip') expect(dupOptimistic.reason).toBe('already_restored')

    // Replacing `sending-1` with host entry `entry-42` for the same turn still skips.
    const dupReal = resolveCancelRestoreTarget({
      settings: { restorePrompt: true, restoreAttachments: false },
      sessionActive: true,
      state: first.nextState,
      activeTurn: { kind: 'user', entry: real },
      currentDraft: EMPTY_DRAFT,
      fallbackFromEntry: fallbackPayload,
    })
    expect(dupReal.action).toBe('skip')
    if (dupReal.action === 'skip') expect(dupReal.reason).toBe('already_restored')
  })

  it('allows restoring again when the user resends the exact same text on a new turn', () => {
    const turn1 = makeUserEntry('entry-1', 'retry me')
    const turn2 = makeUserEntry('entry-2', 'retry me')

    let state: SessionCancelRestoreState<Attachment> = EMPTY_SESSION_CANCEL_RESTORE_STATE
    state = recordSentPrompt(state, {
      id: 'snap-1',
      wireText: 'retry me',
      attachmentIds: [],
      payload: { text: 'retry me', attachments: [] },
      afterTurnEndId: null,
      sentAt: 1000,
    })

    const first = resolveCancelRestoreTarget({
      settings: { restorePrompt: true, restoreAttachments: false },
      sessionActive: true,
      state,
      activeTurn: { kind: 'user', entry: turn1 },
      currentDraft: EMPTY_DRAFT,
      fallbackFromEntry: fallbackPayload,
    })
    expect(first.action).toBe('restore_to_composer')

    // User resends the exact same prompt on Turn 2 (even without a new client snapshot, e.g. reload).
    const secondWithoutSnapshot = resolveCancelRestoreTarget({
      settings: { restorePrompt: true, restoreAttachments: false },
      sessionActive: true,
      state: first.nextState,
      activeTurn: { kind: 'user', entry: turn2 },
      currentDraft: EMPTY_DRAFT,
      fallbackFromEntry: fallbackPayload,
    })
    expect(secondWithoutSnapshot.action).toBe('restore_to_composer')
    if (secondWithoutSnapshot.action === 'restore_to_composer') {
      expect(secondWithoutSnapshot.source).toBe('thread_entry')
      expect(secondWithoutSnapshot.payload.text).toBe('retry me')
    }

    // And with a new client snapshot recorded for Turn 2:
    const stateWithTurn2 = recordSentPrompt(first.nextState, {
      id: 'snap-2',
      wireText: 'retry me',
      attachmentIds: [],
      payload: { text: 'retry me', attachments: [] },
      afterTurnEndId: 'te-1',
      sentAt: 2000,
    })
    const secondWithSnapshot = resolveCancelRestoreTarget({
      settings: { restorePrompt: true, restoreAttachments: false },
      sessionActive: true,
      state: stateWithTurn2,
      activeTurn: { kind: 'user', entry: turn2 },
      currentDraft: EMPTY_DRAFT,
      fallbackFromEntry: fallbackPayload,
    })
    expect(secondWithSnapshot.action).toBe('restore_to_composer')
    if (secondWithSnapshot.action === 'restore_to_composer') {
      expect(secondWithSnapshot.source).toBe('tracked')
    }
  })

  it('ignores queued prompts and stale completed-turn snapshots when activeTurn is none', () => {
    let state: SessionCancelRestoreState<Attachment> = EMPTY_SESSION_CANCEL_RESTORE_STATE
    state = recordSentPrompt(state, {
      id: 'snap-old',
      wireText: 'finished turn',
      attachmentIds: [],
      payload: { text: 'finished turn', attachments: [] },
      afterTurnEndId: null,
      sentAt: 1000,
    })
    state = recordSentPrompt(state, {
      id: 'snap-queued',
      wireText: 'waiting in queue',
      attachmentIds: [],
      payload: { text: 'waiting in queue', attachments: [] },
      afterTurnEndId: 'te-1',
      sentAt: 2000,
    })
    state = markTrackedPromptQueued(state, 'snap-queued', 'q-1')

    // After `te-1`, `snap-old` belonged to an earlier turn and `snap-queued` is queued, so skip.
    const skipped = resolveCancelRestoreTarget({
      settings: { restorePrompt: true, restoreAttachments: false },
      sessionActive: true,
      state,
      activeTurn: { kind: 'none', lastTurnEndId: 'te-1' },
      currentDraft: EMPTY_DRAFT,
      fallbackFromEntry: fallbackPayload,
    })
    expect(skipped.action).toBe('skip')
    if (skipped.action === 'skip') expect(skipped.reason).toBe('no_prompt')

    // A non-queued prompt sent after `te-1` matches even before host echoes its user entry.
    state = recordSentPrompt(state, {
      id: 'snap-fresh',
      wireText: 'handoff prompt',
      attachmentIds: [],
      payload: { text: 'handoff prompt', attachments: [] },
      afterTurnEndId: 'te-1',
      sentAt: 3000,
    })
    const matched = resolveCancelRestoreTarget({
      settings: { restorePrompt: true, restoreAttachments: false },
      sessionActive: true,
      state,
      activeTurn: { kind: 'none', lastTurnEndId: 'te-1' },
      currentDraft: EMPTY_DRAFT,
      fallbackFromEntry: fallbackPayload,
    })
    expect(matched.action).toBe('restore_to_composer')
    if (matched.action === 'restore_to_composer') {
      expect(matched.payload.text).toBe('handoff prompt')
    }
  })

  it('removes failed tracked sends cleanly and skips non-user active turns', () => {
    let state: SessionCancelRestoreState<Attachment> = EMPTY_SESSION_CANCEL_RESTORE_STATE
    state = recordSentPrompt(state, {
      id: 'snap-failed',
      wireText: 'failed send',
      attachmentIds: [],
      payload: { text: 'failed send', attachments: [] },
      afterTurnEndId: null,
      sentAt: 1000,
    })
    state = removeTrackedPrompt(state, 'snap-failed')
    expect(state.recent).toHaveLength(0)

    const nonUser = resolveCancelRestoreTarget({
      settings: { restorePrompt: true, restoreAttachments: true },
      sessionActive: true,
      state,
      activeTurn: { kind: 'non_user' },
      currentDraft: EMPTY_DRAFT,
      fallbackFromEntry: fallbackPayload,
    })
    expect(nonUser.action).toBe('skip')
    if (nonUser.action === 'skip') expect(nonUser.reason).toBe('non_user_turn')
  })

  it('extracts attachment IDs in order from user content', () => {
    const entry = makeUserEntry('u1', 'hi', [makeAttachment('a1'), makeAttachment('a2')])
    expect(userContentAttachmentIds(entry.content)).toEqual(['a1', 'a2'])
  })
})

describe('resolveProjectRelativeAttachmentPath', () => {
  it('resolves files inside project root on POSIX and Windows (case-insensitive)', () => {
    expect(
      resolveProjectRelativeAttachmentPath('/work/app/src/index.ts', '/work/app', 'darwin'),
    ).toBe('src/index.ts')
    expect(
      resolveProjectRelativeAttachmentPath('/work/app/src/index.ts', '/work/app/', 'linux'),
    ).toBe('src/index.ts')
    expect(
      resolveProjectRelativeAttachmentPath('c:\\Work\\App\\src\\main.ts', 'C:\\Work\\App', 'win32'),
    ).toBe('src/main.ts')
  })

  it('returns null for paths outside project root, equal to root, or with parent traversal', () => {
    expect(resolveProjectRelativeAttachmentPath('/work/app', '/work/app', 'darwin')).toBeNull()
    expect(
      resolveProjectRelativeAttachmentPath('/work/app-other/a.ts', '/work/app', 'darwin'),
    ).toBeNull()
    expect(
      resolveProjectRelativeAttachmentPath('/work/app/../secret.txt', '/work/app', 'darwin'),
    ).toBeNull()
  })
})
