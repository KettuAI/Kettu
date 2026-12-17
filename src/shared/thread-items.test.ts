import { describe, expect, it } from 'vitest'
import { isStepInfoNotice, type ThreadEntry } from './thread'
import {
  buildItems,
  findItemForEntry,
  gapSplitIndex,
  replyKeys,
  withoutHidden,
} from './thread-items'

describe('isStepInfoNotice', () => {
  it('matches plain agent/extension info notices and excludes warnings, errors, and Kettu notices', () => {
    const extInfo: ThreadEntry = {
      kind: 'notice',
      id: 'n-info',
      severity: 'info',
      title: 'RTK: git status -> rtk git status',
    }
    const extWarning: ThreadEntry = {
      kind: 'notice',
      id: 'n-warn',
      severity: 'warning',
      title: 'Extension warning',
    }
    const extError: ThreadEntry = {
      kind: 'notice',
      id: 'n-err',
      severity: 'error',
      title: 'Extension error',
    }
    const kettuAnchored: ThreadEntry = {
      kind: 'notice',
      id: 'n-kettu',
      severity: 'info',
      title: 'Handoff brief',
      after: null,
    }
    const kettuCausal: ThreadEntry = {
      kind: 'notice',
      id: 'n-cause',
      severity: 'info',
      title: 'Reports paused',
      cause: 'reports_paused',
    }

    expect(isStepInfoNotice(extInfo)).toBe(true)
    expect(isStepInfoNotice(extWarning)).toBe(false)
    expect(isStepInfoNotice(extError)).toBe(false)
    expect(isStepInfoNotice(kettuAnchored)).toBe(false)
    expect(isStepInfoNotice(kettuCausal)).toBe(false)
  })
})

