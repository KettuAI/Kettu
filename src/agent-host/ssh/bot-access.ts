// What a Bot's sessions hold open on servers, closed as soon as the Bot may no longer use them.
// The Bot manager only says that something about access changed; what that ends is decided here.

import { randomUUID } from 'node:crypto'
import type {
  ManagedSshServer,
  SshAccessLevel,
  SshAuditRecord,
  SshPortForward,
} from '@shared/ssh-vault'
import { SshExecAbortedError, type SshExecOutput } from './transport'

export interface BotSshGrant {
  serverId: string
  level: SshAccessLevel
}

export interface BotSshGrants {
  botName: string
  servers: BotSshGrant[]
  /** Whether the session runs at read-write + commands or wider, so it may run commands. */
  canExec: boolean
}

/** Whose turn of a Bot's session a connection or card came from. */
export interface BotSshTurn {
  sessionId: string
  /** Someone else's text set the turn off, so only what such a turn may use counts. */
  outside: boolean
}

export interface SshBotAccessDeps {
  /**
   * What the Bot's session may use whatever turn it runs now, in turns someone else's text set off
   * or in all; null once the session is no Bot's.
   */
  grants(sessionId: string, outside: boolean): BotSshGrants | null
  /** Closes the session's connections to `serverIds`, and those that pass through `hopIds`. */
  disconnect(
    sessionId: string,
    serverIds: readonly string[],
    hopIds: readonly string[],
  ): { connections: number; forwards: number }
  forwards(sessionId: string): SshPortForward[]
  stopForward(forwardId: string): void
  /** Ends a card that waits for the user, as when managed SSH is turned off. */
  endAsk(sessionId: string, entryId: string): void
  audit(record: SshAuditRecord): void
  hostName(): string
  alias(serverId: string): string
}

type Loss = 'gone' | 'read_only' | 'jump_host'

/** The Bot may no longer use the server a call was working on; never a network failure. */
export class SshAccessRevokedError extends SshExecAbortedError {
  constructor(
    readonly alias: string,
    loss: Loss,
    ran: Partial<Omit<SshExecOutput, 'exitCode' | 'timedOut'>> = {},
  ) {
    const why =
      loss === 'jump_host'
        ? `the Bot's access to the jump host of "${alias}" was taken back`
        : loss === 'read_only'
          ? `the Bot's access to "${alias}" was lowered to reading`
          : `the Bot's access to "${alias}" was taken back`
    super({
      remoteStarted: ran.remoteStarted === true,
      alias,
      stdout: ran.stdout,
      stderr: ran.stderr,
      truncated: ran.truncated,
      durationMs: ran.durationMs,
      message:
        `Stopped because ${why}. This is not a network error.` +
        (ran.remoteStarted
          ? ` The command had already started on "${alias}" and may still be running there.`
          : ''),
    })
    this.name = 'SshAccessRevokedError'
  }
}

interface Use extends BotSshTurn {
  serverId: string
  hopIds: readonly string[]
  level: SshAccessLevel
  loss: Loss | null
}

interface Card extends BotSshTurn {
  entryId: string
  servers: readonly BotSshGrant[]
}

/** What a session may still have open: the most it did on each server, and the hops on the way. */
interface Held {
  servers: Map<string, SshAccessLevel>
  /** Jump hosts the Bot was granted itself; it needs no grant for the others. */
  hops: Set<string>
}

type Levels = ReadonlyMap<string, SshAccessLevel>

function covers(levels: Levels | null, serverId: string, level: SshAccessLevel): boolean {
  const has = levels?.get(serverId)
  return has === 'exec' || has === level
}

function lossOf(levels: Levels | null, serverId: string): Loss {
  return levels?.has(serverId) ? 'read_only' : 'gone'
}

function hopIdsOf(server: ManagedSshServer, routes: readonly ManagedSshServer[]): string[] {
  const out: string[] = []
  let next = server.jumpServerId
  while (next && next !== server.id && !out.includes(next)) {
    out.push(next)
    const id: string = next
    next = routes.find((item) => item.id === id)?.jumpServerId
  }
  return out
}

export class SshBotAccess {
  private readonly held = new Map<string, Held>()
  private readonly uses = new Set<Use>()
  private readonly cards = new Set<Card>()
  /** Forwards from turns of someone else, which may use less than the session. */
  private readonly outsideForwards = new Map<string, Use>()
  private checking = false

  constructor(private readonly deps: SshBotAccessDeps) {}

  /** Some Bot's access may have changed; one check follows a burst of changes. */
  changed(): void {
    if (this.checking) return
    this.checking = true
    queueMicrotask(() => {
      this.checking = false
      this.check()
    })
  }

  /** The session is gone, and what it had open with it. */
  forget(sessionId: string): void {
    this.held.delete(sessionId)
    for (const [id, use] of [...this.outsideForwards]) {
      if (use.sessionId === sessionId) this.outsideForwards.delete(id)
    }
  }

