// Asks the user what an SSH server asks at keyboard-interactive. One flow serves one connection
// attempt: it first finds a window with the user at it, shows that window each round, and hands
// the answers straight to the connection. Nothing here keeps, logs or reports an answer or the
// server's own text; an agent only learns that the user has to sign in.

import { randomUUID } from 'node:crypto'
import type { HostEvent } from '@shared/agent-host'
import {
  cleanServerText,
  cleanServerTitle,
  isSignInAnswer,
  MAX_SIGN_IN_PROMPTS,
  MAX_SIGN_IN_ROUNDS,
  type SshSignInEnd,
} from '@shared/ssh-sign-in'

export type SshSignInFailure = Exclude<SshSignInEnd, 'done' | 'closed'>

const REASONS: Record<SshSignInFailure, string> = {
  away: 'nobody is at a Kettu window to do it now',
  cancelled: 'the user did not complete it',
  timeout: 'it was not completed in time',
  rejected: 'the server did not accept it',
  unsupported: 'the server asks for it in a way Kettu cannot show',
}

/** A connection that stopped because only the user can sign in; its text holds none of theirs. */
export class SshSignInError extends Error {
  constructor(
    readonly alias: string,
    readonly reason: SshSignInFailure,
    message?: string,
  ) {
    super(
      message ??
        `"${alias}" does not take the saved sign-in alone: the user has to sign in, and ` +
          `${REASONS[reason]}. The connection was stopped. ` +
          'Do not retry on your own: tell the user, and connect again only when they ask for it.',
    )
    this.name = 'SshSignInError'
  }
}

export interface SshSignInQuestion {
  server: string
  address: string
  jumpFor?: string
  title: string
  instructions: string
  prompts: readonly { prompt: string; echo?: boolean }[]
}

/** One connection attempt's sign-in. Every call rejects once it failed. */
export interface SshSignInFlow {
  /** Finds a window with the user at it; rejects when there is none, before the server is asked. */
  prepare(): Promise<void>
  /** Shows one round of questions and resolves with the answers, in the same order. */
  ask(question: SshSignInQuestion): Promise<string[]>
  /** Whether the user answered at least one round. */
  readonly answered: boolean
  /** Resolves once the sign-in failed, also while the server works on an answer. */
  readonly failed: Promise<SshSignInError>
  /** The connection is up, or it is over; closes what the window still shows. */
  end(reason: SshSignInEnd): void
}

/** Starts the sign-in of a connection to `alias`. */
export type SshSignIn = (alias: string) => SshSignInFlow

export interface SshSignInTimings {
  /** How long the first ports have to take an offer before the others get it too. */
  firstMs: number
  /** How long an offer waits for a window in all. */
  offerMs: number
  /** How long the user has for one connection's whole sign-in. */
  waitMs: number
}

const TIMINGS: SshSignInTimings = { firstMs: 1_500, offerMs: 5_000, waitMs: 3 * 60_000 }

export interface SshSignInDeps {
  send(portIds: readonly string[], event: HostEvent): void
  /** The windows an offer goes to: those that show the session first. */
  ports(sessionId: string): { first: string[]; others: string[] }
  /** Whether the session's turn is the user's own, so they may be there to answer. */
  attended(sessionId: string): boolean
  timings?: Partial<SshSignInTimings>
}

interface Pending<T> {
  resolve(value: T): void
  reject(error: SshSignInError): void
}

class Flow implements SshSignInFlow {
  readonly askId = randomUUID()
  answered = false
  readonly failed: Promise<SshSignInError>
  private fail!: (error: SshSignInError) => void
  port: string | null = null
  private round = 0
  private prompts = 0
  private over: SshSignInEnd | null = null
  private claim: Pending<void> | null = null
  private claiming: Promise<void> | null = null
  private answer: Pending<string[]> | null = null
  private deadline = 0
  private readonly offered = new Set<string>()
  private timers: NodeJS.Timeout[] = []

  constructor(
    private readonly alias: string,
    private readonly sessionId: string | null,
    private readonly targets: () => { first: string[]; others: string[] } | null,
    private readonly timings: SshSignInTimings,
    private readonly send: SshSignInDeps['send'],
    private readonly ended: (flow: Flow) => void,
  ) {
    this.failed = new Promise((resolve) => (this.fail = resolve))
  }

  prepare(): Promise<void> {
    this.claiming ??= this.offer()
    return this.claiming
  }

  private offer(): Promise<void> {
    if (this.over) return Promise.reject(this.failure())
    const targets = this.targets()
    if (!targets || targets.first.length + targets.others.length === 0) {
      this.end('away')
      return Promise.reject(this.failure())
    }
    return new Promise((resolve, reject) => {
      this.claim = { resolve, reject }
      const offer = (ports: string[]): void => {
        for (const port of ports) this.offered.add(port)
        if (ports.length > 0) this.send(ports, { type: 'ssh.signInOffer', askId: this.askId })
      }
      offer(targets.first)
      const wait = targets.first.length > 0 ? this.timings.firstMs : 0
      if (wait === 0) offer(targets.others)
      else if (targets.others.length > 0) this.after(wait, () => offer(targets.others))
      this.after(this.timings.offerMs, () => this.end('away'))
    })
  }

