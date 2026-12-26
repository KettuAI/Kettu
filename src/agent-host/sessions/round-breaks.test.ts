import { describe, expect, it } from 'vitest'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type AgentId,
  type Patch,
  type ThreadEntry,
} from '@shared/thread'
import { ReplayKeeper } from '../artifacts/entries'
import { taskNotification, type MapperEffect } from '../session-updates'
import type { Live, Turn } from './live'
import { RoundBreaks } from './round-breaks'

/** A session whose thread takes what the divider makes of each output. */
function session(options: { agentId?: AgentId; replaying?: boolean; turn?: boolean } = {}) {
  let now = 1_000
  let ids = 0
  const live = {
    record: { agentId: options.agentId ?? 'pi' },
    background: false,
    replaying: options.replaying === true,
    turn: null as Turn | null,
    thread: threadFromSnapshot({
      session: { usage: null } as Live['thread']['session'],
      entries: [],
      seq: 0,
    }),
  } as unknown as Live
  const breaks = new RoundBreaks({ now: () => now, nextId: () => `e:${++ids}` })
  const turn = (byAgent: boolean) => {
    live.turn = { byAgent, ended: false, hadOutput: false, segmentStartedAt: now } as Turn
  }
  const add = (entry: ThreadEntry): Patch => ({ op: 'entry.add', entry })
  const send = (patches: Patch[], effects: MapperEffect[] = []) => {
    now += 100
    const out = breaks.divide(live, { patches, effects })
    live.thread = applyPatches(live.thread, out.patches)
    if (live.turn && patches.length > 0) live.turn.hadOutput = true
    return out
  }
  return {
    live,
    turn,
    send,
    wait: (ms: number) => (now += ms),
    user: (id: string) => {
      live.thread = applyPatches(live.thread, [add({ kind: 'user', id, content: [] })])
    },
    end: (id: string) => {
      live.thread = applyPatches(live.thread, [
        add({ kind: 'turn_end', id, stopReason: 'end_turn', durationMs: 1, after: null }),
      ])
      live.turn = null
      live.record.lastTurn = { reason: 'end_turn', endedAt: now, workedMs: 1 }
    },
    say: (id: string, effects?: MapperEffect[]) =>
      send([add({ kind: 'agent', id, markdown: id, attachments: [], streaming: false })], effects),
    work: (id: string) => send([add({ kind: 'thought', id, markdown: id, streaming: false })]),
    rows: () =>
      threadEntries(live.thread).map((entry) =>
        entry.kind === 'turn_end'
          ? 'end'
          : entry.kind === 'notice' && entry.backgroundEnded
            ? 'background'
            : entry.id,
      ),
  }
}

const REPORT: MapperEffect = { kind: 'roundResumed', background: true }
const OTHER: MapperEffect = { kind: 'roundResumed', background: false }
const STARTED: MapperEffect = { kind: 'agentTurn', phase: 'started' }

