// Cards an agent wrote for the user. Each waits under `<data>/reply-cards/waiting/<id>/`, beside
// the user's own, until they keep it or let it go; no other session draws it or is told of it.

import { readdir } from 'node:fs/promises'
import path from 'node:path'
import {
  CARD_FORMAT,
  CARD_MANIFEST,
  CARD_PAGE,
  CARD_SAMPLE,
  isCardId,
  OWN_CARDS,
  sampleBlock,
  validateCardFiles,
  type CardFileEntry,
  type CardOption,
  type CardProblem,
  type InstalledCard,
} from '@shared/market-cards'
import { HostError } from '../errors'
import { recoverFolders, removeFolder } from '../replace-folder'
import {
  pageOf,
  readCard,
  readCardFiles,
  writeCard,
  type CardOutcome,
  type ReplyCardStore,
} from './store'

const WAITING = 'waiting'
const FIRST_VERSION = '1.0.0'
/** One nobody kept or let go, as after its session was removed, is not kept for good. */
const WAITS_MS = 30 * 24 * 60 * 60_000

/** What an agent writes: what it leaves out stays as it is in a card that is there already. */
export interface CardDraft {
  id: string
  name?: string
  description?: string
  use?: string
  columns?: string[]
  options?: CardOption[]
  /** The inside of a `ui` block, or the whole of it. */
  sample?: string
  page?: string
}

export interface OwnCardText {
  manifest: string
  sample: string
  page: string
  folder: string
  kept: boolean
}

type Manifest = Record<string, unknown>

const text = (files: readonly CardFileEntry[], name: string): string | undefined => {
  const file = files.find((entry) => entry.path === name)
  return file && new TextDecoder().decode(file.bytes)
}

const written = (name: string, content: string): CardFileEntry => ({
  path: name,
  bytes: new TextEncoder().encode(content),
})

const manifestOf = (files: readonly CardFileEntry[]): Manifest =>
  JSON.parse(text(files, CARD_MANIFEST) ?? '{}') as Manifest

/** What an agent reads of a card before it draws it, which a new version may change. */
const asks = ({ use, columns, options }: Manifest): string =>
  JSON.stringify([use, columns, options ?? []])

/** The version after the kept one: a later second number when agents are told something else. */
function versionAfter(kept: Manifest | null, next: Manifest): string {
  if (!kept) return FIRST_VERSION
  const [major = 1, minor = 0, patch = 0] = String(kept.version).split(/[.-]/).map(Number)
  return asks(kept) === asks(next) ? `${major}.${minor}.${patch + 1}` : `${major}.${minor + 1}.0`
}

export class CardDrafts {
  private readonly root: string
  private loaded = false
  private loading: Promise<InstalledCard[]> | null = null
  private last: Promise<unknown> = Promise.resolve()
  private cached: InstalledCard[] = []

  constructor(
    private readonly cards: ReplyCardStore,
    private readonly changed: () => void,
  ) {
    this.root = path.join(cards.root, WAITING)
    void this.list().catch(() => {})
  }

  /** Whether the initial waiting-drafts scan has settled at least once. */
  isLoaded(): boolean {
    return this.loaded
  }

  /** Waiting draft cards belonging to `sessionId` currently loaded in memory. */
  waitingFor(sessionId: string): InstalledCard[] {
    return this.cached.filter((card) => card.waiting === sessionId)
  }

  list(): Promise<InstalledCard[]> {
    if (!this.loading) {
      const next = this.last.then(() => this.load())
      this.loading = next
      this.last = next.catch(() => {})
    }
    return this.loading
  }

  private async load(): Promise<InstalledCard[]> {
    try {
      await recoverFolders(this.root)
      const cards: InstalledCard[] = []
      for (const id of await readdir(this.root).catch(() => [])) {
        if (!isCardId(id)) continue
        const card = await readCard(this.folder(id), `${OWN_CARDS}/${id}`, true).catch(() => null)
        if (card?.waiting && Date.now() - card.installedAt < WAITS_MS) cards.push(card)
        else await removeFolder(this.folder(id))
      }
      this.cached = cards.sort((a, b) => b.installedAt - a.installedAt)
      return this.cached
    } finally {
      this.loaded = true
    }
  }

  private folder(id: string): string {
    if (!isCardId(id)) throw new Error(`Not a card: ${id}`)
    return path.join(this.root, id)
  }

  /** The id of one of the user's own cards; an author's own name for it is none of these. */
  private idOf(ref: string): string {
    const [author, id] = ref.split('/')
    if (author !== OWN_CARDS || !isCardId(id)) {
      throw new HostError('invalid_params', 'Not one of your own cards.')
    }
    return id
  }

  /** One change after another, each telling the clients. */
  private change<T>(run: () => Promise<T>): Promise<T> {
    const next = this.last
      .then(() => {
        this.loading = null
        return run()
      })
      .finally(() => {
        this.loading = null
        try {
          this.changed()
        } catch {
          // Listener errors must never mask the queued operation outcome.
        }
      })
    this.last = next.catch(() => {})
    return next
  }

