import { describe, expect, it } from 'vitest'
import {
  hasThreadHistory,
  isCommentUnsent,
  isPending,
  type ArtifactComment,
  type CommentAnchor,
  type CommentThread,
} from '@shared/artifact-comments'
import { DOCUMENT_ENTRY } from '@shared/artifact-document-anchors'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import enArtifacts from '@shared/locales/en/artifacts.json'
import zhArtifacts from '@shared/locales/zh-CN/artifacts.json'
import {
  canInlineDeckThread,
  canInlineDocThread,
  matchingOpenThread,
  pruneSelection,
  rowSendKind,
  runBatchThreadOp,
  selectAllVisible,
  selectionSummary,
  threadNumbers,
  threadRowMenuKinds,
  threadState,
  toggleThreadSelection,
} from './comment-threads'

function anchor(patch: Partial<CommentAnchor> = {}): CommentAnchor {
  return {
    version: 1,
    path: ARTIFACT_ENTRY,
    page: null,
    offset: 14,
    tag: 'p',
    text: 'Body',
    missing: false,
    ...patch,
  }
}

function thread(patch: Partial<CommentThread> = {}): CommentThread {
  return {
    id: 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
    anchor: anchor(),
    comments: [
      {
        n: 0,
        author: { person: 'owner', session: null },
        createdAt: 1,
        sentAt: null,
        body: 'Fix this',
      },
    ],
    resolvedAt: null,
    sentAt: null,
    sentTo: null,
    ...patch,
  }
}

describe('reopened and missing-anchor comment threads', () => {
  it('treats a reopened thread with a missing anchor as pending and sendable', () => {
    const reopenedMissing = thread({
      anchor: anchor({ missing: true }),
      resolvedAt: null,
      sentAt: null,
      sentTo: null,
    })
    expect(isPending(reopenedMissing)).toBe(true)
    expect(threadState(reopenedMissing, null)).toEqual({ kind: 'gone' })
    expect(rowSendKind(reopenedMissing, 'open')).toBe('sendOnly')
  })

  it('offers Send again on already-sent open threads so legacy reopened threads are never locked', () => {
    const sentOpen = thread({
      anchor: anchor({ missing: true }),
      resolvedAt: null,
      sentAt: 10,
      sentTo: 'session-1',
    })
    expect(isPending(sentOpen)).toBe(false)
    expect(rowSendKind(sentOpen, 'open')).toBe('sendAgain')
    expect(rowSendKind(sentOpen, 'resolved')).toBeNull()
  })

  it('offers no send action on resolved threads', () => {
    const resolved = thread({ resolvedAt: 20, sentAt: 10, sentTo: 'session-1' })
    expect(rowSendKind(resolved, 'open')).toBeNull()
    expect(rowSendKind(resolved, 'resolved')).toBeNull()
  })
})

describe('canInlineDocThread', () => {
  const openDoc = { latest: true, commentsOpen: true }

  it('allows inline opening only for open, anchored document block threads on the latest version', () => {
    expect(
      canInlineDocThread(
        thread({ anchor: anchor({ path: DOCUMENT_ENTRY, offset: 12, missing: false }) }),
        openDoc,
      ),
    ).toBe(true)
  })

  it('falls back to the popover when the anchor is missing, page-level, resolved, or not latest', () => {
    expect(
      canInlineDocThread(
        thread({ anchor: anchor({ path: DOCUMENT_ENTRY, offset: 12, missing: true }) }),
        openDoc,
      ),
    ).toBe(false)
    expect(
      canInlineDocThread(
        thread({ anchor: anchor({ path: DOCUMENT_ENTRY, offset: null, missing: false }) }),
        openDoc,
      ),
    ).toBe(false)
    expect(
      canInlineDocThread(
        thread({ anchor: anchor({ path: ARTIFACT_ENTRY, offset: 12, missing: false }) }),
        openDoc,
      ),
    ).toBe(false)
    expect(
      canInlineDocThread(
        thread({
          anchor: anchor({ path: DOCUMENT_ENTRY, offset: 12, missing: false }),
          resolvedAt: 10,
        }),
        openDoc,
      ),
    ).toBe(false)
    expect(
      canInlineDocThread(
        thread({ anchor: anchor({ path: DOCUMENT_ENTRY, offset: 12, missing: false }) }),
        { latest: false, commentsOpen: true },
      ),
    ).toBe(false)
  })
})

