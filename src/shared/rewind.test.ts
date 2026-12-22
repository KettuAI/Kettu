import { describe, expect, it } from 'vitest'
import {
  canEditAt,
  hasAgentOutput,
  isEditablePrompt,
  isForkRewindBlockedAt,
  steeredTurnStart,
  userEditPlacement,
} from './rewind'
import type { AgentId, StopReason, ThreadEntry } from './thread'

const userEntry = (id = 'e:1', text = 'hello'): ThreadEntry => ({
  kind: 'user',
  id,
  content: [{ type: 'text', text }],
})

const noticeEntry = (id = 'e:2'): ThreadEntry => ({
  kind: 'notice',
  id,
  severity: 'warning',
  title: 'Stopped',
})

const turnEnd = (stopReason: StopReason, id = 'e:3'): ThreadEntry => ({
  kind: 'turn_end',
  id,
  stopReason,
  durationMs: 120,
})

describe('hasAgentOutput', () => {
  it('returns false for empty, user-only, notice-only, and zero-output cancelled turns', () => {
    expect(hasAgentOutput([])).toBe(false)
    expect(hasAgentOutput([userEntry()])).toBe(false)
    expect(hasAgentOutput([userEntry(), noticeEntry()])).toBe(false)
    expect(hasAgentOutput([userEntry(), turnEnd('cancelled')])).toBe(false)
    expect(
      hasAgentOutput([
        userEntry(),
        noticeEntry(),
        {
          kind: 'turn_end',
          id: 'e:4',
          stopReason: 'cancelled',
          durationMs: 250,
          used: 4096,
        },
      ]),
    ).toBe(false)
  })

  it.each<StopReason>(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal'])(
    'returns true for a completed turn_end with stopReason %s',
    (stopReason) => {
      expect(hasAgentOutput([userEntry(), turnEnd(stopReason)])).toBe(true)
    },
  )

  it('returns true when a cancelled turn contains any recorded agent output entry', () => {
    const outputs: ThreadEntry[] = [
      { kind: 'agent', id: 'a:1', markdown: 'partial', attachments: [], streaming: false },
      { kind: 'thought', id: 'th:1', markdown: 'thinking', streaming: false },
      {
        kind: 'tool',
        id: 't:1',
        title: 'Read',
        toolKind: 'read',
        status: 'cancelled',
        content: [],
        locations: [],
        permission: null,
        permissionResult: null,
      },
      {
        kind: 'plan',
        id: 'p:1',
        items: [{ content: 'step', status: 'pending', priority: 'medium' }],
      },
      { kind: 'subagent', id: 's:1', sessionId: 'child-1' },
      { kind: 'compaction', id: 'c:1', status: 'completed', summary: 'compacted' },
    ]
    for (const output of outputs) {
      expect(hasAgentOutput([userEntry(), output, turnEnd('cancelled')])).toBe(true)
    }
  })
})