describe('buildItems info notice grouping (#4559)', () => {
  it('folds turn-execution info notices into the adjacent tool run in default mode and into turn_steps when autoCollapseAfterTurn is enabled', () => {
    // user -> thought -> rtk info -> bash -> rtk info -> bash -> final reply -> turn_end
    const order = ['u1', 'h1', 'i1', 't1', 'i2', 't2', 'a1', 'e1']
    const sig = 'uhititae'

    const defaultItems = buildItems(order, sig, false, false)
    expect(defaultItems).toMatchObject([
      { type: 'entry', id: 'u1', char: 'u' },
      { type: 'run', ids: ['h1', 'i1', 't1', 'i2', 't2'], signature: 'hitit' },
      { type: 'entry', id: 'a1', char: 'a' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1', 't2'] },
    ])
    expect(findItemForEntry(defaultItems, 'i1')).toBe(1)

    const collapsedItems = buildItems(order, sig, false, true)
    expect(collapsedItems).toMatchObject([
      { type: 'entry', id: 'u1', char: 'u' },
      {
        type: 'turn_steps',
        ids: ['h1', 'i1', 't1', 'i2', 't2'],
        items: [{ type: 'run', ids: ['h1', 'i1', 't1', 'i2', 't2'], signature: 'hitit' }],
      },
      { type: 'entry', id: 'a1', char: 'a' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1', 't2'] },
    ])
    expect(findItemForEntry(collapsedItems, 'i2')).toBe(1)
  })

  it('folds leading or trailing info notices adjacent to a tool call, including before the first bash call', () => {
    const leading = buildItems(['u1', 'i1', 't1', 'a1', 'e1'], 'uitae', false, false)
    expect(leading).toMatchObject([
      { type: 'entry', id: 'u1' },
      { type: 'run', ids: ['i1', 't1'], signature: 'it' },
      { type: 'entry', id: 'a1' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1'] },
    ])

    const trailing = buildItems(['u1', 't1', 'i1', 'a1', 'e1'], 'utiae', false, true)
    expect(trailing).toMatchObject([
      { type: 'entry', id: 'u1' },
      { type: 'turn_steps', ids: ['t1', 'i1'] },
      { type: 'entry', id: 'a1' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1'] },
    ])

    // Info notice between an answered permission card and final answer collapses with turn steps.
    const afterPerm = buildItems(['u1', 'r1', 'i1', 'a1', 'e1'], 'uriae', false, true)
    expect(afterPerm).toMatchObject([
      { type: 'entry', id: 'u1' },
      {
        type: 'turn_steps',
        ids: ['r1', 'i1'],
        items: [
          { type: 'entry', id: 'r1', char: 'r' },
          { type: 'entry', id: 'i1', char: 'i' },
        ],
      },
      { type: 'entry', id: 'a1' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['r1'] },
    ])
  })

  it('keeps warning/error notices, standalone info notices, and post-reply info notices at top level', () => {
    // Warning/error notices use char 'o' and stay top-level in both modes.
    const withWarn = buildItems(['u1', 't1', 'w1', 't2', 'a1', 'e1'], 'utotae', false, true)
    expect(withWarn).toMatchObject([
      { type: 'entry', id: 'u1' },
      { type: 'turn_steps', ids: ['t1'] },
      { type: 'entry', id: 'w1', char: 'o' },
      { type: 'turn_steps', ids: ['t2'] },
      { type: 'entry', id: 'a1' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1', 't2'] },
    ])

    // Standalone info notice with no turn work stays top-level.
    const standalone = buildItems(['u1', 'i1', 'a1', 'e1'], 'uiae', false, true)
    expect(standalone).toMatchObject([
      { type: 'entry', id: 'u1' },
      { type: 'entry', id: 'i1', char: 'i' },
      { type: 'entry', id: 'a1' },
      { type: 'reply', agentIds: ['a1'] },
    ])

    // Info notice emitted after the final reply stays top-level.
    const afterAnswer = buildItems(['u1', 't1', 'a1', 'i1', 'e1'], 'utaie', false, true)
    expect(afterAnswer).toMatchObject([
      { type: 'entry', id: 'u1' },
      { type: 'turn_steps', ids: ['t1'] },
      { type: 'entry', id: 'a1' },
      { type: 'entry', id: 'i1', char: 'i' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1'] },
    ])
  })

  it('strips dismissed notices (char d) in withoutHidden so no blank thread item remains', () => {
    const filtered = withoutHidden(['u1', 'f1', 't1', 'a1', 'e1'], 'udtae')
    expect(filtered).toEqual({
      order: ['u1', 't1', 'a1', 'e1'],
      signature: 'utae',
    })
    const items = buildItems(filtered.order, filtered.signature, false, false)
    expect(items).toMatchObject([
      { type: 'entry', id: 'u1', char: 'u' },
      { type: 'run', ids: ['t1'], signature: 't' },
      { type: 'entry', id: 'a1', char: 'a' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1'] },
    ])
  })

  it('splits items at a history gap without merging runs, replies, or hidden anchor entries across it', () => {
    // Prefix ends with a tool call (t1), followed by a hidden plan (p0) at the tail boundary and another tool (t2).
    const rawOrder = ['u1', 'a1', 't1', 'p0', 't2', 'a2', 'e2']
    const rawSig = 'uatntae'
    const filtered = withoutHidden(rawOrder, rawSig)
    const gapIndex = gapSplitIndex(rawOrder, rawSig, 'p0')
    expect(gapIndex).toBe(3)

    const items = buildItems(filtered.order, filtered.signature, false, false, gapIndex)
    expect(items).toMatchObject([
      { type: 'entry', id: 'u1', char: 'u' },
      { type: 'entry', id: 'a1', char: 'a' },
      { type: 'run', ids: ['t1'], signature: 't' },
      { type: 'reply', agentIds: ['a1'], toolIds: ['t1'], latest: false },
      { type: 'history_gap', key: 'history-gap' },
      { type: 'run', ids: ['t2'], signature: 't' },
      { type: 'entry', id: 'a2', char: 'a' },
      { type: 'reply', agentIds: ['a2'], toolIds: ['t2'], latest: true },
    ])

    const keys = replyKeys(items)
    const gapPos = items.findIndex((item) => item.type === 'history_gap')
    expect(keys[gapPos]).toBeNull()
    expect(keys[gapPos - 1]).toBe('reply:u1')
    expect(keys[gapPos + 1]).toBe('reply:t2')
    expect(gapSplitIndex(rawOrder, rawSig, 'u1')).toBeNull()
    expect(gapSplitIndex(rawOrder, rawSig, 'missing')).toBeNull()
  })
})
