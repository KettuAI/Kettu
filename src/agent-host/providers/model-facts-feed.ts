// Keeps public model data fresh between releases. It reads models.dev's list once a day, and sooner
// when a provider offers a model the data does not know yet. The whole list is read, so the request
// says nothing about the user's providers or models, and without a provider nothing is asked. The
// snapshot of this version stands in until an answer came.

import { readFile } from 'node:fs/promises'
import type { Fetch } from '../proxy-fetch'
import { readLimited } from '../registry'
import { adoptModelData, BUNDLED_MODEL_DATA, isKnownModel } from './model-facts'
import { freshModelData, readModelData, type PublicModelData } from './public-model-data'

export const MODELS_DEV_URL = 'https://models.dev/api.json'

/** The list is about 8 MB, and far smaller on the way. */
const MAX_BYTES = 40 * 1024 * 1024
const TIMEOUT_MS = 30_000
const HOUR_MS = 60 * 60_000
const FRESH_MS = 24 * HOUR_MS
const FIRST_CHECK_MS = 60_000
/** Counted up when the cut changes, so that data an earlier version kept is read anew. */
const CUT = 1

interface KeptModelData {
  cut: number
  readAt: number
  etag: string | null
  data: PublicModelData
}

export interface ModelFactsFeedDeps {
  file: string
  fetch: Fetch
  userAgent?: string
  now: () => number
  log: (level: 'info' | 'warn', message: string) => void
  /** Whether there is a provider whose models it is for. */
  wanted: () => boolean
  save: (file: string, kept: KeptModelData) => Promise<void>
  /** Told once new data is in use. */
  changed: () => Promise<void>
}

export class ModelFactsFeed {
  private kept: KeptModelData | null = null
  private askedAt = 0
  /** Names the data did not know, each of which asks for a newer list once. */
  private readonly missed = new Set<string>()
  private asksSooner = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private reading: Promise<void> | null = null
  private started = false
  private stopped = false

  constructor(private readonly deps: ModelFactsFeedDeps) {}

  /** Takes up what was read last, unless this version was released with something newer. */
  async load(): Promise<void> {
    try {
      const kept = JSON.parse(await readFile(this.deps.file, 'utf8')) as Partial<KeptModelData>
      const data = readModelData(kept.data)
      if (kept.cut !== CUT || !data || data.asOf < BUNDLED_MODEL_DATA.asOf) return
      this.kept = {
        cut: CUT,
        readAt: typeof kept.readAt === 'number' ? kept.readAt : 0,
        etag: typeof kept.etag === 'string' ? kept.etag : null,
        data,
      }
      adoptModelData(data)
    } catch {
      // Nothing was read yet, or the file is damaged: the snapshot is used.
    }
  }

  /** Looks once an hour whether a new list is due, first a minute after start. */
  start(delayMs = FIRST_CHECK_MS): void {
    if (this.stopped || this.timer) return
    this.started = true
    this.timer = setTimeout(() => {
      this.timer = null
      void this.check().then(() => this.start(HOUR_MS))
    }, delayMs)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** A provider that had `before` offers `models`: a new one the data lacks asks for a newer list. */
  offered(models: readonly { id: string }[], before: readonly { id: string }[] = []): void {
    const had = new Set(before.map((model) => model.id))
    const unknown = models.filter(({ id }) => {
      return !had.has(id) && !this.missed.has(id) && !isKnownModel(id)
    })
    if (unknown.length === 0) return
    for (const { id } of unknown) this.missed.add(id)
    this.asksSooner = true
    if (this.started) void this.check()
  }

  /** Reads the list when it is due, at most once an hour however that went. */
  check(): Promise<void> {
    if (this.reading) return this.reading
    const now = this.deps.now()
    const since = (at: number): number => (at > now ? Infinity : now - at)
    const age = since(this.kept?.readAt ?? 0)
    const due = age >= FRESH_MS || (this.asksSooner && age >= HOUR_MS)
    if (this.stopped || !due || since(this.askedAt) < HOUR_MS || !this.deps.wanted()) {
      return Promise.resolve()
    }
    this.askedAt = now
    this.asksSooner = false
    this.reading = this.read(now)
      .catch((error: unknown) => {
        this.deps.log('warn', `Could not refresh model data: ${(error as Error).message}`)
      })
      .finally(() => {
        this.reading = null
      })
    return this.reading
  }

  private async read(now: number): Promise<void> {
    const { kept } = this
    const response = await this.deps.fetch(MODELS_DEV_URL, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'error',
      headers: {
        ...(this.deps.userAgent ? { 'User-Agent': this.deps.userAgent } : {}),
        ...(kept?.etag ? { 'If-None-Match': kept.etag } : {}),
      },
    })
    if (response.status === 304 && kept) {
      await this.keep({ ...kept, readAt: now })
      return
    }
    if (!response.ok) {
      void response.body?.cancel()
      throw new Error(`models.dev answered ${response.status}`)
    }
    const text = await readLimited(response, MAX_BYTES)
    const asOf = new Date(now).toISOString().slice(0, 10)
    const data = text === null ? null : freshModelData(BUNDLED_MODEL_DATA, JSON.parse(text), asOf)
    if (!data) throw new Error('models.dev sent something other than its list')
    if (this.stopped) return
    await this.keep({ cut: CUT, readAt: now, etag: response.headers.get('etag'), data })
    adoptModelData(data)
    await this.deps.changed()
  }

  private async keep(kept: KeptModelData): Promise<void> {
    this.kept = kept
    await this.deps.save(this.deps.file, kept)
  }
}
