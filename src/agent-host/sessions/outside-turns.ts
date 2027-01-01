// Runs every message that reaches a Bot from outside in a turn at its sender's own permission: Kettu
// answers inside that level and the agent's mode follows before the prompt goes out. The session's
// own mode comes back once the turn, and the background work it left, are over.

import { harnessOf, isFullAccessMode } from '@shared/agents'
import { grantLevelRank, minGrantLevel } from '@shared/bot-grants'
import { isHeldToRead, readHoldOf } from '@shared/bot-read-agents'
import { levelOfTurnAccess, type BotGrantLevel } from '@shared/bots'
import { botModeAllowedByCeiling, isRankedHarness, type ModeRank } from '@shared/permission-modes'
import type { PermissionScope } from '@shared/routines'
import type { AgentId, ConfigOption, FromSession, QueuedPrompt } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { Live, OutsideTurn, Turn } from './live'

/** What tells a turn's level: a queued item and the thread's own message both have it. */
export type LevelPrompt = Pick<QueuedPrompt, 'from' | 'channel' | 'approval' | 'kettu'>

type LevelRecord = Pick<SessionRecord, 'origin' | 'bot' | 'turnLevel' | 'turnRole' | 'routine'>

/** A chat other people write in, unlike the owner's own private chat on a channel. */
function isOutsideChat(record: LevelRecord): boolean {
  return record.origin === 'bot_main' && record.bot?.sourceKind === 'channel'
}

/** The level what carries on the session's last turn runs at; null for the session's own mode. */
function lastLevel(record: LevelRecord): BotGrantLevel | null {
  if (record.turnLevel === undefined) {
    return isOutsideChat(record) ? 'read' : (record.routine?.outside ?? null)
  }
  return record.turnLevel === 'own' ? null : record.turnLevel
}

/** The level a session last worked at for someone outside; null when nothing tells. */
export function levelLeft(
  record: LevelRecord & Pick<SessionRecord, 'botWorkPermission'>,
): BotGrantLevel | null {
  const opened = record.origin === 'bot_work' ? record.botWorkPermission?.level : undefined
  return lastLevel(record) ?? opened ?? null
}

/** Someone else's words another session passes on, not what Kettu itself tells of its work. */
function isRelayed(from: FromSession): boolean {
  return from.outside === true && !from.ended && !from.event && !from.handoff
}

/**
 * The level the turn `prompt` starts runs at; null for the session's own mode, which only what the
 * owner writes in Kettu, or what carries that on, gets in a chat other people write in.
 */
export function levelOfPrompt(record: LevelRecord, prompt: LevelPrompt): BotGrantLevel | null {
  const { from, channel } = prompt
  if (channel) {
    if (channel.access) return levelOfTurnAccess(channel.access)
    return isOutsideChat(record) ? 'read' : null
  }
  if (!from && !prompt.kettu && !prompt.approval) {
    // The first prompt of a run is the Routine's; the owner's own come after it.
    return (record.turnLevel === undefined && record.routine?.outside) || null
  }
  // A Routine's run in a session of the owner's own goes no further than the Routine may.
  const sender = from?.bot?.level ?? from?.routine?.level
  const call =
    from?.outside === true && record.origin === 'bot_work' && record.bot?.sourceKind === 'webhook'
  if (call && sender !== undefined) return sender
  // Another's level never lifts a session of the owner's own.
  const lifts = record.origin === 'bot_work' || isOutsideChat(record)
  const level = from?.access && lifts ? levelOfTurnAccess(from.access) : lastLevel(record)
  if (level === null && from && isRelayed(from)) {
    if (lifts) return sender ?? 'read'
    // A Bot's message to a session of the owner's own is held to the Bot's level on its way in, and
    // one that comes without a level is gated by where it comes from alone.
    if (from.access === 'ask' && !from.bot) return 'read'
  }
  return level !== null && sender !== undefined ? minGrantLevel(level, sender) : level
}

/** Who a turn answers, as far as what they may do follows from it. */
export interface TurnSender {
  role?: string
  chatId?: string
}

/** Who `prompt` answers: what names nobody itself carries on for whoever the last turn answered. */
function senderOf(record: LevelRecord, { from, channel }: LevelPrompt): TurnSender {
  const role = channel ? channel.role : (from?.role ?? record.turnRole)
  const chatId = channel ? channel.chatId : from?.askedIn?.chatId
  return { ...(role ? { role } : {}), ...(chatId ? { chatId } : {}) }
}

/** Whether both answer the same person; a prompt that names no chat carries on in the turn's. */
function isSameSender(a: TurnSender, b: TurnSender): boolean {
  return a.role === b.role && (!a.chatId || !b.chatId || a.chatId === b.chatId)
}

/**
 * Whether one turn may answer both: work of people who may do the same now is still kept apart, as
 * the owner can lower either of them alone.
 */
