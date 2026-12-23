// The edits the user has open viewers hold, in no version yet. A viewer's window says when it has
// some; before the latest version is taken, each of those windows is asked to save and waited for,
// a few seconds at most. A window is known by the id it gives itself, since the windows of one
// computer share its connection to another.

import {
  EDITS_WAIT_MS,
  type EditsState,
  type EditsUnsaved,
  type SavedFirst,
} from '@shared/artifact-edits'
import type { ArtifactStore } from './store'

/** How long a window that went away, or never answers, is still counted as holding edits. */
const SILENT_MS = 60_000
/** The most windows counted for one artifact. */
const MAX_CLIENTS = 64

interface Holder {
  portId: string
  /** The window went away with edits, so it cannot be asked. */
  left: boolean
  /** Since when it does not answer, or is gone; null while it does. */
  silentSince: number | null
}

export interface ViewerEditsDeps {
  /** Asks the window `client` on the port to save the artifact's edits. */
  ask(portId: string, request: { id: string; client: string; ask: number }): void
  now: () => number
  waitMs?: number
}

export class ViewerEdits {
  /** The windows holding edits, by artifact, then by window. */
  private readonly holders = new Map<string, Map<string, Holder>>()
  /** The saves asked for and not answered, by artifact, window and ask. */
  private readonly asked = new Map<string, (unsaved: EditsUnsaved | null) => void>()
  private asks = 0

  constructor(private readonly deps: ViewerEditsDeps) {}

  /** What a window says of its edits; `ask` is the request it answers. */
  report(id: string, portId: string, client: string, state: EditsState, ask?: number): void {
    const holders = this.holders.get(id)
    if (state === 'saved') this.forget(id, client)
    else if (holders?.has(client) || (holders?.size ?? 0) < MAX_CLIENTS) {
      const left = state === 'left'
      const holder = { portId, left, silentSince: left ? this.deps.now() : null }
      if (holders) holders.set(client, holder)
      else this.holders.set(id, new Map([[client, holder]]))
    }
    if (ask === undefined) return
    this.asked.get(`${id}\0${client}\0${ask}`)?.(state === 'saved' ? null : 'failed')
  }

  /** Whether a window holds edits that are in no version, as far as is known. */
  has(id: string): boolean {
    this.expire(id)
    return this.holders.has(id)
  }

  /** The user's save landed: a window that went away was saving as it did. */
  versioned(id: string): void {
    for (const [client, holder] of [...(this.holders.get(id) ?? [])]) {
      if (!holder.left) continue
      this.forget(id, client)
      for (const [key, answer] of [...this.asked]) {
        if (key.startsWith(`${id}\0${client}\0`)) answer(null)
      }
    }
  }

  /** Has every window holding edits save them; null once all have, or why some are not saved. */
  async settle(id: string): Promise<EditsUnsaved | null> {
    this.expire(id)
    const ask = ++this.asks
    const answers = await Promise.all(
      [...(this.holders.get(id) ?? [])].map(([client, holder]) =>
        this.settleOne(id, client, holder, ask),
      ),
    )
    return answers.includes('failed')
      ? 'failed'
      : answers.includes('no_answer')
        ? 'no_answer'
        : null
  }

  portClosed(portId: string): void {
    for (const holders of this.holders.values()) {
      for (const holder of holders.values()) {
        if (holder.portId !== portId || holder.left) continue
        holder.left = true
        holder.silentSince ??= this.deps.now()
      }
    }
  }

  private async settleOne(
    id: string,
    client: string,
    holder: Holder,
    ask: number,
  ): Promise<EditsUnsaved | null> {
    const key = `${id}\0${client}\0${ask}`
    const answer = await new Promise<EditsUnsaved | null>((resolve) => {
      const timer = setTimeout(() => resolve('no_answer'), this.deps.waitMs ?? EDITS_WAIT_MS)
      this.asked.set(key, (unsaved) => {
        clearTimeout(timer)
        resolve(unsaved)
      })
      if (!holder.left) this.deps.ask(holder.portId, { id, client, ask })
    })
    this.asked.delete(key)
    if (answer !== 'no_answer') return answer
    const now = this.holders.get(id)?.get(client)
    // Told once, a window that is gone holds nothing any more: trying again takes what there is.
    if (now?.left) this.forget(id, client)
    else if (now) now.silentSince ??= this.deps.now()
    return answer
  }

  private expire(id: string): void {
    for (const [client, { silentSince }] of [...(this.holders.get(id) ?? [])]) {
      if (silentSince !== null && this.deps.now() - silentSince >= SILENT_MS) {
        this.forget(id, client)
      }
    }
  }

  private forget(id: string, client: string): void {
    const holders = this.holders.get(id)
    if (holders?.delete(client) && holders.size === 0) this.holders.delete(id)
  }
}

/**
 * The latest version with everything the user changed: the edits open viewers hold, then a canvas's
 * own operations. The one step before anything takes the latest version out of Kettu.
 */
export async function saveFirst(store: ArtifactStore, id: string): Promise<SavedFirst> {
  await store.reaches(id)
  const edits = await store.edits.settle(id)
  const { version, unsaved } = await store.canvases.save(id)
  return { version, unsaved: edits ?? unsaved }
}