  /** A window has the user at it; false when another took the sign-in, or it is over. */
  take(portId: string): boolean {
    if (!this.claim || this.over || !this.offered.has(portId)) return false
    const claim = this.claim
    this.claim = null
    this.clearTimers()
    this.port = portId
    this.deadline = Date.now() + this.timings.waitMs
    this.after(this.timings.waitMs, () => this.end('timeout'))
    claim.resolve()
    return true
  }

  async ask(question: SshSignInQuestion): Promise<string[]> {
    await this.prepare()
    if (this.over || !this.port) throw this.failure()
    if (question.prompts.length === 0) return []
    this.prompts = question.prompts.length
    if (++this.round > MAX_SIGN_IN_ROUNDS || this.prompts > MAX_SIGN_IN_PROMPTS || this.answer) {
      this.end('unsupported')
      throw this.failure()
    }
    return new Promise((resolve, reject) => {
      this.answer = { resolve, reject }
      this.send([this.port!], {
        type: 'ssh.signInAsk',
        ask: {
          askId: this.askId,
          round: this.round,
          sessionId: this.sessionId,
          server: cleanServerTitle(question.server),
          address: cleanServerTitle(question.address),
          ...(question.jumpFor ? { jumpFor: cleanServerTitle(question.jumpFor) } : {}),
          title: cleanServerTitle(question.title),
          instructions: cleanServerText(question.instructions),
          prompts: question.prompts.map((prompt) => ({
            text: cleanServerText(prompt.prompt),
            echo: prompt.echo === true,
          })),
          waitMs: Math.max(0, this.deadline - Date.now()),
        },
      })
    })
  }

  /** The window's answer to `round`, or null when the user cancelled; false when it is stale. */
  settle(portId: string, round: number, answers: readonly string[] | null): boolean {
    if (portId !== this.port || this.over) return false
    // Also while the server still works on the last answer.
    if (answers === null) {
      this.end('cancelled')
      return true
    }
    if (round !== this.round || !this.answer) return false
    if (answers.length !== this.prompts || !answers.every(isSignInAnswer)) return false
    const answer = this.answer
    this.answer = null
    this.answered = true
    answer.resolve([...answers])
    return true
  }

  end(reason: SshSignInEnd): void {
    if (this.over) return
    this.over = reason
    this.clearTimers()
    if (this.port) {
      this.send([this.port], { type: 'ssh.signInEnded', askId: this.askId, reason })
    }
    const error = this.failure()
    this.claim?.reject(error)
    this.answer?.reject(error)
    this.claim = null
    this.answer = null
    this.ended(this)
    if (reason !== 'done' && reason !== 'closed') this.fail(error)
  }

  private failure(): SshSignInError {
    const reason = this.over === null || this.over === 'done' ? 'rejected' : this.over
    return new SshSignInError(this.alias, reason === 'closed' ? 'cancelled' : reason)
  }

  private after(ms: number, run: () => void): void {
    const timer = setTimeout(run, ms)
    timer.unref()
    this.timers.push(timer)
  }

  private clearTimers(): void {
    for (const timer of this.timers.splice(0)) clearTimeout(timer)
  }
}

export class SshSignIns {
  private readonly flows = new Map<string, Flow>()
  private readonly timings: SshSignInTimings

  constructor(private readonly deps: SshSignInDeps) {
    this.timings = { ...TIMINGS, ...deps.timings }
  }

  /** For a session's connections: any window with the user at it, those showing it first. */
  forSession(sessionId: string): SshSignIn {
    return (alias) =>
      this.start(alias, sessionId, () =>
        this.deps.attended(sessionId) ? this.deps.ports(sessionId) : null,
      )
  }

  /** For a check the user started in the window behind `portId`, which alone may show it. */
  forPort(portId: string): SshSignIn {
    return (alias) => this.start(alias, null, () => ({ first: [portId], others: [] }))
  }

  private start(
    alias: string,
    sessionId: string | null,
    targets: () => { first: string[]; others: string[] } | null,
  ): Flow {
    const flow = new Flow(alias, sessionId, targets, this.timings, this.deps.send, (over) =>
      this.flows.delete(over.askId),
    )
    this.flows.set(flow.askId, flow)
    return flow
  }

  claim(portId: string, askId: string): boolean {
    return this.flows.get(askId)?.take(portId) ?? false
  }

  answer(portId: string, askId: string, round: number, answers: readonly string[] | null): boolean {
    return this.flows.get(askId)?.settle(portId, round, answers) ?? false
  }

  /** The window that shows a sign-in is gone, so nobody can finish it. */
  portClosed(portId: string): void {
    for (const flow of [...this.flows.values()]) if (flow.port === portId) flow.end('away')
  }
}
