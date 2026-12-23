// Turns every provider on for every agent that can use it, once: from then on the agent's own
// switches decide. What each agent has been given is kept, so a provider the user switched off for
// an agent stays off. One a plugin added is left to the user: an agent sends it what it works on,
// and may do so without being told to, so somebody has to have chosen it first.

import { resolveProviderRoute, supportsModelProviders } from '@shared/agent-providers'
import { pluginProvider } from '@shared/plugin-additions'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, HarnessId } from '@shared/thread'

/** The providers each agent was given, or whose switch the user set there. */
export type DecidedProviders = Partial<Record<AgentId, readonly string[]>>

export interface ProviderAutoBindDeps {
  agentIds(): AgentId[]
  harnessOf(agentId: AgentId): HarnessId | null
  /** Whether the saved keys are known, without which a provider cannot be told to have one. */
  keysLoaded(): boolean
  providers(): ModelProvider[]
  /** Whether the saved list was read in full, so that a provider not in it is really gone. */
  listComplete(): boolean
  /** Told when no agent refers to a provider that is not in the list. */
  trustList(): void
  /** What any agent uses, also one that is not there now. */
  allBound(): readonly string[]
  /** Takes a provider away from every agent. */
  unbind(providerId: string): Promise<void>
  boundTo(agentId: AgentId): readonly string[]
  bind(agentId: AgentId, providerIds: readonly string[]): Promise<void>
  /** Null when an earlier version saved the file, which kept no such lists. */
  decided(): DecidedProviders | null
  saveDecided(decided: DecidedProviders): void
  /** Providers no agent used before this version, which the user is told about. */
  turnedOn(providerIds: readonly string[]): Promise<void>
  log(message: string): void
}

/** Whether the provider is on and a request to it would carry what it needs. */
function usable(provider: ModelProvider): boolean {
  if (provider.disabled || provider.key.unconfirmed) return false
  return provider.key.set || provider.authKind === 'none' || provider.isLocal
}

export class ProviderAutoBind {
  private queue: Promise<void> = Promise.resolve()
  private started = false

  constructor(private readonly deps: ProviderAutoBindDeps) {}

  /** Call once what the agents use has been read from disk. */
  start(): Promise<void> {
    this.started = true
    void this.enqueue(() => this.dropMissing()).catch((error: unknown) => {
      this.deps.log(`Could not drop providers that are gone: ${(error as Error).message}`)
    })
    return this.reconcile()
  }

  /** Gives the agents the providers they were not given yet. */
  reconcile(): Promise<void> {
    if (!this.started) return Promise.resolve()
    return this.enqueue(() => this.run()).catch((error: unknown) => {
      this.deps.log(`Could not turn on providers for the agents: ${(error as Error).message}`)
    })
  }

