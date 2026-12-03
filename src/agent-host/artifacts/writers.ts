// Agents' artifact writes in flight, as the viewers of each artifact see them: a streamed call's
// place and text as its arguments arrive, and a whole call's place from when it reaches Kettu.

import type { ArtifactWriting } from '@shared/artifacts'
import { CANVAS_FILE, parseCanvasDoc } from '@shared/canvas-doc'
import type { LogFn } from '../storage'
import type { ArtifactStore, SessionTurn } from './store'
import { partialJson, placeName, type WriteBase, writePlace, writeTarget } from './writing'

/** How often a streamed call's arguments are read again at most while they arrive. */
const PARSE_EVERY_MS = 60
/** The most of a write's text the viewers get, its end, so a long file does not flood them. */
const TEXT_SENT = 20_000
/** A file larger than this is not read to find a place in it. */
const PLACE_FILE_BYTES = 2 * 1024 * 1024

interface Streamed {
  sessionId: string
  json: string
  timer: ReturnType<typeof setTimeout> | null
  done: boolean
}

interface Base {
  base: WriteBase
  /** Reads a file into `base`, once. */
  read(path: string): Promise<void>
}

export interface ArtifactWritersDeps {
  store: ArtifactStore
  turn(sessionId: string): SessionTurn | undefined
  log: LogFn
}

function clipped(text: string | null): string | null {
  return text !== null && text.length > TEXT_SENT ? text.slice(-TEXT_SENT) : text
}

export class ArtifactWriters {
  private readonly streams = new Map<string, Streamed>()
  private calls = 0
  /** Calls that ended lately, whose late reads place nothing. */
  private readonly ended = new Set<string>()
  /** The newest read of each call, so an older one that finishes later places nothing. */
  private readonly reads = new Map<string, number>()
  private read = 0
  /** The version each call's places are told against, read once per call. */
  private readonly callBases = new Map<string, Promise<Base | null>>()

  constructor(private readonly deps: ArtifactWritersDeps) {}

  /**
   * More of a streamed call's arguments: `json` is all of them that arrived so far. `done` once
   * they are whole; `failed` when the call was refused or failed, which takes its place away.
   */
  streamed(
    sessionId: string,
    call: string,
    tool: string,
    json: string,
    phase: 'delta' | 'done' | 'failed',
  ): void {
    if (phase === 'failed') {
      const stream = this.streams.get(call)
      if (stream?.timer) clearTimeout(stream.timer)
      this.streams.delete(call)
      this.callBases.delete(call)
      this.reads.delete(call)
      this.end(call)
      const id = writeTarget(tool, partialJson(json).value)?.id
      const turn = this.deps.turn(sessionId)
      if (id && turn) this.deps.store.setWriting(id, turn, call, null)
      return
    }
    let stream = this.streams.get(call)
    if (!stream) {
      stream = { sessionId, json, timer: null, done: false }
      this.streams.set(call, stream)
    }
    stream.json = json
    stream.done = phase === 'done'
    if (stream.done) {
      if (stream.timer) clearTimeout(stream.timer)
      this.streams.delete(call)
      void this.place(sessionId, call, tool, json, true).finally(() => this.forget(call))
      return
    }
    if (stream.timer) return
    void this.place(sessionId, call, tool, json, true)
    stream.timer = setTimeout(() => {
      const now = this.streams.get(call)
      if (!now) return
      now.timer = null
      void this.place(sessionId, call, tool, now.json, true)
    }, PARSE_EVERY_MS)
    stream.timer.unref?.()
  }

  /**
   * A whole write call that reached Kettu's service, for an agent that does not stream its
   * arguments: its place shows until the write lands, and goes when `settle(false)` says it failed.
   * A call whose arguments streamed already has its place.
   */
  called(sessionId: string, tool: string, input: unknown): (ok: boolean) => void {
    const target = writeTarget(tool, input as never)
    const turn = this.deps.turn(sessionId)
    if (!target || !turn) return () => {}
    const streamed = this.deps.store.liveWriting(target.id, sessionId)
    const call = streamed?.call ?? `call-${++this.calls}`
    if (!streamed) {
      void this.place(sessionId, call, tool, input, false).finally(() => this.forget(call))
    }
    return (ok) => {
      this.end(call)
      if (!ok) this.deps.store.setWriting(target.id, turn, call, null)
    }
  }

  private async place(
    sessionId: string,
    call: string,
    tool: string,
    input: string | unknown,
    streamed: boolean,
  ): Promise<void> {
    const parsed =
      typeof input === 'string' && streamed
        ? partialJson(input)
        : { value: input as never, open: null }
    const target = writeTarget(tool, parsed.value, parsed.open)
    const turn = this.deps.turn(sessionId)
    if (!target || !turn) return
    const n = ++this.read
    this.reads.set(call, n)
    try {
      let based = this.callBases.get(call)
      if (!based) {
        based = this.base(target.id)
        this.callBases.set(call, based)
      }
      const loaded = await based
      if (!loaded) return
      const probe = writePlace(loaded.base, target)
      await loaded.read(probe.path)
      const { place, path } = writePlace(loaded.base, target)
      if (this.ended.has(call) || this.reads.get(call) !== n) return
      const writing: ArtifactWriting = {
        call,
        place,
        path,
        text: streamed ? clipped(target.text) : null,
        replacing: streamed ? clipped(target.replacing) : null,
        live: true,
        name: placeName(loaded.base, place, path),
      }
      this.deps.store.setWriting(target.id, turn, call, writing)
    } catch (error) {
      this.deps.log('warn', `Could not tell where a write of ${target.id} lands: ${String(error)}`)
    }
  }

  private end(call: string): void {
    this.ended.add(call)
    if (this.ended.size > 100) this.ended.delete(this.ended.values().next().value!)
  }

  private forget(call: string): void {
    this.callBases.delete(call)
    this.reads.delete(call)
  }

  /** The latest version of an artifact as a write starts from it; null when it cannot be read. */
  private async base(id: string): Promise<Base | null> {
    const { store } = this.deps
    const found = await store.get(id).catch(() => null)
    if (!found) return null
    const texts = new Map<string, string | null>()
    const text = async (path: string): Promise<string | null> => {
      const file = found.files.find((f) => f.path === path)
      if (!file || file.size > PLACE_FILE_BYTES) return null
      return (await store.bytes(found, file)).toString('utf8')
    }
    let canvas = null
    if (!found.type && found.files.some((f) => f.path === CANVAS_FILE)) {
      try {
        const json = await text(CANVAS_FILE)
        canvas = json === null ? null : parseCanvasDoc(json)
      } catch {
        canvas = null
      }
    }
    return {
      base: { type: found.type?.name ?? null, canvas, text: (path) => texts.get(path) ?? null },
      read: async (path) => {
        if (texts.has(path)) return
        texts.set(path, await text(path).catch(() => null))
      },
    }
  }
}