describe('canInlineDeckThread', () => {
  const openDeck = { latest: true, commentsOpen: true, slideCount: 3 }

  it('allows inline opening for open threads targeting an existing slide', () => {
    expect(
      canInlineDeckThread(
        thread({
          anchor: anchor({
            path: ARTIFACT_ENTRY,
            page: { number: 2, name: 'Results' },
            missing: true,
          }),
        }),
        openDeck,
      ),
    ).toBe(true)
  })

  it('falls back to the popover for resolved threads or threads without a valid slide', () => {
    expect(
      canInlineDeckThread(
        thread({
          anchor: anchor({ path: ARTIFACT_ENTRY, page: { number: 2, name: 'Results' } }),
          resolvedAt: 5,
        }),
        openDeck,
      ),
    ).toBe(false)
    expect(
      canInlineDeckThread(
        thread({ anchor: anchor({ path: ARTIFACT_ENTRY, page: null }) }),
        openDeck,
      ),
    ).toBe(false)
    expect(
      canInlineDeckThread(
        thread({ anchor: anchor({ path: ARTIFACT_ENTRY, page: { number: 5, name: null } }) }),
        openDeck,
      ),
    ).toBe(false)
  })
})

describe('matchingOpenThread', () => {
  const T1 = 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D1'
  const T2 = 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D2'
  const T3 = 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'

  it('reuses an existing open thread on the same source element and keeps distinct child elements separate', () => {
    const parent = anchor({ path: ARTIFACT_ENTRY, offset: 14, tag: 'div', text: 'Card' })
    const child = anchor({ path: ARTIFACT_ENTRY, offset: 28, tag: 'p', text: 'Subtitle' })
    const threads = [
      thread({ id: T1, anchor: parent }),
      thread({ id: T2, anchor: parent }),
      thread({ id: T3, anchor: parent, resolvedAt: 99 }),
    ]

    // Returns the latest open match by default, or the preferred match when specified.
    expect(matchingOpenThread(threads, parent)?.id).toBe(T2)
    expect(matchingOpenThread(threads, parent, T1)?.id).toBe(T1)
    // A child element with a different source offset starts a new draft instead of reusing parent.
    expect(matchingOpenThread(threads, child)).toBeNull()
    // Resolved or missing-anchor threads are never reused.
    expect(
      matchingOpenThread(
        [
          thread({ id: T3, anchor: parent, resolvedAt: 99 }),
          thread({ id: T1, anchor: { ...parent, missing: true } }),
        ],
        parent,
      ),
    ).toBeNull()
  })

  it('matches document blocks by offset and slide/scripted elements by page, tag and text', () => {
    const docBlock = anchor({ path: DOCUMENT_ENTRY, offset: 42, tag: 'p', text: 'Intro' })
    const slideItem = anchor({
      path: ARTIFACT_ENTRY,
      page: { number: 2, name: 'Metrics' },
      offset: null,
      tag: 'h2',
      text: 'Revenue',
    })
    const threads = [thread({ id: T1, anchor: docBlock }), thread({ id: T2, anchor: slideItem })]

    expect(matchingOpenThread(threads, docBlock)?.id).toBe(T1)
    expect(matchingOpenThread(threads, { ...docBlock, offset: 88 })).toBeNull()

    expect(matchingOpenThread(threads, slideItem)?.id).toBe(T2)
    expect(matchingOpenThread(threads, { ...slideItem, text: 'Cost' })).toBeNull()
    expect(
      matchingOpenThread(threads, { ...slideItem, page: { number: 3, name: 'Next' } }),
    ).toBeNull()
  })
})

