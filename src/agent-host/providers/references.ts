// Keeps what the agents use in step with the list of model providers: one that is gone is taken
// away from them, and one that gets another id stays theirs, as does a model of it. None is ever
// turned on here: a provider is off for an agent until the user turns it on there.

import type { ProviderMoved } from '@shared/agent-providers'
import { pluginProvider } from '@shared/plugin-additions'
import type { ModelProvider } from '@shared/providers'

export interface ProviderReferencesDeps {
  providers(): ModelProvider[]
  /** Whether the saved list was read in full, so that a provider not in it is really gone. */
  listComplete(): boolean
  /** Told when no agent refers to a provider that is not in the list. */
  trustList(): void
  /** What any agent uses, also one that is not there now. */
  allBound(): readonly string[]
  /** Takes a provider away from every agent. */
  unbind(providerId: string): Promise<void>
  /** What points each thing that refers to a provider or its models at their new ids, in order. */
  updates: readonly ((moved: ProviderMoved) => Promise<void> | void)[]
  log(message: string): void
}

export class ProviderReferences {
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly deps: ProviderReferencesDeps) {}

  /** Call once what the agents use has been read from disk. */
  start(): Promise<void> {
    return this.enqueue(() => this.dropMissing()).catch((error: unknown) => {
      this.deps.log(`Could not drop providers that are gone: ${(error as Error).message}`)
    })
  }

  /** Takes a removed provider away from the agents. */
  removed(providerId: string): Promise<void> {
    return this.enqueue(() => this.deps.unbind(providerId))
  }

  /**
   * Gives a provider another id with `move`, then updates what refers to it; without `move`, its
   * models have their new ids already. No step may wait for this queue. Rejects when `move` does;
   * the provider and its key are safe after it, so an update that fails is logged, not undone.
   */
  moved(moved: ProviderMoved, move?: () => Promise<void>): Promise<void> {
    return this.enqueue(async () => {
      await move?.()
      for (const update of this.deps.updates) {
        try {
          await update(moved)
        } catch (error) {
          this.deps.log(
            `Could not update what uses provider ${moved.fromId}, now ${moved.toId}: ${(error as Error).message}`,
          )
        }
      }
    })
  }

  /** Runs one thing at a time; one that fails does not hold up the next. */
  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task)
    this.queue = run.catch(() => {})
    return run
  }

  /**
   * Takes away what the agents use of providers that are gone. Without the whole list they may
   * only be unread, so they stay, unused. A plugin may add its own again.
   */
  private async dropMissing(): Promise<void> {
    const listed = new Set(this.deps.providers().map((provider) => provider.id))
    const missing = new Set(
      this.deps.allBound().filter((id) => !listed.has(id) && pluginProvider(id) === null),
    )
    if (missing.size === 0) this.deps.trustList()
    if (!this.deps.listComplete()) return
    for (const id of missing) await this.deps.unbind(id)
  }
}
