// Where a round of an agent's own begins: background work ended, or an extension spoke, after the
// agent had given its reply. Such a round can come inside the run that gave the reply, so the
// protocol ends no turn between the two. The thread then gets the end the reply lacks, and a line
// that says background work ended.

import { harnessOf } from '@shared/agents'
import type { Patch, ThreadEntry, ThreadState } from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import { t } from '../i18n'
import type { MapperEffect, MapperOutput } from '../session-updates'
import type { Live, Turn } from './live'

/** How soon after a turn the agent goes on for work that ended while the turn still ran. */
const GOES_ON_MS = 5_000

const OUTPUT: ReadonlySet<ThreadEntry['kind']> = new Set(['agent', 'thought', 'tool'])

interface Tail {
  ended: boolean
  marked: boolean
}

/** What follows the agent's last reply; null when a message does, or the agent is still at work. */
function tailOf({ order, byId }: ThreadState): Tail | null {
  const tail: Tail = { ended: false, marked: false }
  for (let i = order.length - 1; i >= 0; i--) {
    const entry = byId[order[i]!]
    if (!entry) continue
    if (entry.kind === 'user') return null
    if (entry.kind === 'turn_end') tail.ended = true
    else if (entry.kind === 'notice' && entry.backgroundEnded) tail.marked = true
    else if (OUTPUT.has(entry.kind)) return tail.ended || entry.kind === 'agent' ? tail : null
  }
  return null
}

/** The marker that ends the turn's reply before the turn itself does. */
export function segmentEnd(live: Live, turn: Turn, id: string, now: number): Patch {
  const { usage } = live.thread.session
  return {
    op: 'entry.add',
    entry: {
      kind: 'turn_end',
      id,
      stopReason: 'end_turn',
      durationMs: Math.max(0, now - turn.segmentStartedAt),
      after: agentEntryBefore(live.thread),
      ...(usage && !usage.pending && usage.used ? { used: usage.used } : {}),
    },
  }
}

interface State {
  /** Background work ended, and no round has taken it up yet. */
  ended: 'idle' | 'inTurn' | null
  /** The turn that owned an `inTurn` end or pending break, so a new user turn clears it. */
  turn: Turn | null
  /** The agent went on by itself; the round begins with what it sends next. */
  next: { background: boolean; auto?: boolean } | null
}

interface RoundBreaksDeps {
  now(): number
  nextId(live: Live): string
}

export class RoundBreaks {
  private readonly states = new WeakMap<Live, State>()

  constructor(private readonly deps: RoundBreaksDeps) {}

  /** The output with what divides the thread before the first entry of the agent's own round. */
  divide(live: Live, output: MapperOutput): MapperOutput {
    const state = this.states.get(live) ?? { ended: null, turn: null, next: null }
    this.states.set(live, state)
    // A new message of the user's takes up what ended before it and starts clean from earlier turns.
    if (live.turn && !live.turn.byAgent && (state.ended === 'idle' || live.turn !== state.turn)) {
      state.ended = null
      state.next = null
      state.turn = live.turn
    }
    let named = false
    for (const effect of output.effects) named = this.follow(live, state, effect) || named
    const effects = output.effects.filter((effect) => effect.kind !== 'roundResumed')
    const at = output.patches.findIndex(
      (patch) =>
        patch.op === 'entry.add' &&
        (OUTPUT.has(patch.entry.kind) || (named && patch.entry.kind === 'notice')),
    )
    // What an extension says for itself still belongs below the reply before it.
    const own = named && !state.next?.background
    const patches =
      at !== -1 && state.next && !own
        ? output.patches.toSpliced(at, 0, ...this.take(live, state, state.next.background))
        : output.patches
    return patches === output.patches && effects.length === output.effects.length
      ? output
      : { ...output, patches, effects }
  }

  private take(live: Live, state: State, background: boolean): Patch[] {
    state.next = null
    state.ended = null
    const tail = tailOf(live.thread)
    if (!tail) return []
    const patches: Patch[] = []
    const now = this.deps.now()
    const turn = live.turn && !live.turn.ended ? live.turn : null
    const open = !tail.ended && !tail.marked
    if (open && turn?.hadOutput && !live.replaying) {
      patches.push(segmentEnd(live, turn, this.deps.nextId(live), now))
      turn.segmentStartedAt = now
      turn.settledByWait = false
      turn.waitingTurnEndId = null
      turn.hadOutput = false
    } else if (open && live.replaying && !background) {
      // History does not say how long the reply took.
      patches.push({
        op: 'entry.add',
        entry: {
          kind: 'turn_end',
          id: this.deps.nextId(live),
          stopReason: 'end_turn',
          durationMs: 0,
          after: agentEntryBefore(live.thread),
        },
      })
    }
    if (background && !tail.marked) {
      patches.push({
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.deps.nextId(live),
          severity: 'info',
          title: t('notice.backgroundEnded'),
          backgroundEnded: true,
          after: agentEntryBefore(live.thread),
        },
      })
    }
    return patches
  }

  /** Takes in what an effect says of rounds; true when it says itself why the agent goes on. */
  private follow(live: Live, state: State, effect: MapperEffect): boolean {
    const { session } = live.thread
    switch (effect.kind) {
      case 'roundResumed': {
        const auto = effect.background === undefined
        const background =
          effect.background ?? (harnessOf(live.record.agentId) !== 'codex' && state.ended !== null)
        if (auto) state.ended = null
        state.next = {
          background: background || state.next?.background === true,
          auto: auto && !background && state.next?.background !== true,
        }
        state.turn = live.turn
        return true
      }
      case 'agentTurn': {
        if (effect.phase !== 'started') return false
        // Codex starts turns of its own for a goal, never for work that ended.
        const soon = this.deps.now() - (live.record.lastTurn?.endedAt ?? 0) < GOES_ON_MS
        const background =
          harnessOf(live.record.agentId) !== 'codex' &&
          (state.ended === 'idle' || (state.ended === 'inTurn' && soon))
        state.ended = null
        state.next = {
          background: background || (state.turn === live.turn && state.next?.background === true),
        }
        state.turn = live.turn
        return false
      }
      case 'waitingBackground':
        if (!effect.waiting && session.waitingBackground) {
          state.next = { background: true }
          state.turn = live.turn
        }
        return false
      case 'backgroundRunning':
        if (!effect.running && live.background) this.ended(live, state)
        return false
      case 'tasks': {
        const running = new Set(
          effect.tasks.flatMap((task) => (task.status === 'running' ? [task.id] : [])),
        )
        const over = session.background?.some(
          (task) => task.status === 'running' && !task.daemon && !running.has(task.id),
        )
        if (over) this.ended(live, state)
        return false
      }
      default:
        return false
    }
  }

  private ended(live: Live, state: State): void {
    if (live.replaying) return
    // The end of the work can come after the start of the turn it set off.
    if (
      state.next &&
      (live.turn?.byAgent || state.next.auto) &&
      harnessOf(live.record.agentId) !== 'codex'
    ) {
      state.next.background = true
      state.next.auto = false
    } else {
      state.ended = live.turn ? 'inTurn' : 'idle'
      state.turn = live.turn
    }
  }
}