describe('threadRowMenuKinds and pin renumbering', () => {
  it('offers locate, send, mark resolved and delete for open rows', () => {
    const unsent = thread({ resolvedAt: null, sentAt: null })
    expect(threadRowMenuKinds(unsent, 'open', { canResolve: true, canDelete: true })).toEqual([
      'locate',
      'sendOnly',
      'resolve',
      'delete',
    ])

    const sent = thread({ resolvedAt: null, sentAt: 10, sentTo: 's1' })
    expect(threadRowMenuKinds(sent, 'open', { canResolve: true, canDelete: true })).toEqual([
      'locate',
      'sendAgain',
      'resolve',
      'delete',
    ])

    const gone = thread({ anchor: anchor({ missing: true }), resolvedAt: null, sentAt: null })
    expect(threadRowMenuKinds(gone, 'open', { canResolve: true, canDelete: false })).toEqual([
      'view',
      'sendOnly',
      'resolve',
    ])
  })

  it('offers locate/view, reopen and delete for resolved rows without send actions', () => {
    const resolved = thread({ resolvedAt: 20, sentAt: 10, sentTo: 's1' })
    expect(threadRowMenuKinds(resolved, 'resolved', { canResolve: true, canDelete: true })).toEqual(
      ['locate', 'reopen', 'delete'],
    )
    expect(
      threadRowMenuKinds(resolved, 'resolved', { canResolve: false, canDelete: false }),
    ).toEqual(['locate'])
  })

  it('renumbers remaining threads sequentially after one is deleted', () => {
    const t1 = thread({ id: 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D1' })
    const t2 = thread({ id: 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D2' })
    const t3 = thread({ id: 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3' })
    expect([...threadNumbers([t1, t2, t3]).entries()]).toEqual([
      [t1.id, 1],
      [t2.id, 2],
      [t3.id, 3],
    ])
    expect([...threadNumbers([t2, t3]).entries()]).toEqual([
      [t2.id, 1],
      [t3.id, 2],
    ])
  })
})

describe('per-message unsent state and thread history helpers', () => {
  it('marks every unsent user comment in an open thread and excludes sent comments, agent replies, and resolved threads', () => {
    const mixed = thread({
      comments: [
        { n: 0, author: { person: 'owner', session: null }, createdAt: 1, sentAt: 5, body: 'Sent' },
        {
          n: 1,
          author: { person: 'owner', session: 's1' },
          createdAt: 6,
          sentAt: null,
          body: 'AI',
        },
        {
          n: 2,
          author: { person: 'owner', session: null },
          createdAt: 7,
          sentAt: null,
          body: 'Draft 1',
        },
        {
          n: 3,
          author: { person: 'owner', session: null },
          createdAt: 8,
          sentAt: null,
          body: 'Draft 2',
        },
      ],
      sentAt: null,
      sentTo: null,
    })

    expect(mixed.comments.map((c, i) => isCommentUnsent(mixed, c, i))).toEqual([
      false,
      false,
      true,
      true,
    ])
    expect(hasThreadHistory(mixed)).toBe(true)

    const resolved = { ...mixed, resolvedAt: 20 }
    expect(resolved.comments.map((c, i) => isCommentUnsent(resolved, c, i))).toEqual([
      false,
      false,
      false,
      false,
    ])
  })

  it('distinguishes purely unsent threads from sent/reopened threads and supports legacy hosts without sentAt', () => {
    const purelyUnsent = thread({
      comments: [
        { n: 0, author: { person: 'owner', session: null }, createdAt: 1, sentAt: null, body: 'A' },
        { n: 1, author: { person: 'owner', session: null }, createdAt: 2, sentAt: null, body: 'B' },
      ],
    })
    expect(hasThreadHistory(purelyUnsent)).toBe(false)
    expect(purelyUnsent.comments.map((c, i) => isCommentUnsent(purelyUnsent, c, i))).toEqual([
      true,
      true,
    ])

    const reopenedSent = thread({
      comments: [
        {
          n: 0,
          author: { person: 'owner', session: null },
          createdAt: 1,
          sentAt: 5,
          body: 'Sent earlier',
        },
      ],
      sentAt: null,
      sentTo: null,
      resolvedAt: null,
    })
    expect(hasThreadHistory(reopenedSent)).toBe(true)
    expect(isCommentUnsent(reopenedSent, reopenedSent.comments[0]!, 0)).toBe(false)

    // Legacy host payload without `sentAt` falls back to marking only the last pending user message.
    const legacyComment = (body: string, session: string | null = null): ArtifactComment =>
      ({
        author: { person: 'owner', session },
        createdAt: 1,
        body,
      }) as ArtifactComment
    const legacy = thread({
      comments: [legacyComment('Old'), legacyComment('Reply', 's1'), legacyComment('Latest')],
    })
    expect(legacy.comments.map((c, i) => isCommentUnsent(legacy, c, i))).toEqual([
      false,
      false,
      true,
    ])
  })
})

describe('artifact comments bilingual locales', () => {
  const keys = [
    'newThread',
    'locate',
    'viewThread',
    'delete',
    'deleteThread',
    'deleteMessage',
    'deleteMessageFailed',
    'deleteTitle',
    'deleteTitleReplies',
    'deleteDescription',
    'deleteDescriptionReplies',
    'deleteConfirm',
    'deleting',
    'deleteFailed',
    'resolveFailed',
    'selectMode',
    'exitSelectMode',
    'selectAll',
    'clearSelection',
    'done',
    'selectNone',
    'selectRow',
    'batchBar',
    'deleteBatchConfirm',
    'deleteBatchPartial',
    'resolveBatchPartial',
    'resolving',
  ] as const

  const pluralKeys = [
    ['selectedCount_one', 'selectedCount_other'],
    ['sendSelected_one', 'sendSelected_other'],
    ['deleteBatchTitle_one', 'deleteBatchTitle_other'],
    ['deleteBatchDescription_one', 'deleteBatchDescription_other'],
  ] as const

  it('keeps English and Simplified Chinese keys present with matching placeholders', () => {
    const placeholders = (text: string) =>
      [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()
    for (const key of keys) {
      const en = enArtifacts.comments[key]
      const zh = zhArtifacts.comments[key]
      expect(typeof en).toBe('string')
      expect(typeof zh).toBe('string')
      expect(en.trim().length).toBeGreaterThan(0)
      expect(zh.trim().length).toBeGreaterThan(0)
      expect(placeholders(zh)).toEqual(placeholders(en))
    }
    for (const [enOneKey, otherKey] of pluralKeys) {
      const enOne = enArtifacts.comments[enOneKey]
      const enOther = enArtifacts.comments[otherKey]
      const zhOther = zhArtifacts.comments[otherKey]
      expect(typeof enOne).toBe('string')
      expect(typeof enOther).toBe('string')
      expect(typeof zhOther).toBe('string')
      expect(enOne.trim().length).toBeGreaterThan(0)
      expect(enOther.trim().length).toBeGreaterThan(0)
      expect(zhOther.trim().length).toBeGreaterThan(0)
      expect(placeholders(enOther)).toEqual(placeholders(enOne))
      expect(placeholders(zhOther)).toEqual(placeholders(enOther))
    }
    expect(enArtifacts.comments.deleteDescription).toContain('main session conversation')
    expect(enArtifacts.comments.deleteDescriptionReplies).toContain('main session conversation')
    expect(enArtifacts.comments.deleteBatchDescription_one).toContain('main session conversation')
    expect(enArtifacts.comments.deleteBatchDescription_other).toContain('main session conversation')
    expect(zhArtifacts.comments.deleteDescription).toContain('主会话')
    expect(zhArtifacts.comments.deleteDescriptionReplies).toContain('主会话')
    expect(
      zhArtifacts.comments.deleteBatchDescription_other.includes(
        zhArtifacts.comments.deleteDescription.slice(-16),
      ),
    ).toBe(true)
  })
})

describe('batch selection helpers', () => {
  const ordered = ['t1', 't2', 't3', 't4', 't5']

  it('toggles single threads and updates the anchor id', () => {
    const first = toggleThreadSelection(new Set(), ordered, 't2', null, false)
    expect([...first.selected]).toEqual(['t2'])
    expect(first.anchorId).toBe('t2')

    const second = toggleThreadSelection(first.selected, ordered, 't4', first.anchorId, false)
    expect([...second.selected]).toEqual(['t2', 't4'])
    expect(second.anchorId).toBe('t4')

    const third = toggleThreadSelection(second.selected, ordered, 't2', second.anchorId, false)
    expect([...third.selected]).toEqual(['t4'])
    expect(third.anchorId).toBe('t2')
  })

  it('selects and deselects contiguous ranges with Shift-click in both directions', () => {
    // Select downward from t2 to t4.
    const start = toggleThreadSelection(new Set(), ordered, 't2', null, false)
    const down = toggleThreadSelection(start.selected, ordered, 't4', start.anchorId, true)
    expect([...down.selected].sort()).toEqual(['t2', 't3', 't4'])
    expect(down.anchorId).toBe('t2')

    // Select upward from t4 to t1.
    const fromBottom = toggleThreadSelection(new Set(), ordered, 't4', null, false)
    const up = toggleThreadSelection(fromBottom.selected, ordered, 't1', fromBottom.anchorId, true)
    expect([...up.selected].sort()).toEqual(['t1', 't2', 't3', 't4'])
    expect(up.anchorId).toBe('t4')

    // Deselect range when Shift-clicking an already-selected item.
    const cleared = toggleThreadSelection(new Set(ordered), ordered, 't4', 't2', true)
    expect([...cleared.selected].sort()).toEqual(['t1', 't5'])
  })

  it('falls back to single toggle when shift anchor is no longer in the visible list', () => {
    const next = toggleThreadSelection(new Set(['t1']), ordered, 't3', 'missing', true)
    expect([...next.selected].sort()).toEqual(['t1', 't3'])
    expect(next.anchorId).toBe('t3')
  })

  it('computes visible selection summary, select-all, and pruning', () => {
    const all = selectAllVisible(ordered)
    expect([...all]).toEqual(ordered)
    expect(selectionSummary(ordered, all)).toEqual({
      count: 5,
      total: 5,
      allSelected: true,
      someSelected: false,
    })

    const pruned = pruneSelection(all, ['t2', 't4'])
    expect([...pruned]).toEqual(['t2', 't4'])
    expect(selectionSummary(['t2', 't3', 't4'], pruned)).toEqual({
      count: 2,
      total: 3,
      allSelected: false,
      someSelected: true,
    })
    expect(selectionSummary([], new Set())).toEqual({
      count: 0,
      total: 0,
      allSelected: false,
      someSelected: false,
    })
  })

  it('runs batch thread operations sequentially and reports partial failures cleanly', async () => {
    const threads = [
      thread({ id: 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D1' }),
      thread({ id: 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D2' }),
      thread({ id: 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3' }),
    ]
    const seen: string[] = []
    const result = await runBatchThreadOp(threads, async (item) => {
      seen.push(item.id)
      if (item.id === threads[1]!.id) throw new Error('disk busy')
    })
    expect(seen).toEqual(threads.map((item) => item.id))
    expect(result.succeededIds).toEqual([threads[0]!.id, threads[2]!.id])
    expect(result.failedIds).toEqual([threads[1]!.id])
    expect(result.firstError).toBe('disk busy')
  })
})
