import { describe, expect, it } from 'vitest'
import type { ThreadEntry } from './thread'
import { resolveOutlineTotalTurns } from './outline'
import { alignOutlineList, LIST_PAD, LIST_ROW } from './outline-hover-follow'
import { turnsFrom } from './rewind'

describe('resolveOutlineTotalTurns', () => {
  it('counts all turns from the host outline including unloaded earlier pages and middle gaps', () => {
    const listed = Array.from({ length: 35 }, (_, i) => ({
      entryId: `u-${i}`,
      pos: i * 2,
    }))
    // Only the last 10 turns (pos 50..68) are loaded in the replica; earlier turns sit before `older = 50`.
    const loadedUserIds = listed.slice(25).map((entry) => entry.entryId)

    expect(
      resolveOutlineTotalTurns({
        listed,
        loadedUserIds,
        hasState: true,
        older: 50,
        gap: null,
      }),
    ).toBe(35)

    // With a jumped prefix and an unloaded middle gap (pos 10..50), entries inside the gap stay counted.
    const jumpedLoaded = [...listed.slice(0, 5), ...listed.slice(25)].map((e) => e.entryId)
    expect(
      resolveOutlineTotalTurns({
        listed,
        loadedUserIds: jumpedLoaded,
        hasState: true,
        older: null,
        gap: { from: 10, before: 50 },
      }),
    ).toBe(35)
  })

  it('includes a newly sent turn not yet reflected in the cached host outline', () => {
    const listed = [
      { entryId: 'u-0', pos: 0 },
      { entryId: 'u-1', pos: 2 },
      { entryId: 'u-2', pos: 4 },
    ]
    expect(
      resolveOutlineTotalTurns({
        listed,
        loadedUserIds: ['u-1', 'u-2', 'u-3'],
        hasState: true,
        older: 2,
        gap: null,
      }),
    ).toBe(4)
  })

  it('excludes in-range removed turns after a rewind while outline refresh is in flight', () => {
    const listed = [
      { entryId: 'u-0', pos: 0 },
      { entryId: 'u-1', pos: 2 },
      { entryId: 'u-2', pos: 4 },
      { entryId: 'u-3', pos: 6 },
    ]
    // Turns u-2 and u-3 were rewound out of the loaded tail (older = 2); u-0 before older stays counted.
    expect(
      resolveOutlineTotalTurns({
        listed,
        loadedUserIds: ['u-1'],
        hasState: true,
        older: 2,
        gap: null,
      }),
    ).toBe(2)
  })

  it('returns null instead of a too-small count when earlier or gapped messages are unloaded and host outline is unavailable', () => {
    expect(
      resolveOutlineTotalTurns({
        listed: null,
        loadedUserIds: ['u-25', 'u-26', 'u-27'],
        hasState: true,
        older: 50,
        gap: null,
      }),
    ).toBeNull()

    expect(
      resolveOutlineTotalTurns({
        listed: null,
        loadedUserIds: ['u-0', 'u-1', 'u-25'],
        hasState: true,
        older: null,
        gap: { from: 10, before: 50 },
      }),
    ).toBeNull()

    expect(
      resolveOutlineTotalTurns({
        listed: null,
        loadedUserIds: [],
        hasState: false,
        older: null,
        gap: null,
      }),
    ).toBeNull()
  })

  it('falls back to loaded user turns when the whole thread is in memory without older pages or gaps', () => {
    expect(
      resolveOutlineTotalTurns({
        listed: null,
        loadedUserIds: ['u-0', 'u-1', 'u-2'],
        hasState: true,
        older: null,
        gap: null,
      }),
    ).toBe(3)
  })

  it('returns listed count even before replica state hydrates when cached outline exists', () => {
    const listed = [
      { entryId: 'u-0', pos: 0 },
      { entryId: 'u-1', pos: 2 },
    ]
    expect(
      resolveOutlineTotalTurns({
        listed,
        loadedUserIds: [],
        hasState: false,
        older: null,
        gap: null,
      }),
    ).toBe(2)
  })

  it('excludes steered mid-turn messages from the turn count across active, reopened, and paged sessions (#11475)', () => {
    // 2 turns + 1 steered follow-up in a reopened/listed session matches turnsFrom (2, not 3).
    const entries: ThreadEntry[] = [
      { kind: 'user', id: 'u-0', content: [{ type: 'text', text: 'Make a list' }] },
      {
        kind: 'user',
        id: 'u-steer',
        content: [{ type: 'text', text: 'Include dates' }],
        steered: true,
      },
      { kind: 'agent', id: 'a-0', markdown: 'List with dates.', attachments: [], streaming: false },
      { kind: 'user', id: 'u-1', content: [{ type: 'text', text: 'Sort by date' }] },
      { kind: 'agent', id: 'a-1', markdown: 'Sorted.', attachments: [], streaming: false },
    ]
    const thread = {
      order: entries.map((e) => e.id),
      byId: Object.fromEntries(entries.map((e) => [e.id, e])),
    }
    const editTurns = turnsFrom(thread, 0)
    expect(editTurns).toBe(2)

    const listed = [
      { entryId: 'u-0', pos: 0 },
      { entryId: 'u-steer', pos: 1, steered: true as const },
      { entryId: 'u-1', pos: 3 },
    ]
    // Active / reopened with host outline.
    expect(
      resolveOutlineTotalTurns({
        listed,
        loadedUserIds: ['u-0', 'u-steer', 'u-1'],
        loadedSteeredIds: ['u-steer'],
        hasState: true,
        older: null,
        gap: null,
      }),
    ).toBe(editTurns)

    // In-memory before host outline arrives.
    expect(
      resolveOutlineTotalTurns({
        listed: null,
        loadedUserIds: ['u-0', 'u-steer', 'u-1'],
        loadedSteeredIds: ['u-steer'],
        hasState: true,
        older: null,
        gap: null,
      }),
    ).toBe(editTurns)

    // Newly sent steered message in replica before host outline refreshes does not add a turn.
    expect(
      resolveOutlineTotalTurns({
        listed: [
          { entryId: 'u-0', pos: 0 },
          { entryId: 'u-1', pos: 3 },
        ],
        loadedUserIds: ['u-0', 'u-1', 'u-new-steer'],
        loadedSteeredIds: ['u-new-steer'],
        hasState: true,
        older: null,
        gap: null,
      }),
    ).toBe(2)

    // Paged session: 40 turns + 1 unloaded steered message before `older` and 1 inside a middle gap.
    const pagedListed = [
      ...Array.from({ length: 40 }, (_, i) => ({ entryId: `t-${i}`, pos: i * 3 })),
      { entryId: 'steer-early', pos: 1, steered: true as const },
      { entryId: 'steer-gap', pos: 46, steered: true as const },
    ]
    expect(
      resolveOutlineTotalTurns({
        listed: pagedListed,
        loadedUserIds: pagedListed.slice(30, 40).map((e) => e.entryId),
        loadedSteeredIds: [],
        hasState: true,
        older: 90,
        gap: null,
      }),
    ).toBe(40)
    expect(
      resolveOutlineTotalTurns({
        listed: pagedListed,
        loadedUserIds: [
          ...pagedListed.slice(0, 5).map((e) => e.entryId),
          'steer-early',
          ...pagedListed.slice(30, 40).map((e) => e.entryId),
        ],
        loadedSteeredIds: ['steer-early'],
        hasState: true,
        older: null,
        gap: { from: 15, before: 90 },
      }),
    ).toBe(40)

    // Older host omitting `steered` still excludes loaded steered entries via `loadedSteeredIds`.
    expect(
      resolveOutlineTotalTurns({
        listed: [
          { entryId: 'u-0', pos: 0 },
          { entryId: 'u-steer', pos: 1 },
          { entryId: 'u-1', pos: 3 },
        ],
        loadedUserIds: ['u-0', 'u-steer', 'u-1'],
        loadedSteeredIds: ['u-steer'],
        hasState: true,
        older: null,
        gap: null,
      }),
    ).toBe(2)
  })
})