describe('Antigravity subagent edit guard (#6243)', () => {
  const makeThread = (agentId: AgentId, entries: ThreadEntry[], noForkRewind?: boolean) => ({
    session: { agentId, ...(noForkRewind ? { noForkRewind } : {}) },
    order: entries.map((entry) => entry.id),
    byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
  })

  const agentReply = (id: string, text = 'done'): ThreadEntry => ({
    kind: 'agent',
    id,
    markdown: text,
    attachments: [],
    streaming: false,
  })

  const subagentEntry = (id = 's:child-1'): ThreadEntry => ({
    kind: 'subagent',
    id,
    sessionId: 'child-1',
  })

  const takeoverEntry = (id: string, agentId: AgentId): ThreadEntry => ({
    kind: 'takeover',
    id,
    agentId,
    turns: 1,
    omitted: 0,
    carried: '',
    after: null,
  })

  it('keeps turn 1 editable and blocks turn 2+ once an Antigravity session invokes a subagent', () => {
    const thread = makeThread('antigravity', [
      userEntry('u:1', 'first'),
      agentReply('a:1'),
      userEntry('u:2', 'second'),
      subagentEntry(),
      agentReply('a:2'),
      userEntry('u:3', 'third'),
      agentReply('a:3'),
    ])

    expect(isEditablePrompt(thread, 0)).toBe(true)
    expect(isEditablePrompt(thread, 2)).toBe(true)
    expect(isEditablePrompt(thread, 5)).toBe(true)

    expect(isForkRewindBlockedAt(thread, 0)).toBe(false)
    expect(isForkRewindBlockedAt(thread, 2)).toBe(true)
    expect(isForkRewindBlockedAt(thread, 5)).toBe(true)

    expect(canEditAt(thread, 0)).toBe(true)
    expect(canEditAt(thread, 2)).toBe(false)
    expect(canEditAt(thread, 5)).toBe(false)
  })

  it('allows all turns for Antigravity without subagents and for non-Antigravity agents with subagents', () => {
    const agyClean = makeThread('antigravity~agy1', [
      userEntry('u:1', 'first'),
      agentReply('a:1'),
      userEntry('u:2', 'second'),
      agentReply('a:2'),
    ])
    expect(canEditAt(agyClean, 0)).toBe(true)
    expect(canEditAt(agyClean, 2)).toBe(true)

    const claudeWithSub = makeThread('claude-code', [
      userEntry('u:1', 'first'),
      subagentEntry(),
      agentReply('a:1'),
      userEntry('u:2', 'second'),
      agentReply('a:2'),
    ])
    expect(canEditAt(claudeWithSub, 0)).toBe(true)
    expect(canEditAt(claudeWithSub, 3)).toBe(true)
  })

  it('honors persisted noForkRewind including paginated threads with unloaded older pages', () => {
    const thread = makeThread(
      'antigravity',
      [userEntry('u:10', 'loaded first'), agentReply('a:10'), userEntry('u:11', 'loaded second')],
      true,
    )
    // When full history is loaded, the first turn can still reset without calling session/fork.
    expect(canEditAt(thread, 0, -1, false)).toBe(true)
    expect(canEditAt(thread, 2, -1, false)).toBe(false)
    // When older pages remain unloaded and no takeover is in view, even the first loaded turn is not turn 1.
    expect(canEditAt(thread, 0, -1, true)).toBe(false)
    expect(canEditAt(thread, 2, -1, true)).toBe(false)
  })

  it('scopes subagent blocking to the current native session after a takeover', () => {
    const beforeOnly = makeThread('antigravity', [
      userEntry('u:1', 'claude turn'),
      subagentEntry('s:old'),
      agentReply('a:1'),
      takeoverEntry('tk:1', 'antigravity'),
      userEntry('u:2', 'agy first'),
      agentReply('a:2'),
      userEntry('u:3', 'agy second'),
      agentReply('a:3'),
    ])
    expect(canEditAt(beforeOnly, 0)).toBe(false)
    expect(canEditAt(beforeOnly, 4)).toBe(true)
    expect(canEditAt(beforeOnly, 6)).toBe(true)

    const afterTakeover = makeThread('antigravity', [
      userEntry('u:1', 'claude turn'),
      agentReply('a:1'),
      takeoverEntry('tk:1', 'antigravity'),
      userEntry('u:2', 'agy first'),
      subagentEntry('s:new'),
      agentReply('a:2'),
      userEntry('u:3', 'agy second'),
      agentReply('a:3'),
    ])
    expect(canEditAt(afterTakeover, 3, 2, true)).toBe(true)
    expect(canEditAt(afterTakeover, 6, 2, true)).toBe(false)
  })
})