  private waitingFiles(id: string): Promise<CardFileEntry[] | null> {
    return readCardFiles(this.folder(id)).catch(() => null)
  }

  private keptFiles(id: string): Promise<CardFileEntry[] | null> {
    return readCardFiles(this.cards.folder(`${OWN_CARDS}/${id}`)).catch(() => null)
  }

  /** What an agent changes a card from: the one that waits, or the one the user kept. */
  async read(id: string): Promise<OwnCardText | null> {
    if (!isCardId(id)) return null
    const waiting = await this.waitingFiles(id)
    const files = waiting ?? (await this.keptFiles(id))
    const checked = files && validateCardFiles(files)
    if (!files || !checked?.ok) return null
    return {
      manifest: text(files, CARD_MANIFEST)!,
      sample: checked.sample,
      page: checked.page,
      folder: waiting ? this.folder(id) : this.cards.folder(`${OWN_CARDS}/${id}`),
      kept: waiting === null,
    }
  }

  /** Checks what an agent wrote and has it wait for the user. */
  write(draft: CardDraft, sessionId: string): Promise<CardOutcome> {
    return this.change(async () => {
      const { id, page, sample, ...given } = draft
      const problems = missing(draft)
      if (!isCardId(id)) return { ok: false, problems }
      const kept = await this.keptFiles(id)
      const before = (await this.waitingFiles(id)) ?? kept
      if (!before && problems.length > 0) return { ok: false, problems }
      const manifest: Manifest = {
        ...(before ? manifestOf(before) : {}),
        ...Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)),
        format: CARD_FORMAT,
        id,
      }
      manifest.version = versionAfter(kept && manifestOf(kept), manifest)
      const files = [
        ...(before ?? []).filter(
          (file) =>
            file.path !== CARD_MANIFEST &&
            (file.path !== CARD_PAGE || page === undefined) &&
            (file.path !== CARD_SAMPLE || sample === undefined),
        ),
        written(CARD_MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`),
        ...(page === undefined ? [] : [written(CARD_PAGE, page)]),
        ...(sample === undefined ? [] : [written(CARD_SAMPLE, fenced(id, sample))]),
      ]
      const checked = validateCardFiles(files)
      if (!checked.ok) return checked
      await writeCard(this.folder(id), files, {
        source: { kind: 'local' },
        installedAt: Date.now(),
        waiting: sessionId,
      })
      const card = await readCard(this.folder(id), `${OWN_CARDS}/${id}`, true)
      if (!card) throw new Error('The card could not be read after it was written.')
      this.cached = [card, ...this.cached.filter((entry) => entry.ref !== card.ref)]
      return { ok: true, card }
    })
  }

  async page(ref: string): Promise<{ page: string; version: string } | null> {
    const files = await this.waitingFiles(this.idOf(ref))
    const checked = files && validateCardFiles(files)
    return files && checked?.ok
      ? { page: pageOf(checked.page, files), version: checked.manifest.version }
      : null
  }

  /** Makes a waiting card one of the user's own, with the words they changed. */
  keep(ref: string, words: { name?: string; description?: string }): Promise<CardOutcome> {
    const id = this.idOf(ref)
    return this.change(async () => {
      const files = await this.waitingFiles(id)
      if (!files) throw new HostError('not_found', 'This card is not waiting any more.')
      const manifest = { ...manifestOf(files), ...words }
      const outcome = await this.cards.install(
        [
          ...files.filter((file) => file.path !== CARD_MANIFEST),
          written(CARD_MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`),
        ],
        { kind: 'local' },
      )
      if (!outcome.ok) return outcome
      await removeFolder(this.folder(id))
      this.cached = this.cached.filter((entry) => entry.ref !== ref)
      if (outcome.card.enabled) return outcome
      await this.cards.setEnabled(ref, true)
      return { ok: true, card: { ...outcome.card, enabled: true } }
    })
  }

  drop(ref: string): Promise<void> {
    const id = this.idOf(ref)
    return this.change(async () => {
      await removeFolder(this.folder(id))
      this.cached = this.cached.filter((entry) => entry.ref !== ref)
    })
  }
}

/** The sample as its file holds it: one `ui` block. */
function fenced(id: string, sample: string): string {
  if (sampleBlock(sample) !== null) return sample
  return `\`\`\`ui ${id}\n${sample.trim()}\n\`\`\`\n`
}

const NEEDED = ['name', 'description', 'use', 'columns', 'sample', 'page'] as const

function missing(draft: CardDraft): CardProblem[] {
  if (!isCardId(draft.id)) {
    const message = 'Must be 1 to 48 lowercase letters, digits and hyphens.'
    return [{ path: 'id', message }]
  }
  return NEEDED.filter((field) => draft[field] === undefined).map((field) => ({
    path: field,
    message: 'A new card needs it.',
  }))
}