describe('alignOutlineList with headerHeight', () => {
  it('aligns every row center with targetY on a short 3-turn list when headerHeight is present', () => {
    const headerHeight = 28
    for (let index = 0; index < 3; index++) {
      const targetY = 300 + index * 10
      const aligned = alignOutlineList({
        index,
        rowCount: 3,
        rowHeight: LIST_ROW,
        headerHeight,
        maxList: 400,
        targetY,
        boundTop: 40,
        boundBottom: 700,
        currentTop: null,
      })
      const renderedCenterY =
        aligned.top + headerHeight + LIST_PAD + (index + 0.5) * LIST_ROW - aligned.scroll
      expect(renderedCenterY).toBeCloseTo(targetY, 5)
    }
  })

  it('aligns pointed rows on a scrollable 35-turn list both on initial open and while following', () => {
    const headerHeight = 28
    const maxList = 320
    const boundTop = 40
    const boundBottom = 720

    // Initial open on a middle row
    const initial = alignOutlineList({
      index: 18,
      rowCount: 35,
      rowHeight: LIST_ROW,
      headerHeight,
      maxList,
      targetY: 360,
      boundTop,
      boundBottom,
      currentTop: null,
    })
    const initialCenter =
      initial.top + headerHeight + LIST_PAD + (18 + 0.5) * LIST_ROW - initial.scroll
    expect(initialCenter).toBeCloseTo(360, 5)

    // Following down to row 24 keeps the pointed row aligned with its dash
    const followed = alignOutlineList({
      index: 24,
      rowCount: 35,
      rowHeight: LIST_ROW,
      headerHeight,
      maxList,
      targetY: 410,
      boundTop,
      boundBottom,
      currentTop: initial.top,
    })
    const followedCenter =
      followed.top + headerHeight + LIST_PAD + (24 + 0.5) * LIST_ROW - followed.scroll
    expect(followedCenter).toBeCloseTo(410, 5)

    // Clamps cleanly at the top and bottom without clipping the pointed row under the header
    const first = alignOutlineList({
      index: 0,
      rowCount: 35,
      rowHeight: LIST_ROW,
      headerHeight,
      maxList,
      targetY: 200,
      boundTop,
      boundBottom,
      currentTop: followed.top,
    })
    expect(first.scroll).toBe(0)
    expect(first.top + headerHeight + LIST_PAD + 0.5 * LIST_ROW).toBeCloseTo(200, 5)

    const last = alignOutlineList({
      index: 34,
      rowCount: 35,
      rowHeight: LIST_ROW,
      headerHeight,
      maxList,
      targetY: 500,
      boundTop,
      boundBottom,
      currentTop: first.top,
    })
    const visibleList = maxList - headerHeight
    const maxScroll = 2 * LIST_PAD + 35 * LIST_ROW - visibleList
    expect(last.scroll).toBe(maxScroll)
    expect(last.top + headerHeight + LIST_PAD + 34.5 * LIST_ROW - last.scroll).toBeCloseTo(500, 5)
  })
})
