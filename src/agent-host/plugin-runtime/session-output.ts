// What the agents write and their tools print, as plugins that read along get it: gathered for each
// plugin and session and sent a few times a second, so a fast reply costs a plugin a few messages
// and not one for each word. A plugin that is slow to take them gets more at once, not more of them.

import { TOOL_OUTPUT_LIMIT, type Patch, type ThreadEntry } from '@shared/thread'
import { toolOutputText } from './tool-text'

/** The most one chunk holds; of more, its end is kept. */
export const OUTPUT_CHUNK_CHARS = TOOL_OUTPUT_LIMIT
/** The most one event holds, well under what may cross to a plugin at once. */
export const OUTPUT_EVENT_CHARS = 4 * OUTPUT_CHUNK_CHARS
const EVERY_MS = 250

export interface PluginOutputChunk {
  /** The entry of the conversation it belongs to. */
  entry: string
  kind: 'reply' | 'thinking' | 'tool'
  text: string
  /** `text` stands in place of all that was sent of the entry before. */
  replace?: true
  /** The start of `text` was left out. */
  cut?: true
}

export interface PluginOutputSession {
  id: string
  origin: string
}

export interface SessionOutputDeps {
  /** The plugins that hear of output now. */
  listeners(): readonly { id: string }[]
  /** Sends one event to a plugin; settled once the plugin has it, and it never rejects. */
  send(
    pluginId: string,
    payload: { sessionId: string; origin: string; chunks: PluginOutputChunk[] },
  ): Promise<void>
}

interface Buffer {
  pluginId: string
  session: PluginOutputSession
  chunks: Map<string, PluginOutputChunk>
  timer: ReturnType<typeof setTimeout> | null
  sending: boolean
}

const KINDS: Partial<Record<ThreadEntry['kind'], PluginOutputChunk['kind']>> = {
  agent: 'reply',
  thought: 'thinking',
  tool: 'tool',
}

/** What a patch adds to the text of a reply, a thought or a tool's output; null for any other. */
function textOf(
  patch: Patch,
  byId: Readonly<Record<string, ThreadEntry>>,
): PluginOutputChunk | null {
  if (patch.op === 'entry.appendText' || patch.op === 'entry.appendOutput') {
    const kind = KINDS[byId[patch.id]?.kind ?? 'user']
    return kind && patch.text !== '' ? { entry: patch.id, kind, text: patch.text } : null
  }
  if (patch.op === 'entry.add') {
    const { entry } = patch
    if (entry.kind === 'agent' || entry.kind === 'thought') {
      return entry.markdown === ''
        ? null
        : { entry: entry.id, kind: KINDS[entry.kind]!, text: entry.markdown }
    }
    if (entry.kind !== 'tool') return null
    const text = toolOutputText(entry.content)
    return text === '' ? null : { entry: entry.id, kind: 'tool', text }
  }
  if (patch.op !== 'entry.update') return null
  const { changes } = patch
  const entry = byId[patch.id]
  if ((entry?.kind === 'agent' || entry?.kind === 'thought') && 'markdown' in changes) {
    return { entry: entry.id, kind: KINDS[entry.kind]!, text: entry.markdown, replace: true }
  }
  if (entry?.kind === 'tool' && 'content' in changes) {
    return { entry: entry.id, kind: 'tool', text: toolOutputText(entry.content), replace: true }
  }
  return null
}

function add(chunks: Map<string, PluginOutputChunk>, next: PluginOutputChunk): void {
  const chunk = chunks.get(next.entry)
  if (!chunk || next.replace) {
    chunks.set(next.entry, { ...next })
    return
  }
  chunk.text += next.text
  // Cut only now and then, since each cut copies what it keeps.
  if (chunk.text.length > 2 * OUTPUT_CHUNK_CHARS) cut(chunk)
}

function cut(chunk: PluginOutputChunk): void {
  if (chunk.text.length <= OUTPUT_CHUNK_CHARS) return
  let from = chunk.text.length - OUTPUT_CHUNK_CHARS
  // Never between the two halves of one character.
  const code = chunk.text.charCodeAt(from)
  if (code >= 0xdc00 && code <= 0xdfff) from++
  chunk.text = chunk.text.slice(from)
  chunk.cut = true
}

export class SessionOutput {
  private readonly buffers = new Map<string, Buffer>()

  constructor(private readonly deps: SessionOutputDeps) {}

  /** Takes a patch the thread took; `byId` holds its entries with the patch in them. */
  patched(
    session: PluginOutputSession,
    patch: Patch,
    byId: Readonly<Record<string, ThreadEntry>>,
  ): void {
    const chunk = textOf(patch, byId)
    if (!chunk) return
    for (const { id: pluginId } of this.deps.listeners()) {
      const key = `${pluginId} ${session.id}`
      let buffer = this.buffers.get(key)
      if (!buffer) {
        buffer = { pluginId, session, chunks: new Map(), timer: null, sending: false }
        this.buffers.set(key, buffer)
      }
      add(buffer.chunks, chunk)
      this.arm(key, buffer)
    }
  }

  /** Sends what is gathered of a session at once, so nothing said in a turn comes after its end. */
  flush(sessionId: string): void {
    for (const [key, buffer] of this.buffers) {
      if (buffer.session.id !== sessionId) continue
      while (buffer.chunks.size > 0) this.send(key, buffer)
    }
  }

  removed(sessionId: string): void {
    for (const [key, buffer] of [...this.buffers]) {
      if (buffer.session.id !== sessionId) continue
      if (buffer.timer) clearTimeout(buffer.timer)
      buffer.chunks.clear()
      this.buffers.delete(key)
    }
  }

  private arm(key: string, buffer: Buffer): void {
    if (buffer.timer || buffer.sending || buffer.chunks.size === 0) return
    buffer.timer = setTimeout(() => {
      buffer.timer = null
      this.send(key, buffer)
    }, EVERY_MS)
  }

  private send(key: string, buffer: Buffer): void {
    if (buffer.timer) clearTimeout(buffer.timer)
    buffer.timer = null
    if (!this.deps.listeners().some(({ id }) => id === buffer.pluginId)) {
      buffer.chunks.clear()
      this.buffers.delete(key)
      return
    }
    const chunks: PluginOutputChunk[] = []
    let room = OUTPUT_EVENT_CHARS
    for (const [entry, chunk] of buffer.chunks) {
      cut(chunk)
      if (chunk.text.length > room) break
      room -= chunk.text.length
      chunks.push(chunk)
      buffer.chunks.delete(entry)
    }
    const { id, origin } = buffer.session
    buffer.sending = true
    void this.deps.send(buffer.pluginId, { sessionId: id, origin, chunks }).then(() => {
      buffer.sending = false
      if (buffer.chunks.size > 0) this.arm(key, buffer)
      else if (this.buffers.get(key) === buffer && !buffer.timer) this.buffers.delete(key)
    })
  }
}
