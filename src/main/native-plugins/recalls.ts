// The recalls of malicious plugins as the native host applies them: which one names a component, and
// what its entry in the registry keeps of it. A native plugin is named by its id, with a range of
// versions, or by the SHA-256 of its program among the fingerprints.

import { readFile } from 'node:fs/promises'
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
import {
  emptyRecallsFile,
  parseRecallsFile,
  PluginRecalls,
  recallsPath,
} from '../../agent-host/plugins/recalls'
import type { LogFn } from '../../agent-host/storage'
import { locale, t } from '../i18n'
import { NativePluginError } from './manifest'

/**
 * How long one attempt to stop a component may take. Its program is asked to quit and killed a
 * second later; the rest is for the clean-up after it, as long as the agent host waits for a
 * plugin's program to be gone.
 */
export const STOP_WAIT_MS = 5_000

/** Runs an attempt to stop a component, and fails once it takes longer than `STOP_WAIT_MS`. */
export async function stopInTime(stop: () => Promise<void> | void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`it did not stop within ${STOP_WAIT_MS / 1_000} seconds`)),
      STOP_WAIT_MS,
    )
  })
  try {
    await Promise.race([stop(), late])
  } finally {
    clearTimeout(timer)
  }
}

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

/** What a recall changes of an entry; the entry itself has it only once it is saved. */
export type NativeRecallPatch = NativeRecallFields & { enabled?: boolean }

/** What the component host does for a recall. */
export interface NativeRecallSteps {
  /** Runs `settle` alone with the component's files and entry. */
  locked<T>(settle: () => Promise<T>): Promise<T>
  /** The entry as it is by now; null for a component that is not installed or is being removed. */
  entry(): NativeEntry | null
  /** Saves the entry with the patch, and gives the entry the patch once that worked. */
  save(patch: NativeRecallPatch): Promise<void>
  stop(): Promise<void>
  /** Starts the component if its entry still says so. */
  start(): Promise<void>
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

  /** The components a recall could not stop, or start again: the next list tries once more. */
  private readonly unfinished = new Map<string, 'on' | 'off'>()

  /** `ask` reads the latest list, or gives the last one after a moment. */
  constructor(
    private readonly log: LogFn,
    private readonly ask?: () => Promise<PluginRecallList | null>,
  ) {}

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

  /**
   * What turning a component on changes of its entry: it keeps the user's yes and lets go of the
   * recall. Throws while a recall stands. Ask for a `fresh` list first.
   */
  agree(id: string, entry: NativeEntry, acceptRecall?: string): NativeRecallPatch {
    const accepted = entry.recallsAccepted ?? []
    const yes = acceptRecall !== undefined && this.open(id, entry)?.id === acceptRecall
    const recallsAccepted = yes ? [...new Set([...accepted, acceptRecall])] : accepted
    const recall = this.open(id, { ...entry, recallsAccepted })
    if (recall) throw refusal(recall)
    return { recall: undefined, ...(yes ? { recallsAccepted } : {}) }
  }

  /** Whether a recall keeps a component off, also while its entry could not be saved yet. */
  stops(id: string, entry: NativeEntry): boolean {
    return this.open(id, entry) !== null
  }

  /** The user turned the component off, and it did stop. */
  stopped(id: string): void {
    this.unfinished.delete(id)
  }

  /**
   * Stops a component a recall names, or turns it back to what it was once none does; whether there
   * was anything to do. Never throws: what fails is tried again with the next list. `started` says
   * the component was just started, maybe past a recall that came meanwhile.
   */
  async apply(id: string, steps: NativeRecallSteps, started = false): Promise<boolean> {
    const step = await steps.locked(async () => {
      const entry = steps.entry()
      return entry && this.settle(id, entry, steps, started)
    })
    // Not in the lock: a start that hangs must not keep the next recall from stopping it.
    if (step === 'on') {
      const done = await this.attempt(id, 'start it again', () => steps.start())
      if (done) this.unfinished.delete(id)
      else this.unfinished.set(id, 'on')
    }
    return step !== null
  }