  /** Runs one thing at a time; one that fails does not hold up the next. */
  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task)
    this.queue = run.catch(() => {})
    return run
  }

  /** Keeps the user's own choice for an agent: what it has now is all it is given. */
  async decide(agentId: AgentId): Promise<void> {
    await this.queue
    const decided = this.deps.decided()
    if (!decided) return
    const reachable = this.reachable(agentId, this.deps.providers())
    this.save(decided, agentId, [...this.deps.boundTo(agentId), ...reachable])
  }

  /** Forgets a removed provider and takes it away from the agents. */
  async removed(providerId: string): Promise<void> {
    try {
      await this.enqueue(async () => {
        try {
          this.rename(providerId, null)
        } finally {
          await this.deps.unbind(providerId)
        }
      })
    } finally {
      // One added again under the same id meanwhile has just been taken away with the old one.
      void this.reconcile()
    }
  }

  /**
   * Gives a provider another id with `move`, then runs `updates` for what refers to it. Nothing is
   * turned on in between, when the new id would look like a new provider; the change `move`
   * announces does that afterwards. No step may wait for this queue. Rejects when `move` does; the
   * provider and its key are safe after it, so an update that fails is logged, not undone.
   */
  moved(
    fromId: string,
    toId: string,
    move: () => Promise<void>,
    updates: readonly (() => Promise<void> | void)[],
  ): Promise<void> {
    return this.enqueue(async () => {
      await move()
      for (const update of [() => this.rename(fromId, toId), ...updates]) {
        try {
          await update()
        } catch (error) {
          this.deps.log(
            `Could not update what uses provider ${fromId}: ${(error as Error).message}`,
          )
        }
      }
    })
  }

  /**
   * Takes away what the agents use of providers that are gone. Without the whole list they may
   * only be unread, so they stay, unused. A plugin may add its own again.
   */
  private async dropMissing(): Promise<void> {
    const listed = this.listed()
    const missing = new Set(
      this.deps.allBound().filter((id) => !listed.has(id) && pluginProvider(id) === null),
    )
    if (missing.size === 0) this.deps.trustList()
    if (!this.deps.listComplete()) return
    for (const id of missing) await this.deps.unbind(id)
  }

  private listed(): Set<string> {
    return new Set(this.deps.providers().map((provider) => provider.id))
  }

  private rename(fromId: string, toId: string | null): void {
    const decided = this.deps.decided()
    if (!decided) return
    const next: DecidedProviders = {}
    for (const [agentId, ids] of Object.entries(decided) as [AgentId, readonly string[]][]) {
      const renamed = ids.flatMap((id) => (id !== fromId ? [id] : toId ? [toId] : []))
      next[agentId] = [...new Set(renamed)]
    }
    this.deps.saveDecided(next)
  }

  private reachable(agentId: AgentId, providers: readonly ModelProvider[]): string[] {
    const harness = this.deps.harnessOf(agentId)
    if (!harness || !supportsModelProviders(harness)) return []
    return providers
      .filter(
        (provider) =>
          pluginProvider(provider.id) === null &&
          usable(provider) &&
          resolveProviderRoute(harness, provider, { convert: true }).kind !== 'unavailable',
      )
      .map((provider) => provider.id)
  }

  private save(decided: DecidedProviders, agentId: AgentId, ids: readonly string[]): void {
    const known = decided[agentId] ?? []
    const next = [...new Set([...known, ...ids])]
    if (next.length > known.length) this.deps.saveDecided({ ...decided, [agentId]: next })
  }

  private async run(): Promise<void> {
    if (!this.deps.keysLoaded()) return
    const first = this.deps.decided() === null
    // What some agent uses already was a choice about all of them; the rest was never usable.
    const unused = first ? this.seed(this.deps.providers()) : []
    const given = new Set<string>()
    for (const agentId of this.deps.agentIds()) {
      const known = new Set([
        ...(this.deps.decided()?.[agentId] ?? []),
        ...this.deps.boundTo(agentId),
      ])
      // Read for each agent: providers come and go while another one is given its own.
      const added = this.reachable(agentId, this.deps.providers()).filter((id) => !known.has(id))
      if (added.length === 0) continue
      await this.deps.bind(agentId, added)
      const listed = this.listed()
      const kept = added.filter((id) => listed.has(id))
      for (const id of kept) given.add(id)
      this.save(this.deps.decided() ?? {}, agentId, kept)
    }
    const told = unused.filter((id) => given.has(id))
    if (told.length > 0) await this.deps.turnedOn(told)
  }

  private seed(providers: readonly ModelProvider[]): string[] {
    const agentIds = this.deps.agentIds()
    const used = new Set(agentIds.flatMap((agentId) => this.deps.boundTo(agentId)))
    const ids = providers.map((provider) => provider.id)
    const decided: DecidedProviders = {}
    const known = ids.filter((id) => used.has(id))
    if (known.length > 0) for (const agentId of agentIds) decided[agentId] = known
    this.deps.saveDecided(decided)
    return ids.filter((id) => !used.has(id))
  }
}