  /**
   * Runs what connects to `server` in a Bot's turn: not at all once the access is gone, and with
   * an `SshAccessRevokedError` when it goes meanwhile. Sessions outside Bots have no `turn`.
   */
  async run<T>(
    turn: BotSshTurn | undefined,
    server: ManagedSshServer,
    routes: readonly ManagedSshServer[],
    level: SshAccessLevel,
    connect: () => Promise<T>,
  ): Promise<T> {
    if (!turn) return connect()
    const levels = this.levels(turn.sessionId, turn.outside)
    if (!covers(levels, server.id, level)) {
      throw new SshAccessRevokedError(server.alias, lossOf(levels, server.id))
    }
    const hopIds = hopIdsOf(server, routes)
    this.hold(turn.sessionId, server.id, level, hopIds)
    const use: Use = { ...turn, serverId: server.id, hopIds, level, loss: null }
    this.uses.add(use)
    try {
      const result = await connect()
      const ran = result as Partial<SshExecOutput> | undefined
      if (use.loss && ran?.disconnectedAfterLaunch) {
        throw new SshAccessRevokedError(server.alias, use.loss, ran)
      }
      return result
    } catch (error) {
      if (!use.loss || error instanceof SshAccessRevokedError) throw error
      throw new SshAccessRevokedError(
        server.alias,
        use.loss,
        error instanceof SshExecAbortedError ? error : {},
      )
    } finally {
      this.uses.delete(use)
    }
  }

  /** Keeps a new forward to what the turn that opened it may use. */
  keepForward(turn: BotSshTurn | undefined, forward: SshPortForward): void {
    if (!turn?.outside) return
    this.outsideForwards.set(forward.id, {
      ...turn,
      serverId: forward.serverId,
      hopIds: [],
      level: 'read',
      loss: null,
    })
  }

  /**
   * Waits for the user's answer to a card, which ends once the session is no Bot's any more or may
   * not run commands on `servers`.
   */
  async waitFor<T>(
    turn: BotSshTurn | undefined,
    entryId: string,
    servers: readonly ManagedSshServer[],
    answer: Promise<T>,
  ): Promise<T> {
    if (!turn) return answer
    const card: Card = {
      ...turn,
      entryId,
      servers: servers.map((server) => ({ serverId: server.id, level: 'exec' })),
    }
    this.cards.add(card)
    try {
      return await answer
    } finally {
      this.cards.delete(card)
    }
  }

  private levels(sessionId: string, outside: boolean): Levels | null {
    const grants = this.deps.grants(sessionId, outside)
    return grants && new Map(grants.servers.map((grant) => [grant.serverId, grant.level]))
  }

  private hold(
    sessionId: string,
    serverId: string,
    level: SshAccessLevel,
    hopIds: readonly string[],
  ): void {
    let held = this.held.get(sessionId)
    if (!held) {
      held = { servers: new Map(), hops: new Set() }
      this.held.set(sessionId, held)
    }
    if (held.servers.get(serverId) !== 'exec') held.servers.set(serverId, level)
    if (hopIds.length === 0) return
    const all = this.levels(sessionId, false)
    for (const id of hopIds) if (all?.has(id)) held.hops.add(id)
  }

  private check(): void {
    for (const card of [...this.cards]) {
      const levels = this.levels(card.sessionId, card.outside)
      const stands = card.servers.every((need) => covers(levels, need.serverId, need.level))
      if (levels && stands) continue
      this.cards.delete(card)
      this.deps.endAsk(card.sessionId, card.entryId)
    }
    for (const [sessionId, held] of [...this.held]) this.checkSession(sessionId, held)
  }

  private checkSession(sessionId: string, held: Held): void {
    const grants = this.deps.grants(sessionId, false)
    const all = this.levels(sessionId, false)
    const outside = this.levels(sessionId, true)
    const lost = new Map<string, Loss>()
    for (const [serverId, level] of held.servers) {
      if (!covers(all, serverId, level)) lost.set(serverId, lossOf(all, serverId))
    }
    const uses = [...this.uses].filter((use) => use.sessionId === sessionId)
    for (const use of uses) {
      if (use.outside && !lost.has(use.serverId) && !covers(outside, use.serverId, use.level)) {
        lost.set(use.serverId, lossOf(outside, use.serverId))
      }
    }
    const lostHops = [...held.hops].filter((id) => !all?.has(id))

    this.checkForwards(sessionId, outside)
    if (lost.size === 0 && lostHops.length === 0) return

    for (const use of uses) {
      use.loss ??=
        lost.get(use.serverId) ??
        (use.hopIds.some((id) => lostHops.includes(id)) ? 'jump_host' : null)
    }
    for (const id of lost.keys()) held.servers.delete(id)
    for (const id of lostHops) held.hops.delete(id)
    if (held.servers.size === 0) this.held.delete(sessionId)

    const closed = this.deps.disconnect(sessionId, [...lost.keys()], lostHops)
    if (closed.connections + closed.forwards === 0) return
    this.deps.audit({
      id: randomUUID(),
      timestamp: Date.now(),
      hostName: this.deps.hostName(),
      sessionId,
      agentName: grants ? `Bot ${grants.botName}` : 'Bot',
      action: 'revoke',
      servers: [...lost.keys(), ...lostHops].map((id) => this.deps.alias(id)),
      summary:
        `Bot access taken back or lowered (${closed.connections} connections closed, ` +
        `${closed.forwards} port forward(s) stopped)`,
      ok: true,
    })
  }

  private checkForwards(sessionId: string, outside: Levels | null): void {
    const open = new Set(this.deps.forwards(sessionId).map((forward) => forward.id))
    for (const [id, use] of [...this.outsideForwards]) {
      if (use.sessionId !== sessionId) continue
      if (open.has(id) && covers(outside, use.serverId, use.level)) continue
      this.outsideForwards.delete(id)
      if (open.has(id)) this.deps.stopForward(id)
    }
  }
}
