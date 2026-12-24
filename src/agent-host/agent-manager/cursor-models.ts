// Cursor's model list as its CLI gives it. Cursor cannot delete a session, so none is ever opened to
// read its models: before the user's first session the CLI's list stands in, and once a session gave
// its options that list only tells which models they lack.

import type { ConfigOption } from '@shared/thread'
import { cursorModelsConfigOption, type CursorCliModel } from '../acp/cursor-config'
import type { AgentSessionHooks } from './deps'
import type { ModelLists } from './model-lists'
import type { Slot } from './slot'

/** What it needs of the agent manager. */
export interface CursorModelsHost {
  readonly lists: ModelLists
  readonly reportsDir: string
  hooks(): AgentSessionHooks
  /** Asks the CLI; null when it gave no list, and rejects with the reason when `strict`. */
  list(
    slot: Slot,
    log: (message: string) => void,
    options: { strict: boolean },
  ): Promise<CursorCliModel[] | null>
}

export class CursorModels {
  /** When the CLI's list was last held against a session's options. */
  private readonly comparedAt = new WeakMap<Slot, number>()

  constructor(private readonly host: CursorModelsHost) {}

  /** Whether a session gave the kept options: the CLI names models and nothing else. */
  private fromSession(slot: Slot): boolean {
    const config = this.host.hooks().optionsMeta?.(slot.id)?.config
    return config?.some(({ category }) => category !== 'model') === true
  }

  /** Whether the CLI is to be asked: nothing is kept, or what is kept is old or of another program. */
  async due(slot: Slot): Promise<boolean> {
    if (this.host.hooks().optionsKnown(slot.id)) return (await this.host.lists.check(slot)).stale
    return !this.fromSession(slot) || Date.now() >= slot.modelListHeldUntil
  }

  /** Reads the CLI's list. The options it gives are returned, or null when a session's stay. */
  async read(
    slot: Slot,
    log: (message: string) => void,
    options: { strict: boolean },
  ): Promise<ConfigOption[] | null> {
    const check = await this.host.lists.check(slot)
    let models: CursorCliModel[] | null
    try {
      models = await this.host.list(slot, log, options)
    } catch (error) {
      this.host.lists.unread(slot, check)
      throw error
    }
    const option = models && cursorModelsConfigOption(models)
    if (!models || !option) {
      this.host.lists.unread(slot, check)
      return null
    }
    // Looked at only now, since the user may have opened a session meanwhile.
    if (this.fromSession(slot)) {
      this.host.hooks().modelsNamed?.(
        slot.id,
        models.map(({ id }) => id),
      )
      this.host.lists.compared(slot, check)
      this.comparedAt.set(slot, Date.now())
      return null
    }
    const { reportsDir } = this.host
    this.host.hooks().optionsSeen(slot.id, [option], reportsDir, undefined, undefined, {
      keepChoices: true,
    })
    this.host.lists.observed(slot, check)
    return [option]
  }

  /** Whether the CLI's list was held against a session's options at `time` or later. */
  comparedSince(slot: Slot, time: number): boolean {
    return (this.comparedAt.get(slot) ?? 0) >= time
  }
}