  private async settle(
    id: string,
    entry: NativeEntry,
    steps: NativeRecallSteps,
    started: boolean,
  ): Promise<'on' | 'off' | 'kept' | null> {
    if (!this.list) return null
    const change = this.change(id, entry, started)
    if (!change) {
      this.unfinished.delete(id)
      return null
    }
    const { step, patch } = change
    this.log('warn', `Recall of the native plugin ${id}: ${patch.recall?.id ?? 'withdrawn'}`)
    // The program goes first, whatever becomes of the entry.
    if (step === 'off') {
      if (await this.attempt(id, 'stop it', () => steps.stop())) this.unfinished.delete(id)
      else this.unfinished.set(id, 'off')
    }
    const saved = await this.attempt(id, 'save it', () => steps.save(patch))
    return step === 'on' && !saved ? 'kept' : step
  }

  /** What the recalls change of an entry, and how the component is to be turned; null for nothing. */
  private change(
    id: string,
    entry: NativeEntry,
    started: boolean,
  ): { step: 'on' | 'off' | 'kept'; patch: NativeRecallPatch } | null {
    const recall = this.open(id, entry)
    const held = entry.recall
    const unfinished = this.unfinished.get(id)
    if (!recall) {
      if (held?.wasEnabled) return { step: 'on', patch: { recall: undefined, enabled: true } }
      if (held) return { step: 'kept', patch: { recall: undefined } }
      const again = unfinished === 'on' && entry.enabled && !started
      return again ? { step: 'on', patch: {} } : null
    }
    const next = { ...recall, wasEnabled: held?.wasEnabled ?? entry.enabled }
    // One that is off may still have a program its owner runs, so a new recall stops it as well.
    if (entry.enabled || started || unfinished === 'off' || held?.id !== recall.id) {
      return { step: 'off', patch: { recall: next, enabled: false } }
    }
    const same = JSON.stringify(next) === JSON.stringify(held)
    return same ? null : { step: 'kept', patch: { recall: next } }
  }

  private async attempt(id: string, what: string, run: () => Promise<void>): Promise<boolean> {
    try {
      await run()
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.log('error', `Recall of the native plugin ${id}: could not ${what}: ${message}`)
      return false
    }
  }

  /** The recall on a component as clients show it; one that is not installed is refused by it. */
  view(
    id: string,
    program: NativeProgram,
    fields: NativeRecallFields & { enabled?: boolean },
  ): PluginRecallState | null {
    const failed = this.unfinished.get(id) === 'off' ? { stopFailed: true } : {}
    if (fields.recall) {
      return {
        ...recallNotice(fields.recall),
        stopped: true,
        wasEnabled: fields.recall.wasEnabled,
        ...failed,
      }
    }
    const named = subject(id, program)
    const accepted = fields.recallsAccepted ?? []
    const open = openRecall(this.list, named, accepted)
    if (open) {
      return {
        ...recallNotice(open),
        stopped: true,
        ...(fields.enabled !== undefined ? { wasEnabled: fields.enabled } : {}),
        ...failed,
      }
    }
    const known = accepted.length > 0 ? recallsOf(this.list, named)[0] : undefined
    return known ? { ...recallNotice(known), stopped: false } : null
  }

  /** Has the latest list asked for, and waits a moment for it. */
  async fresh(): Promise<void> {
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
 * The list the agent host kept on disk, for the start of this process. Only read: that host moves a
 * broken file aside. Null without a list that reads, when what each entry keeps decides.
 */
export async function keptRecalls(
  userDataPath: string,
  log: LogFn,
): Promise<PluginRecallList | null> {
  try {
    const data = JSON.parse(await readFile(recallsPath(userDataPath), 'utf8')) as unknown
    const { version } = data as { version?: unknown }
    return version === 1 ? parseRecallsFile(data as Record<string, unknown>).list : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log('warn', `Could not read the kept recalls: ${(error as Error).message}`)
    }
    return null
  }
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