describe('rounds the agent starts by itself (#10219)', () => {
  it('ends the reply and names the background work when a run goes on after it', () => {
    const s = session()
    s.user('u1')
    s.turn(false)
    s.work('t1')
    s.say('report')
    expect(s.send([], [REPORT]).effects).toEqual([])
    expect(s.rows()).toEqual(['u1', 't1', 'report'])
    s.work('t2')
    s.say('ack')
    expect(s.rows()).toEqual(['u1', 't1', 'report', 'end', 'background', 't2', 'ack'])
    expect(threadEntries(s.live.thread)[4]).toMatchObject({ after: 'report', severity: 'info' })
  })

  it('ends the reply without the line when something else set the round off', () => {
    const s = session()
    s.user('u1')
    s.turn(false)
    s.say('report')
    s.say('extension', [OTHER])
    s.say('ack')
    expect(s.rows()).toEqual(['u1', 'report', 'extension', 'end', 'ack'])
  })

  it('leaves a turn whole while the agent is at work, and one the user goes on with', () => {
    const s = session()
    s.user('u1')
    s.turn(false)
    s.work('t1')
    s.send([], [REPORT])
    s.say('report')
    s.send([], [REPORT])
    s.user('u2')
    s.say('ack')
    expect(s.rows()).toEqual(['u1', 't1', 'report', 'u2', 'ack'])
  })

  it('names the work before a turn of any agent that starts when it ends, but not a goal of Codex', () => {
    for (const agentId of ['claude-code', 'deepseek-harness', 'codex'] as AgentId[]) {
      const s = session({ agentId })
      s.user('u1')
      s.turn(false)
      s.say('report')
      s.end('e1')
      s.live.background = true
      s.send([], [{ kind: 'backgroundRunning', running: false, listed: false }])
      s.live.background = false
      s.send([], [STARTED])
      s.turn(true)
      s.say('ack')
      expect(s.rows()).toEqual([
        'u1',
        'report',
        'end',
        ...(agentId === 'codex' ? [] : ['background']),
        'ack',
      ])
    }
  })

  it('does not name work that ended within an earlier turn', () => {
    const s = session()
    s.user('u1')
    s.turn(false)
    s.live.background = true
    s.send([], [{ kind: 'backgroundRunning', running: false, listed: false }])
    s.say('report')
    s.end('e1')
    s.wait(60_000)
    s.send([], [STARTED])
    s.turn(true)
    s.say('scheduled')
    expect(s.rows()).toEqual(['u1', 'report', 'end', 'scheduled'])
  })

  it('divides history the same way, once, with the marks a replay puts back', () => {
    const first = session({ replaying: true })
    first.user('u1')
    first.say('report')
    first.send([], [REPORT])
    first.say('ack')
    const rows = ['u1', 'report', 'background', 'ack']
    expect(first.rows()).toEqual(rows)

    const again = session({ replaying: true })
    const keeper = new ReplayKeeper(first.live.thread)
    again.user('u1')
    again.say('report')
    const kept = keeper.after(first.live.thread.byId.report!)
    again.live.thread = applyPatches(
      again.live.thread,
      kept.map((entry) => ({ op: 'entry.add', entry })),
    )
    again.send([], [REPORT])
    again.say('ack')
    expect(again.rows()).toEqual(rows)
    expect(keeper.rest()).toEqual([])
  })

  it('infers the background line for an unspecified roundResumed only when background work ended in this turn', () => {
    const auto: MapperEffect = { kind: 'roundResumed' }

    // Background task finishes while the agent is writing its reply, then the agent continues.
    const withBg = session({ agentId: 'claude-code' })
    withBg.user('u1')
    withBg.turn(false)
    withBg.work('t1')
    withBg.live.background = true
    withBg.send([], [{ kind: 'backgroundRunning', running: false, listed: false }])
    withBg.live.background = false
    withBg.say('report')
    withBg.send([], [auto])
    withBg.work('t2')
    withBg.say('ack')
    expect(withBg.rows()).toEqual(['u1', 't1', 'report', 'end', 'background', 't2', 'ack'])

    // No background work ended (e.g. a scheduled task woke the turn): still close the reply, no line.
    const withoutBg = session({ agentId: 'claude-code' })
    withoutBg.user('u1')
    withoutBg.turn(false)
    withoutBg.work('t1')
    withoutBg.say('report')
    withoutBg.send([], [auto])
    withoutBg.work('t2')
    withoutBg.say('scheduled')
    expect(withoutBg.rows()).toEqual(['u1', 't1', 'report', 'end', 't2', 'scheduled'])

    // Background work that ended in turn 1 must not mislabel an unspecified resume in turn 2.
    const nextTurn = session({ agentId: 'claude-code' })
    nextTurn.user('u1')
    nextTurn.turn(false)
    nextTurn.live.background = true
    nextTurn.send([], [{ kind: 'backgroundRunning', running: false, listed: false }])
    nextTurn.live.background = false
    nextTurn.say('first')
    nextTurn.end('e1')
    nextTurn.user('u2')
    nextTurn.turn(false)
    nextTurn.say('second')
    nextTurn.send([], [auto])
    nextTurn.work('t2')
    nextTurn.say('followup')
    expect(nextTurn.rows()).toEqual(['u1', 'first', 'end', 'u2', 'second', 'end', 't2', 'followup'])
  })

  it('closes a reply that finished after a steered message was already added to the thread', () => {
    const s = session({ agentId: 'claude-code' })
    s.user('u1')
    s.turn(false)
    s.work('t1')
    s.live.thread = applyPatches(s.live.thread, [
      { op: 'entry.add', entry: { kind: 'user', id: 's1', content: [], steered: true } },
    ])
    s.say('report')
    s.send([], [OTHER])
    s.work('t2')
    s.say('ack')
    expect(s.rows()).toEqual(['u1', 't1', 's1', 'report', 'end', 't2', 'ack'])
  })
})

describe('task notifications', () => {
  it('tells the end of background work from an event of a monitor that goes on', () => {
    const of = (body: string) => taskNotification(`<background-task-notification>${body}`)
    expect(of('<status>killed</status>')).toEqual(REPORT)
    expect(taskNotification('<task-notification>done</task-notification>')).toEqual(REPORT)
    expect(of('<event>line</event>')).toEqual(OTHER)
    expect(taskNotification('About <task-notification>')).toBeNull()
  })
})