export function mayShareTurn(record: LevelRecord, a: LevelPrompt, b: LevelPrompt): boolean {
  return (
    (a.channel ?? a.from)?.access === (b.channel ?? b.from)?.access &&
    isSameSender(senderOf(record, a), senderOf(record, b))
  )
}

export interface OutsideTurnsHost {
  /** How far a turn from outside may go in the session now, whatever it was sent with. */
  ceiling(live: Live, sender: TurnSender | null): BotGrantLevel | null
  levelPlan(
    agentId: AgentId,
    level: BotGrantLevel,
  ): { scope: PermissionScope | null; mode: string | null }
  /** Sets the mode of a session whose agent waits for its next prompt. */
  setMode(sessionId: string, optionId: string, mode: string): Promise<void>
  /** Puts back the mode a turn replaced, unless the user changed it since. */
  restoreMode(live: Live): void
  hasBackgroundWork(live: Live): boolean
  /** Whether helpers its agent started still work, which take the session's mode as it changes. */
  hasHelpers(live: Live): boolean
  /** The sessions of those helpers. */
  helpersOf(live: Live): string[]
  /** Shows a mode the owner picked, or null for none, as the one that follows the turn. */
  showNextMode(live: Live, optionId: string, mode: string | null): void
  /** Sends what waits in the session next, once it is free. */
  drain(live: Live): void
  persist(live: Live): void
  log(message: string): void
}

function modeOptionOf(live: Live): ConfigOption | undefined {
  return live.thread.session.config.find(
    (option) => option.category === 'mode' && option.type === 'select',
  )
}

export class OutsideTurns {
  constructor(private readonly host: OutsideTurnsHost) {}

  /** The level someone outside's turn runs at now, or left background work at. */
  levelOf(live: Live): BotGrantLevel | null {
    return live.outsideTurn?.level ?? null
  }

  /** The level `prompt` runs at: its own, no higher than its sender may go by now. */
  levelFor(live: Live, prompt: LevelPrompt): BotGrantLevel | null {
    const level = levelOfPrompt(live.record, prompt)
    return level && this.capped(live, level, senderOf(live.record, prompt))
  }

  /**
   * Whether the session's agent cannot be held to the level of `prompt`: it has no mode narrow
   * enough, and Kettu does not answer its requests either.
   */
  refuses(live: Live, prompt: LevelPrompt): boolean {
    const level = this.levelFor(live, prompt)
    return level !== null && this.planOf(live, level) === null
  }

  /**
   * Whether `prompt` may go to the agent while its turn is open: a running one keeps its level, and
   * one that only waits for helpers keeps theirs until they are done.
   */
  mayJoin(live: Live, prompt: LevelPrompt): boolean {
    const level = this.levelFor(live, prompt)
    const waiting = live.thread.session.waitingBackground === true
    if (waiting && !this.host.hasHelpers(live)) return true
    if (level === null) return !waiting || !live.outsideTurn
    return level === this.levelOf(live) && this.answersSame(live, prompt)
  }

  private answersSame(live: Live, prompt: LevelPrompt): boolean {
    const { outsideTurn: turn, record } = live
    return turn !== null && isSameSender(turn.sender, senderOf(record, prompt))
  }

  /**
   * Whether `prompt` waits although the session is free: helpers the last turn left still work, and
   * they would take the wider mode of its turn. It goes once they are done (see `settle`).
   */
  waitsForHelpers(live: Live, prompt: LevelPrompt): boolean {
    const turn = live.outsideTurn
    if (!turn || turn.running || turn.level === 'full') return false
    const level = this.levelFor(live, prompt)
    if (level !== null && grantLevelRank(level) <= grantLevelRank(turn.level)) return false
    if (!this.hasOwnHelpers(live, turn)) return false
    turn.held = true
    return true
  }

  /** Helpers of someone who may do less than everything, unlike those `turn` found at work. */
  private hasOwnHelpers(live: Live, turn: OutsideTurn): boolean {
    return this.host.helpersOf(live).some((id) => !turn.trusted.includes(id))
  }

  /** `rank`, no higher than what the turn someone outside set off may do. */
  capRank(live: Live | null | undefined, rank: ModeRank | null): ModeRank | null {
    const level = live?.outsideTurn?.level
    if (!level || rank === null) return rank
    return Math.min(rank, grantLevelRank(level) + 1) as ModeRank
  }

  /** Whether the open turn is held below full access, so nothing the owner allowed for good counts. */
  isHeld(live: Live): boolean {
    return live.outsideTurn !== null && live.outsideTurn.level !== 'full'
  }

