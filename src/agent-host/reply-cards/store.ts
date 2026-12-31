// The cards for replies this host has, under `<data>/reply-cards/<author>@<id>/`: those from the
// Marketplace by their publisher, and the user's own by `me`. Every folder passes the checks of
// `@shared/market-cards` before it is written, and again when it is read.

import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  CARD_LIMITS,
  CARD_MANIFEST,
  cardAssetType,
  cardOffer,
  isCardId,
  isCardRef,
  isPluginCardAuthor,
  OWN_CARDS,
  pluginCardAuthor,
  validateCardFiles,
  type CardFileEntry,
  type CardProblem,
  type CardSource,
  type InstalledCard,
} from '@shared/market-cards'
import { withCardAssets } from '@shared/market-card-page'
import { MAX_REPLY_CARD_OFFERS, type ReplyCardMode, type ReplyCardOffer } from '@shared/reply-cards'
import { HostError } from '../errors'
import { recoverFolders, removeFolder, replaceFolder } from '../replace-folder'
import { writeFileAtomic, type LogFn } from '../storage'

const SOURCE_FILE = '.kettu-source.json'
const STATE_FILE = 'state.json'
const STAGING = '.staging-'
const JUNK = new Set(['.git', '.ds_store', 'thumbs.db', SOURCE_FILE])

interface SourceNote {
  source: CardSource
  installedAt: number
  /** The session whose agent wrote a card the user has not kept yet. */
  waiting?: string
}

/** What the user and time add to the folders: the cards turned off, and when each was last drawn. */
interface CardsState {
  off: string[]
  used: Record<string, number>
}

export type CardOutcome = { ok: true; card: InstalledCard } | { ok: false; problems: CardProblem[] }

export type MarketplaceCardUpdateOutcome =
  | { status: 'updated'; card: InstalledCard }
  | { status: 'skipped' }
  | { status: 'invalid'; problems: CardProblem[] }

/** A card bundled inside an enabled plugin's package directory. */
export interface PluginCardSource {
  pluginId: string
  pluginTitle: string
  cardId: string
  folder: string
  installedAt: number
}

export async function readCardFiles(root: string): Promise<CardFileEntry[]> {
  const files: CardFileEntry[] = []
  let total = 0
  const walk = async (folder: string, prefix: string, depth: number): Promise<void> => {
    if (depth > CARD_LIMITS.depth) throw new Error('The folders of a card are nested too deep.')
    for (const name of await readdir(folder)) {
      if (JUNK.has(name.toLowerCase())) continue
      const at = path.join(folder, name)
      const stat = await lstat(at)
      if (stat.isSymbolicLink()) throw new Error(`A card holds no symbolic links (${name}).`)
      if (stat.isDirectory()) await walk(at, `${prefix}${name}/`, depth + 1)
      else if (stat.isFile()) {
        total += stat.size
        if (files.length >= CARD_LIMITS.files || total > CARD_LIMITS.bytes) {
          throw new Error(
            `A card is at most ${CARD_LIMITS.bytes / 1024} KB in ${CARD_LIMITS.files} files.`,
          )
        }
        files.push({ path: `${prefix}${name}`, bytes: new Uint8Array(await readFile(at)) })
      }
    }
  }
  await walk(root, '', 0)
  return files
}

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

/** The page of a card's files, with the files it names put into it. */
export function pageOf(page: string, files: readonly CardFileEntry[]): string {
  const assets: Record<string, string> = {}
  for (const file of files) {
    const type = cardAssetType(file.path)
    if (type)
      assets[file.path] = `data:${type};base64,${Buffer.from(file.bytes).toString('base64')}`
  }
  return withCardAssets(page, assets)
}

/** The card in a folder of this host's; null for one that does not pass. */
export async function readCard(
  folder: string,
  ref: string,
  enabled: boolean,
  override?: { source: CardSource; installedAt: number },
): Promise<InstalledCard | null> {
  const checked = validateCardFiles(await readCardFiles(folder))
  if (!checked.ok) return null
  const note = override
    ? null
    : await readFile(path.join(folder, SOURCE_FILE), 'utf8')
        .then((text) => JSON.parse(text) as Partial<SourceNote> | null)
        .catch(() => null)
  const { version, name, description, locales, use, columns, options, license } = checked.manifest
  return {
    version,
    name,
    description,
    ...(locales ? { locales } : {}),
    use,
    columns,
    ...(options ? { options } : {}),
    ...(license ? { license } : {}),
    // A listing may go by another name than its folder says; the block names the listing.
    id: ref.slice(ref.indexOf('/') + 1),
    ref,
    author: ref.slice(0, ref.indexOf('/')),
    source: override?.source ?? note?.source ?? { kind: 'local' },
    sample: checked.sample,
    enabled,
    installedAt:
      override !== undefined
        ? override.installedAt
        : typeof note?.installedAt === 'number'
          ? note.installedAt
          : 0,
    ...(ref.startsWith(`${OWN_CARDS}/`) ? { folder } : {}),
    ...(typeof note?.waiting === 'string' ? { waiting: note.waiting } : {}),
  }
}

