// The recalls of malicious plugins as the native host applies them: which one names a component, and
// what its entry in the registry keeps of it. A native plugin is named by its id, with a range of
// versions, or by the SHA-256 of its program among the fingerprints.

import type { MarketCall, MarketCallAnswer, MarketRecalls } from '@shared/market-publish'
import {
  recallText,
  type PluginRecallList,
  type PluginRecallNotice,
  type PluginRecallState,
} from '@shared/plugin-recalls'
import {
  acceptedRecallsOf,
  heldRecallOf,
  openRecall,
  recallNotice,
  recallsOf,
  type HeldRecall,
  type RecallSubject,
} from '../../agent-host/plugins/recall-match'
import { emptyRecallsFile, PluginRecalls } from '../../agent-host/plugins/recalls'
import type { LogFn } from '../../agent-host/storage'
import { locale, t } from '../i18n'
import { NativePluginError } from './manifest'

/** What a component's registry entry keeps of recalls. */
export interface NativeRecallFields {
  recall?: HeldRecall
  /** The recalls the user turned it on in spite of, by id. */
  recallsAccepted?: string[]
}

interface NativeProgram {
  version: string | null
  sha256: string | null
}

interface NativeEntry extends NativeProgram, NativeRecallFields {
  enabled: boolean
}

export function nativeRecallFields(value: object): NativeRecallFields {
  const { recall, recallsAccepted } = value as Record<string, unknown>
  const held = heldRecallOf(recall)
  const accepted = acceptedRecallsOf(recallsAccepted)
  return {
    ...(held ? { recall: held } : {}),
    ...(accepted.length > 0 ? { recallsAccepted: accepted } : {}),
  }
}

export class NativeRecalls {
  private list: PluginRecallList | null = null

  /** `ask` reads the latest list, or gives the last one after a moment. */
  constructor(private readonly ask?: () => Promise<PluginRecallList | null>) {}

  take(list: PluginRecallList): void {
    this.list = list
  }

  /** Refuses a program that a recall names, unless the user said yes to that recall. */
  async refuse(
    id: string,
    program: NativeProgram,
    accepted: readonly string[] = [],
  ): Promise<void> {
    await this.fresh()
    const recall = openRecall(this.list, subject(id, program), accepted)
    if (recall) throw refusal(recall)
  }

  /** Before a component is turned on: keeps the user's yes, or refuses it while a recall stands. */
  async agree(id: string, entry: NativeEntry, acceptRecall?: string): Promise<void> {
    await this.fresh()
    if (acceptRecall && this.open(id, entry)?.id === acceptRecall) {
      entry.recallsAccepted = [...(entry.recallsAccepted ?? []), acceptRecall]
    }
    const recall = this.open(id, entry)
    if (recall) throw refusal(recall)
    delete entry.recall
  }

  /** Notes on an entry what the recalls say of it, and how it is to be turned; null for no change. */
  settle(id: string, entry: NativeEntry): 'on' | 'off' | 'kept' | null {
    if (!this.list) return null
    const recall = this.open(id, entry)
    const held = entry.recall
    if (!recall) {
      if (!held) return null
      delete entry.recall
      return held.wasEnabled ? 'on' : 'kept'
    }
    entry.recall = { ...recall, wasEnabled: held?.wasEnabled ?? entry.enabled }
    if (entry.enabled) return 'off'
    return JSON.stringify(entry.recall) === JSON.stringify(held) ? null : 'kept'
  }

  /** The recall on a component as clients show it; one that is not installed is refused by it. */
  view(id: string, program: NativeProgram, fields: NativeRecallFields): PluginRecallState | null {
    if (fields.recall) return { ...recallNotice(fields.recall), stopped: true }
    const named = subject(id, program)
    const accepted = fields.recallsAccepted ?? []
    const open = openRecall(this.list, named, accepted)
    if (open) return { ...recallNotice(open), stopped: true }
    const known = accepted.length > 0 ? recallsOf(this.list, named)[0] : undefined
    return known ? { ...recallNotice(known), stopped: false } : null
  }

  private async fresh(): Promise<void> {
    const list = await this.ask?.()
    if (list) this.list = list
  }

  private open(id: string, entry: NativeEntry): PluginRecallNotice | null {
    const accepted = entry.recallsAccepted ?? []
    if (!this.list) {
      return entry.recall && !accepted.includes(entry.recall.id) ? recallNotice(entry.recall) : null
    }
    const recall = openRecall(this.list, subject(id, entry), accepted)
    return recall && recallNotice(recall)
  }
}

function subject(id: string, { version, sha256 }: NativeProgram): RecallSubject {
  return { listingId: id, version, repository: null, fingerprint: sha256?.toLowerCase() ?? null }
}

function refusal(recall: PluginRecallNotice): NativePluginError {
  return new NativePluginError(
    'untrusted',
    t('nativePlugins.recalled', { reason: recallText(recall.reason, locale()) }),
  )
}

/**
 * Reads the recalls for a turn-on or an install in this process. The agent host keeps the list on
 * disk and sends it here; this one only asks for what is newer.
 */
export function recallReader(deps: {
  call: (call: MarketCall) => Promise<MarketCallAnswer>
  allowed: () => boolean
  log: LogFn
}): () => Promise<PluginRecallList | null> {
  const recalls = new PluginRecalls({
    file: {
      load: () => Promise.resolve(emptyRecallsFile()),
      save: () => {},
      flush: () => Promise.resolve(),
    },
    fetch: async (etag) => {
      const answer = await deps.call({ kind: 'recalls', etag })
      if ('error' in answer) throw new Error(answer.error.message)
      return answer.result as MarketRecalls
    },
    allowed: deps.allowed,
    apply: () => {},
    log: deps.log,
  })
  return async () => {
    await recalls.fresh()
    return recalls.list()
  }
}
