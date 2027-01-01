import { describe, expect, it } from 'vitest'
import type { FromSession, QueuedPrompt } from '@shared/thread'
import type { RoutineSessionHooks, RunTurnResult } from '../routines/hooks'
import type { Turn } from './live'
import {
  assertRoutineTarget,
  endRoutineTurn,
  noteRoutineTurn,
  routineItem,
  routineTargetRefusal,
  settleRoutineRead,
} from './routine-target'

const FROM: FromSession = {
  sessionId: 'routine:r-0123456789ab',
  title: 'Daily',
  report: false,
  routine: { id: 'r-0123456789ab', name: 'Daily', runId: 'run-1', level: 'read', web: false },
}

function hooks() {
  const started: [string, boolean][] = []
  const ended: [string, RunTurnResult][] = []
  const idle: string[] = []
  const value = {
    boundTurnStarted: (runId: string, joined: boolean) => started.push([runId, joined]),
    boundTurnEnded: (runId: string, result: RunTurnResult) => ended.push([runId, result]),
    targetIdle: (sessionId: string) => idle.push(sessionId),
  } as unknown as RoutineSessionHooks
  return { value, started, ended, idle }
}

const turn = (): Turn => ({}) as Turn
const item = (from: FromSession = FROM): QueuedPrompt => routineItem('i-1', 'Check', from, 1)

describe('the sessions a Routine binds to (#11742)', () => {
  it("takes the user's own sessions and a Bot's private chat with its owner only", () => {
    expect(routineTargetRefusal({ origin: 'user' }, false)).toBeNull()
    expect(routineTargetRefusal({ origin: 'user' }, true)).toBe('archived')
    const main = { botId: 'b-1', role: 'main' as const }
    expect(routineTargetRefusal({ origin: 'bot_main', bot: main }, false)).toBeNull()
    expect(
      routineTargetRefusal({ origin: 'bot_main', bot: { ...main, sourceKind: 'main' } }, false),
    ).toBeNull()
    const refused: Parameters<typeof routineTargetRefusal>[0][] = [
      { origin: 'routine' as const },
      { origin: 'subagent' as const },
      { origin: 'task' as const },
      { origin: 'bot_work' as const, bot: { botId: 'b-1', role: 'work' as const } },
      { origin: 'bot_main' as const, bot: { ...main, sourceKind: 'channel' as const } },
      { origin: 'user' as const, bot: main },
      { origin: 'user' as const, worktree: { removed: 'branch' } },
    ]
    for (const record of refused) expect(routineTargetRefusal(record, false)).toBe('refused')
  })

  it('throws for a session that is gone or a message that names no Routine', () => {
    expect(() => assertRoutineTarget(undefined, false, FROM)).toThrow()
    expect(() =>
      assertRoutineTarget({ origin: 'user' }, false, { ...FROM, routine: undefined }),
    ).toThrow()
    expect(() => assertRoutineTarget({ origin: 'user' }, false, FROM)).not.toThrow()
  })
})

describe("a Routine run's turn (#11742)", () => {
  it("ends with its own turn's answer and files, and frees the session", () => {
    const h = hooks()
    const own = turn()
    noteRoutineTurn(h.value, own, [item()], false)
    noteRoutineTurn(h.value, own, [item()], false)
    expect(h.started).toEqual([['run-1', false]])
    endRoutineTurn(
      h.value,
      's-1',
      own,
      'end_turn',
      () => 'Done',
      () => ['a.ts'],
    )
    expect(h.ended).toEqual([
      [
        'run-1',
        {
          stopReason: 'end_turn',
          error: null,
          output: 'Done',
          usage: null,
          changedFiles: ['a.ts'],
        },
      ],
    ])
    expect(h.idle).toEqual(['s-1'])
  })

  it("keeps none of a joined turn's answer, and reports a failed turn", () => {
    const h = hooks()
    const joined = turn()
    noteRoutineTurn(h.value, joined, [{ item: item(), entryId: 'e-1' }], true)
    endRoutineTurn(
      h.value,
      's-1',
      joined,
      null,
      () => 'Not mine',
      () => ['b.ts'],
    )
    expect(h.ended[0]![1]).toMatchObject({ stopReason: null, output: null, changedFiles: [] })
    expect(h.ended[0]![1].error).not.toBeNull()
  })

  it('waits for a message read between steps, and lets one put back wait for its own turn', () => {
    const h = hooks()
    const joined = turn()
    const held = { item: item(), entryId: 'e-1' }
    noteRoutineTurn(h.value, joined, [held], true)
    joined.unread = [held]
    endRoutineTurn(
      h.value,
      's-1',
      joined,
      'end_turn',
      () => null,
      () => [],
    )
    expect(h.ended).toEqual([])
    settleRoutineRead(h.value, joined, [held], true)
    expect(h.ended.map(([runId]) => runId)).toEqual(['run-1'])

    const back = hooks()
    const other = turn()
    noteRoutineTurn(back.value, other, [held], true)
    settleRoutineRead(back.value, other, [held], false)
    endRoutineTurn(
      back.value,
      's-1',
      other,
      'end_turn',
      () => null,
      () => [],
    )
    expect(back.ended).toEqual([])
    expect(other.routineRuns).toEqual([])
  })

  it('tells nothing of a message that names no Routine', () => {
    const h = hooks()
    const plain = turn()
    noteRoutineTurn(h.value, plain, [item({ sessionId: 's-2', title: 'Other' })], false)
    endRoutineTurn(
      h.value,
      's-1',
      plain,
      'end_turn',
      () => 'x',
      () => [],
    )
    expect(h.started).toEqual([])
    expect(h.ended).toEqual([])
  })
})