  /**
   * Readies the open turn for `prompt`. One that only waits for background work answers it as a
   * turn of its own, so it first takes the level of `prompt`; false when that did not work.
   */
  async join(live: Live, prompt: LevelPrompt): Promise<boolean> {
    if (!this.mayJoin(live, prompt)) return false
    if (!live.thread.session.waitingBackground || live.botTurn) return true
    const level = this.levelFor(live, prompt)
    if (level !== null && level === this.levelOf(live) && this.answersSame(live, prompt))
      return true
    this.begin(live, level, prompt)
    return (await this.apply(live)) === null
  }

  /** A turn opened: Kettu's gate is at its level from here on, before anything can ask. */
  opened(live: Live, turn: Pick<Turn, 'entryId' | 'byAgent'>): void {
    if (live.botTurn) {
      live.outsideTurn = null
      return
    }
    const entry = turn.entryId ? live.thread.byId[turn.entryId] : undefined
    if (entry?.kind === 'user') {
      this.begin(live, this.levelFor(live, entry), entry)
    } else if (turn.byAgent) {
      const level = lastLevel(live.record)
      this.begin(live, level && this.capped(live, level, senderOf(live.record, {})), {})
      if (live.outsideTurn) void this.applyLate(live)
    } else if (live.outsideTurn) {
      live.outsideTurn.running = true
    }
  }

  /**
   * Sets the agent's mode for the open turn, before its prompt goes out. The answer is why the turn
   * must not run: only a mode that would go further than its level stops it.
   */
  async apply(live: Live): Promise<HostError | null> {
    if (live.botTurn) return null
    const { outsideTurn: turn, record } = live
    if (!turn) return this.putBack(live)
    const plan = this.planOf(live, turn.level)
    if (plan === null) return this.refusal()
    const option = modeOptionOf(live)
    if (!option || plan.mode === null || typeof option.value !== 'string') return null
    // With a put-back still on its way, it is set again after it.
    if (option.value === plan.mode && (turn.set || !record.botTurnRestore)) return null
    const own = record.botTurnRestore?.value ?? option.value
    const before = option.value
    if (own === plan.mode) delete record.botTurnRestore
    else record.botTurnRestore = { optionId: option.id, value: own, applied: plan.mode }
    this.host.persist(live)
    try {
      await this.host.setMode(live.id, option.id, plan.mode)
    } catch (error) {
      this.host.log(
        `Could not put session ${live.id} at the level of its message: ${(error as Error).message}`,
      )
      return turn.level === 'full' ? null : this.refusal()
    }
    if (before !== plan.mode && modeOptionOf(live)?.value === before) {
      return turn.level === 'full' ? null : this.refusal()
    }
    turn.set = true
    return null
  }

  /** The turn ended; its level stays while background work it left can still wake the agent. */
  ended(live: Live): void {
    if (!live.outsideTurn) return
    live.outsideTurn.running = false
    if (!this.host.hasBackgroundWork(live)) this.release(live)
  }

  /**
   * Background work changed: with none left after the turn, the session's own mode comes back, and
   * what waited for its helpers goes.
   */
  settle(live: Live): void {
    const turn = live.outsideTurn
    if (!turn || turn.running || live.closing || live.removing) return
    const goes = turn.held && !this.hasOwnHelpers(live, turn)
    if (goes) delete turn.held
    if (!this.host.hasBackgroundWork(live)) {
      this.release(live)
      this.host.restoreMode(live)
    }
    if (goes) this.host.drain(live)
  }

  /** The owner set the session's own level meanwhile: kept for after the turn. True when it was. */
  keepOwn(live: Live, scope: PermissionScope | null, mode: string | null): boolean {
    const turn = live.outsideTurn
    if (!turn) return false
    turn.before = scope
    const option = modeOptionOf(live)
    if (mode === null || !option || typeof option.value !== 'string') return true
    if (!option.choices?.some((choice) => choice.value === mode)) return true
    const applied = live.record.botTurnRestore?.applied ?? option.value
    if (applied === mode) delete live.record.botTurnRestore
    else live.record.botTurnRestore = { optionId: option.id, value: mode, applied }
    this.host.persist(live)
    return true
  }

  /**
   * The owner picked `mode` while someone else's turn runs: it is for what they write themselves,
   * so neither the agent nor what that turn waits for hears of it before. True when it was kept.
   */
  chooseOwn(live: Live, optionId: string, mode: string): boolean {
    if (modeOptionOf(live)?.id !== optionId || !this.keepOwn(live, null, mode)) return false
    this.host.showNextMode(live, optionId, live.record.botTurnRestore?.value ?? null)
    return true
  }