/** Writes a card's files with a note of where they came from, over what is at `target`. */
export async function writeCard(
  target: string,
  files: readonly CardFileEntry[],
  note: SourceNote,
  guard?: () => Promise<boolean> | boolean,
): Promise<boolean> {
  const staging = path.join(path.dirname(target), `${STAGING}${randomUUID()}`)
  try {
    for (const file of files) {
      const at = path.join(staging, file.path)
      await mkdir(path.dirname(at), { recursive: true })
      await writeFile(at, file.bytes)
    }
    await writeFile(path.join(staging, SOURCE_FILE), `${JSON.stringify(note, null, 2)}\n`)
    if (guard && !(await guard())) {
      await rm(staging, { recursive: true, force: true }).catch(() => {})
      return false
    }
    await replaceFolder(staging, target)
    return true
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

export class ReplyCardStore {
  readonly root: string
  /** Called after the cards or what is on changed. */
  onChange: () => void = () => {}
  private cards: InstalledCard[] = []
  private state: CardsState = { off: [], used: {} }
  private loaded = false
  private pluginCardsDirty = false
  private notifiedJson: string | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private pluginCardsProvider: (() => Promise<PluginCardSource[]>) | null = null
  private pluginFolders = new Map<string, string>()

  constructor(
    dataPath: string,
    private readonly log?: LogFn,
  ) {
    this.root = path.join(dataPath, 'reply-cards')
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn)
    this.queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private markNotifiedLocked(): void {
    this.notifiedJson = JSON.stringify(this.cards)
  }

  /** Connects the enabled plugins' cards so they come and go with their plugin. */
  setPluginCards(provider: () => Promise<PluginCardSource[]>): void {
    this.pluginCardsProvider = provider
    this.pluginCardsDirty = true
  }

  /** Reloads after plugins change and broadcasts only when the visible card set changed. */
  async syncPlugins(): Promise<void> {
    const changed = await this.run(async () => {
      const baseline = this.notifiedJson ?? JSON.stringify(this.cards)
      await this.loadLocked()
      const current = JSON.stringify(this.cards)
      if (current === baseline) {
        this.notifiedJson = current
        return false
      }
      this.notifiedJson = current
      return true
    })
    if (changed) this.onChange()
  }

  /** Drops persisted off/used state for cards of a permanently uninstalled plugin. */
  async forgetPlugin(pluginId: string): Promise<void> {
    const prefix = `${pluginCardAuthor(pluginId)}/`
    await this.run(async () => {
      await this.ensureLoadedLocked()
      const keep = (ref: string) =>
        !ref.startsWith(prefix) ||
        this.cards.some(
          (card) =>
            card.ref === ref &&
            (card.source.kind !== 'plugin' || card.source.pluginId !== pluginId),
        )
      const off = this.state.off.filter(keep)
      const used = Object.fromEntries(Object.entries(this.state.used).filter(([ref]) => keep(ref)))
      if (
        off.length === this.state.off.length &&
        Object.keys(used).length === Object.keys(this.state.used).length
      ) {
        return
      }
      await this.writeStateLocked({ off, used })
    })
  }

  /** Reads the cards ahead of the first session, whose instructions name them. */
  static open(dataPath: string, log: LogFn): ReplyCardStore {
    const store = new ReplyCardStore(dataPath, log)
    void store
      .list()
      .catch((error: unknown) => log('warn', `Could not read the cards: ${String(error)}`))
    return store
  }

  folder(ref: string): string {
    if (!isCardRef(ref)) throw new Error(`Not a card: ${ref}`)
    return path.join(this.root, ref.replace('/', '@'))
  }

  /** The installed cards, read from disk once and again after each change. */
  list(): Promise<InstalledCard[]> {
    return this.run(async () => {
      await this.ensureLoadedLocked()
      return this.cards
    })
  }

  private async ensureLoadedLocked(): Promise<void> {
    const firstLoad = !this.loaded && !this.pluginCardsDirty
    if (!this.loaded || this.pluginCardsDirty) {
      await this.loadLocked()
      if (firstLoad && this.notifiedJson === null) {
        this.notifiedJson = JSON.stringify(this.cards)
      }
    }
  }

  private async loadLocked(): Promise<void> {
    await recoverFolders(this.root)
    this.state = await this.readState()
    const names = await readdir(this.root).catch((error: unknown) => {
      if (missing(error)) return []
      throw error
    })
    const cards: InstalledCard[] = []
    const taken = new Set<string>()
    for (const name of names) {
      const ref = name.replace('@', '/')
      if (!isCardRef(ref)) continue
      const card = await this.read(ref).catch(() => null)
      if (card) {
        cards.push(card)
        taken.add(card.ref)
      }
    }
    const nextPluginFolders = new Map<string, string>()
    if (this.pluginCardsProvider) {
      let entries: PluginCardSource[] = []
      try {
        entries = await this.pluginCardsProvider()
      } catch (error) {
        this.log?.('warn', `Could not read plugin reply cards: ${String(error)}`)
      }
      for (const entry of entries) {
        const ref = `${pluginCardAuthor(entry.pluginId)}/${entry.cardId}`
        if (!isCardRef(ref) || taken.has(ref)) continue
        const card = await readCard(entry.folder, ref, !this.state.off.includes(ref), {
          source: { kind: 'plugin', pluginId: entry.pluginId, plugin: entry.pluginTitle },
          installedAt: entry.installedAt,
        }).catch(() => null)
        if (!card) continue
        cards.push(card)
        taken.add(ref)
        nextPluginFolders.set(ref, entry.folder)
      }
    }
    this.pluginFolders = nextPluginFolders
    this.cards = cards.sort((a, b) => b.installedAt - a.installedAt || a.ref.localeCompare(b.ref))
    this.loaded = true
    this.pluginCardsDirty = false
  }

  private read(ref: string): Promise<InstalledCard | null> {
    return readCard(this.folder(ref), ref, !this.state.off.includes(ref))
  }

  private async readState(): Promise<CardsState> {
    try {
      const read = JSON.parse(
        await readFile(path.join(this.root, STATE_FILE), 'utf8'),
      ) as Partial<CardsState> | null
      const used = Object.entries(read?.used ?? {}).filter(
        ([ref, at]) => isCardRef(ref) && typeof at === 'number',
      )
      return {
        off: Array.isArray(read?.off) ? read.off.filter(isCardRef) : [],
        used: Object.fromEntries(used),
      }
    } catch {
      return { off: [], used: {} }
    }
  }

  private async writeStateLocked(state: CardsState): Promise<void> {
    await mkdir(this.root, { recursive: true })
    await writeFileAtomic(path.join(this.root, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`)
    this.state = state
  }

  /** The listings the installed cards came from, to learn of newer versions. */
  listingIds(): string[] {
    return this.cards.flatMap(({ source }) =>
      source.kind === 'marketplace' ? [source.listingId] : [],
    )
  }

  /** Installs a folder as one of the user's own cards. */
  async installFolder(folder: string): Promise<CardOutcome> {
    let files: CardFileEntry[]
    try {
      files = await readCardFiles(folder)
    } catch (error) {
      return { ok: false, problems: [{ path: CARD_MANIFEST, message: (error as Error).message }] }
    }
    return this.install(files, { kind: 'local', path: folder })
  }

  /** Checks and writes a card in one step, over an earlier version of it. */
  async install(
    files: readonly CardFileEntry[],
    source: Exclude<CardSource, { kind: 'plugin' }>,
    options: { version?: string; sha256?: Readonly<Record<string, string>> } = {},
  ): Promise<CardOutcome> {
    const changed = files.filter(({ path: at, bytes }) => {
      const expected = options.sha256?.[at]
      return expected && createHash('sha256').update(bytes).digest('hex') !== expected
    })
    if (changed.length > 0) {
      const message = 'The downloaded file is not the one that was published.'
      return { ok: false, problems: changed.map((file) => ({ path: file.path, message })) }
    }
    const checked = validateCardFiles(files, { expectedVersion: options.version })
    if (!checked.ok) return checked
    const own = source.kind === 'local'
    const id = own ? checked.manifest.id : source.slug
    const author = own ? OWN_CARDS : source.handle
    if (!isCardId(id) || (!own && (author === OWN_CARDS || isPluginCardAuthor(author)))) {
      return { ok: false, problems: [{ path: CARD_MANIFEST, message: 'The card has no name.' }] }
    }
    const ref = `${author}/${id}`
    const card = await this.run(async () => {
      await writeCard(this.folder(ref), files, { source, installedAt: Date.now() })
      await this.loadLocked()
      const installed = this.cards.find((item) => item.ref === ref)
      if (!installed) throw new Error('The card could not be read after it was installed.')
      this.markNotifiedLocked()
      return installed
    })
    this.onChange()
    return { ok: true, card }
  }

  /**
   * Commits a background Marketplace update only if the card is still installed, enabled, and at
   * `currentVersion` right before `replaceFolder`, so a user removal, disable, or shutdown abort
   * while queued or staging never writes to the live card directory.
   */
  async updateMarketplaceCard(
    files: readonly CardFileEntry[],
    source: Extract<CardSource, { kind: 'marketplace' }>,
    currentVersion: string,
    shouldAbort?: () => boolean,
  ): Promise<MarketplaceCardUpdateOutcome> {
    if (shouldAbort?.()) return { status: 'skipped' }
    const checked = validateCardFiles(files, { expectedVersion: source.version })
    if (!checked.ok) return { status: 'invalid', problems: checked.problems }
    if (
      !isCardId(source.slug) ||
      source.handle === OWN_CARDS ||
      isPluginCardAuthor(source.handle)
    ) {
      return {
        status: 'invalid',
        problems: [{ path: CARD_MANIFEST, message: 'The card has no name.' }],
      }
    }
    const ref = `${source.handle}/${source.slug}`
    const target = this.folder(ref)
    const outcome = await this.run<MarketplaceCardUpdateOutcome>(async () => {
      if (shouldAbort?.()) return { status: 'skipped' }
      await this.ensureLoadedLocked()
      const matches = () =>
        !shouldAbort?.() &&
        this.cards.some(
          (item) =>
            item.ref === ref &&
            item.enabled &&
            item.source.kind === 'marketplace' &&
            item.source.listingId === source.listingId &&
            item.version === currentVersion,
        )
      if (!matches()) return { status: 'skipped' }
      const written = await writeCard(
        target,
        files,
        { source, installedAt: Date.now() },
        async () => {
          if (!matches()) return false
          const stat = await lstat(target).catch(() => null)
          return Boolean(stat?.isDirectory()) && matches()
        },
      )
      if (!written) return { status: 'skipped' }
      await this.loadLocked()
      const installed = this.cards.find((item) => item.ref === ref)
      if (!installed) throw new Error('The card could not be read after it was updated.')
      this.markNotifiedLocked()
      return { status: 'updated', card: installed }
    })
    if (outcome.status === 'updated') this.onChange()
    return outcome
  }

  async remove(ref: string): Promise<void> {
    await this.run(async () => {
      await this.ensureLoadedLocked()
      const pluginScoped =
        this.pluginFolders.has(ref) ||
        (isCardRef(ref) && isPluginCardAuthor(ref.slice(0, ref.indexOf('/'))))
      if (pluginScoped) {
        throw new HostError(
          'invalid_params',
          'A card bundled by a plugin is removed with its plugin.',
        )
      }
      await removeFolder(this.folder(ref))
      const used = Object.fromEntries(Object.entries(this.state.used).filter(([at]) => at !== ref))
      await this.writeStateLocked({ off: this.state.off.filter((other) => other !== ref), used })
      await this.loadLocked()
      this.markNotifiedLocked()
    })
    this.onChange()
  }

  async setEnabled(ref: string, enabled: boolean): Promise<void> {
    await this.run(async () => {
      await this.ensureLoadedLocked()
      const off = this.state.off.filter((other) => other !== ref)
      await this.writeStateLocked({ ...this.state, off: enabled ? off : [...off, ref] })
      this.cards = this.cards.map((card) => (card.ref === ref ? { ...card, enabled } : card))
      this.markNotifiedLocked()
    })
    this.onChange()
  }

  /** The page of a card, with its files in it, and a note that it was drawn. */
  async page(ref: string): Promise<{ page: string; version: string } | null> {
    const folder = await this.run(async () => {
      await this.ensureLoadedLocked()
      const card = this.cards.find((installed) => installed.ref === ref)
      if (!card) return null
      return this.pluginFolders.get(ref) ?? this.folder(ref)
    })
    if (!folder) return null
    const files = await readCardFiles(folder).catch(() => [])
    const checked = validateCardFiles(files)
    if (!checked.ok) return null
    await this.run(async () => {
      await this.ensureLoadedLocked()
      if (!this.cards.some((item) => item.ref === ref)) return
      await this.writeStateLocked({
        ...this.state,
        used: { ...this.state.used, [ref]: Date.now() },
      })
    }).catch(() => {})
    return { page: pageOf(checked.page, files), version: checked.manifest.version }
  }

  /** What a new session's agent is told: how freely it draws cards, and the installed ones. */
  told(mode: ReplyCardMode = 'auto'): { mode: ReplyCardMode; offers: ReplyCardOffer[] } {
    return { mode, offers: this.offers() }
  }

  /**
   * What a new session's agent is told of, by name: the cards that are on, and the ones drawn most
   * recently when there are more than fit.
   */
  offers(): ReplyCardOffer[] {
    const recent = (card: InstalledCard) => this.state.used[card.ref] ?? card.installedAt
    return this.cards
      .filter((card) => card.enabled)
      .sort((a, b) => recent(b) - recent(a))
      .slice(0, MAX_REPLY_CARD_OFFERS)
      .sort((a, b) => a.ref.localeCompare(b.ref))
      .map(cardOffer)
  }
}
