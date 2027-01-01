// Work of the host that nobody waits for. Right after a start it would slow down what the app opens
// with, so it waits until the window says that this is on screen, or for a while where no window
// does, and then runs two at a time. What the user asks for meanwhile does not wait.

import type { HostMethod } from '@shared/agent-host'
import type { WorkCause } from '@shared/perf'
import { because, presentCause } from '../spawn-counts'

/**
 * `github`: what `gh` is asked for badges and links. `options`: agents started only to read their
 * options again. `search`: the look for what the search index lacks.
 */
export type LaunchTopic = 'github' | 'options' | 'search'

/** The longest wait after the start, for a window with nothing to show and a host without one. */
const LIMIT_MS = 15_000
const AT_ONCE = 2

interface Job {
  topic: LaunchTopic
  run(): Promise<unknown>
  last: boolean
}

/** What a request is about, when what it asks for must not wait. */
function askedFor(method: HostMethod, cause: WorkCause): LaunchTopic | null {
  if (method === 'agents.checkOptions') return 'options'
  if (method === 'sessions.search' || method === 'sessions.find') return 'search'
  // A page that starts asks for these by itself.
  if (cause !== 'start' && (method.startsWith('git.') || method.startsWith('star.'))) {
    return 'github'
  }
  return null
}

export class LaunchWork {
  /** Whether the launch is over, so what waited may run. */
  private over = false
  private stopped = false
  private limit: ReturnType<typeof setTimeout> | null = null
  private jobs: Job[] = []
  private running = 0
  private readonly released = new Set<LaunchTopic>()
  private readonly turns = new Map<LaunchTopic, PromiseWithResolvers<void>>()

  constructor(private readonly log: (message: string) => void) {}

  /** The host has started, so a window can say what it shows. */
  started(): void {
    if (this.over) return
    this.limit = setTimeout(() => this.begin(), LIMIT_MS)
    this.limit.unref()
  }

  /** What the app opens with is on screen. */
  begin(): void {
    this.end()
    this.next()
  }

  /** The host stops: what waits never runs, and what is under way goes on to hear of it. */
  stop(): void {
    this.stopped = true
    this.jobs = []
    this.end()
  }

  holds(topic: LaunchTopic): boolean {
    return !this.over && !this.released.has(topic)
  }

  /**
   * Runs it once the launch is over and it has its turn, or now when the user asked for its topic.
   * One that waits stands for any other of its topic. With `last` it runs once no other does.
   */
  later(topic: LaunchTopic, run: () => Promise<unknown>, last = false): void {
    if (this.stopped) return
    if (this.released.has(topic)) return void this.run(run)
    if (this.jobs.some((job) => job.topic === topic && job.last === last)) return
    this.jobs.push({ topic, run, last })
    if (this.over) this.next()
  }

  /** For work that waits half-way: resolves once it may go on, at once unless a start asked for it. */
  async turn(topic: LaunchTopic): Promise<void> {
    if (!this.holds(topic) || presentCause() !== 'start') return
    let turn = this.turns.get(topic)
    if (!turn) this.turns.set(topic, (turn = Promise.withResolvers<void>()))
    await turn.promise
  }

  /** A client asks for something, which may share its answer with what is held back. */
  requested(method: HostMethod, cause: WorkCause): void {
    const topic = askedFor(method, cause)
    if (!topic || this.released.has(topic)) return
    this.released.add(topic)
    this.turns.get(topic)?.resolve()
    this.turns.delete(topic)
    const asked = this.jobs.filter((job) => job.topic === topic)
    this.jobs = this.jobs.filter((job) => job.topic !== topic)
    // The request reads every stale option itself.
    if (topic === 'options') return
    for (const { run } of asked) void this.run(run)
  }

  private end(): void {
    this.over = true
    if (this.limit) clearTimeout(this.limit)
    this.limit = null
    for (const { resolve } of this.turns.values()) resolve()
    this.turns.clear()
  }

  private next(): void {
    while (this.running < AT_ONCE) {
      const job = this.jobs.find(({ last }) => !last) ?? this.jobs[0]
      if (!job || (job.last && this.running > 0)) return
      this.jobs = this.jobs.filter((other) => other !== job)
      this.running++
      void because('start', () => this.run(job.run)).then(() => {
        this.running--
        this.next()
      })
    }
  }

  private async run(work: () => Promise<unknown>): Promise<void> {
    try {
      await work()
    } catch (error) {
      this.log(`Work put off at the start failed: ${(error as Error).message}`)
    }
  }
}