  /** The owner lets its sender do less from now on: the open turn is held to that at once. */
  async lower(live: Live): Promise<void> {
    const { outsideTurn: turn, record } = live
    if (!turn) return
    const level = this.capped(live, turn.level, turn.sender)
    if (level === turn.level) return
    const before = turn.level
    const held = live.routineScope === turn.applied
    turn.level = level
    turn.applied = this.host.levelPlan(record.agentId, level).scope
    record.turnLevel = level
    if (held) live.routineScope = turn.applied
    delete turn.set
    if ((await this.apply(live)) === null) return
    // The agent stays in its wider mode for now, so nothing held to the lower level may join.
    turn.level = before
    this.host.log(`Session ${live.id} goes on above its sender's level until its turn ends.`)
  }

  private capped(live: Live, level: BotGrantLevel, sender: TurnSender | null): BotGrantLevel {
    const ceiling = this.host.ceiling(live, sender)
    return ceiling === null ? level : minGrantLevel(level, ceiling)
  }

  private begin(live: Live, level: BotGrantLevel | null, prompt: LevelPrompt): void {
    const { record, outsideTurn: last } = live
    this.release(live)
    if (level === null) {
      if (record.turnLevel !== undefined || isOutsideChat(record)) record.turnLevel = 'own'
      delete record.turnRole
      return
    }
    const sender = senderOf(record, prompt)
    record.turnLevel = level
    if (sender.role) record.turnRole = sender.role
    else delete record.turnRole
    const { scope } = this.host.levelPlan(record.agentId, level)
    const turn: OutsideTurn = {
      level,
      sender,
      running: true,
      before: live.routineScope,
      // A run was already set to its level, in what its Routine allows.
      applied: (record.routine?.outside && live.routineScope) || scope,
      trusted: last && last.level !== 'full' ? last.trusted : this.host.helpersOf(live),
    }
    live.outsideTurn = turn
    live.routineScope = turn.applied
  }

  /** Takes Kettu's gate back to the session's own, unless something else set it since. */
  private release(live: Live): void {
    const turn = live.outsideTurn
    if (!turn) return
    live.outsideTurn = null
    if (live.routineScope === turn.applied) live.routineScope = turn.before
  }

  /** How `level` is held, with `mode` null when the agent's mode stays; null when it cannot be. */
  private planOf(
    live: Live,
    level: BotGrantLevel,
  ): { scope: PermissionScope | null; mode: string | null } | null {
    const { agentId } = live.record
    if (level === 'read' && readHoldOf(agentId) === 'none') return null
    const plan = this.host.levelPlan(agentId, level)
    // A session of the owner's own that asks already keeps its mode, such as one that only plans.
    if (level === 'read' && !live.record.bot && isHeldToRead(agentId, live.thread.session.config)) {
      return { ...plan, mode: null }
    }
    const option = modeOptionOf(live)
    const mode = option?.choices?.some((choice) => choice.value === plan.mode) ? plan.mode : null
    if (level !== 'full' && mode === null && !this.asksFirst(live, level)) return null
    if (level === 'read') {
      const { config } = live.thread.session
      const set = config.map((item) => (item === option && mode ? { ...item, value: mode } : item))
      if (!isHeldToRead(agentId, set as ConfigOption[])) return null
    }
    return { ...plan, mode }
  }

  /** Whether an agent without a mode for `level` asks by itself in the mode it is in. */
  private asksFirst(live: Live, level: BotGrantLevel): boolean {
    const { agentId } = live.record
    const mode = modeOptionOf(live)?.value
    if (typeof mode !== 'string') return true
    // One whose modes Kettu cannot rank is held only to not having full access.
    const ceiling = isRankedHarness(harnessOf(agentId)) ? level : 'commands'
    return botModeAllowedByCeiling(agentId, mode, ceiling)
  }

  /** The owner's own message comes next: the mode an earlier turn replaced goes back first. */
  private async putBack(live: Live): Promise<HostError | null> {
    const restore = live.record.botTurnRestore
    if (!restore) return null
    const option = live.thread.session.config.find((item) => item.id === restore.optionId)
    // Its modes unknown yet, or a lower one still being set: kept for when they are known.
    if (!option || live.lowering) return null
    try {
      if (option.value === restore.applied) {
        await this.host.setMode(live.id, restore.optionId, restore.value)
      }
    } catch (error) {
      this.host.log(`Could not put back session ${live.id}'s own mode: ${(error as Error).message}`)
      return isFullAccessMode(restore.applied) ? this.refusal() : null
    }
    if (live.record.botTurnRestore === restore) {
      delete live.record.botTurnRestore
      this.host.showNextMode(live, restore.optionId, null)
      this.host.persist(live)
    }
    return null
  }

  /** The agent woke up by itself: its mode follows while it already runs. */
  private async applyLate(live: Live): Promise<void> {
    const refused = await this.apply(live)
    if (refused) this.host.log(`Session ${live.id} woke up above its last message's level.`)
  }

  private refusal(): HostError {
    return new HostError('restricted', t('session.levelNotHeld'), { reason: 'no_mode' })
  }
}