describe('steeredTurnStart (#9400)', () => {
  it("finds the turn's first message for the user's own steered messages only", () => {
    const steered = (id: string, extra: object = {}): ThreadEntry => ({
      ...(userEntry(id) as Extract<ThreadEntry, { kind: 'user' }>),
      steered: true,
      ...extra,
    })
    const entries = [
      steered('u:0'),
      userEntry('u:1'),
      steered('u:2'),
      steered('u:3'),
      steered('u:4', { kettu: true }),
      steered('u:5', { approval: true }),
      steered('u:6', { from: { sessionId: 's', title: 'Other' } }),
      turnEnd('end_turn', 'e:7'),
      steered('u:8'),
    ]
    const thread = {
      order: entries.map((entry) => entry.id),
      byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
    }
    expect(entries.map((_, at) => steeredTurnStart(thread, at))).toEqual([
      -1, -1, 1, 1, -1, -1, -1, -1, -1,
    ])
    // The first message before a gap in the history may be another turn's.
    expect(steeredTurnStart(thread, 3, 3)).toBe(-1)
    expect(steeredTurnStart(thread, 2, 3)).toBe(1)
  })
})

describe('userEditPlacement (#8400)', () => {
  it('hides the hover edit icon when the cancelled last-turn inline Edit button is shown', () => {
    expect(
      userEditPlacement({
        editable: true,
        lastTurn: true,
        stopReason: 'cancelled',
        popoverOpen: false,
      }),
    ).toEqual({
      showCancelledEdit: true,
      showHoverEdit: false,
      keepHoverRowOpen: false,
    })

    // Opening confirmation from the inline Edit button does not pin the hover meta row open.
    expect(
      userEditPlacement({
        editable: true,
        lastTurn: true,
        stopReason: 'cancelled',
        popoverOpen: true,
      }),
    ).toEqual({
      showCancelledEdit: true,
      showHoverEdit: false,
      keepHoverRowOpen: false,
    })
  })

  it('keeps the hover edit icon on normal editable messages without an inline Edit button', () => {
    for (const lastTurn of [true, false]) {
      expect(
        userEditPlacement({
          editable: true,
          lastTurn,
          stopReason: undefined,
          popoverOpen: false,
        }),
      ).toEqual({
        showCancelledEdit: false,
        showHoverEdit: true,
        keepHoverRowOpen: false,
      })

      expect(
        userEditPlacement({
          editable: true,
          lastTurn,
          stopReason: undefined,
          popoverOpen: true,
        }),
      ).toEqual({
        showCancelledEdit: false,
        showHoverEdit: true,
        keepHoverRowOpen: true,
      })
    }
  })

  it('keeps the hover edit icon on earlier cancelled turns and non-cancelled no-reply endings', () => {
    expect(
      userEditPlacement({
        editable: true,
        lastTurn: false,
        stopReason: 'cancelled',
        popoverOpen: true,
      }),
    ).toEqual({
      showCancelledEdit: false,
      showHoverEdit: true,
      keepHoverRowOpen: true,
    })

    const otherReasons: StopReason[] = ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal']
    for (const stopReason of otherReasons) {
      expect(
        userEditPlacement({
          editable: true,
          lastTurn: true,
          stopReason,
          popoverOpen: false,
        }),
      ).toEqual({
        showCancelledEdit: false,
        showHoverEdit: true,
        keepHoverRowOpen: false,
      })
    }
  })

  it('hides both edit entries when the message is not editable and never shows both at once', () => {
    const reasons: (StopReason | undefined)[] = [
      undefined,
      'cancelled',
      'end_turn',
      'max_tokens',
      'max_turn_requests',
      'refusal',
    ]
    for (const editable of [false, true]) {
      for (const lastTurn of [false, true]) {
        for (const stopReason of reasons) {
          for (const popoverOpen of [false, true]) {
            const placement = userEditPlacement({ editable, lastTurn, stopReason, popoverOpen })
            expect(placement.showCancelledEdit && placement.showHoverEdit).toBe(false)
            expect(placement.showCancelledEdit || placement.showHoverEdit).toBe(editable)
            expect(placement.keepHoverRowOpen).toBe(placement.showHoverEdit && popoverOpen)
          }
        }
      }
    }
  })
})
