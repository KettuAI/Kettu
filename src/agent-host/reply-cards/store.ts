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
  OWN_CARDS,
  validateCardFiles,
  validateCardManifestBytes,
  type CardFileEntry,
  type CardManifest,
  type CardProblem,
  type CardSource,
  type InstalledCard,
} from '@shared/market-cards'
import { withCardAssets } from '@shared/market-card-page'
import { MAX_REPLY_CARD_OFFERS, type ReplyCardMode, type ReplyCardOffer } from '@shared/reply-cards'
import {
  moveIntoEmpty,
  placeState,
  recoverFolders,
  removeFolder,
  replaceFolder,
} from '../replace-folder'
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
export type LocalCardFolderPreview =
  | { ok: true; manifest: CardManifest; files: readonly CardFileEntry[] }
  | { ok: false; problems: CardProblem[] }

const NOT_CARD_FOLDER: LocalCardFolderPreview = {
  ok: false,
  problems: [{ path: CARD_MANIFEST, message: 'Not a card folder containing a valid card.json.' }],
}

/** Thrown when a conditional Undo mutation finds that the card changed in the meantime. */
export class CardStateChangedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CardStateChangedError'
  }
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
      if (stat.isSymbolicLink()) throw new Error('A card holds no symbolic links.')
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

/**
 * Validates a local card folder for agent preview without enumerating subdirectories or echoing
 * arbitrary filenames unless a regular top-level `card.json` first parses as a valid card manifest.
 */
export async function previewLocalCardFolder(rawFolder: string): Promise<LocalCardFolderPreview> {
  if (!path.isAbsolute(rawFolder)) {
    return {
      ok: false,
      problems: [
        {
          path: CARD_MANIFEST,
          message: 'Give an absolute path to a card folder containing card.json.',
        },
      ],
    }
  }
  const { root } = path.parse(rawFolder)
  const folder = root + rawFolder.slice(root.length).replace(/[\\/]+$/, '')
  const dirStat = await lstat(folder).catch(() => null)
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) return NOT_CARD_FOLDER
  const manifestPath = path.join(folder, CARD_MANIFEST)
  const manifestStat = await lstat(manifestPath).catch(() => null)
  if (
    !manifestStat ||
    !manifestStat.isFile() ||
    manifestStat.isSymbolicLink() ||
    manifestStat.size > CARD_LIMITS.manifestBytes
  ) {
    return NOT_CARD_FOLDER
  }
  const manifestBytes = await readFile(manifestPath).then(
    (buf) => new Uint8Array(buf),
    () => null,
  )
  if (!manifestBytes) return NOT_CARD_FOLDER
  const manifestChecked = validateCardManifestBytes(manifestBytes)
  if (!manifestChecked.ok) {
    return manifestChecked.isCardJson
      ? { ok: false, problems: manifestChecked.problems }
      : NOT_CARD_FOLDER
  }
  let files: CardFileEntry[]
  try {
    files = await readCardFiles(folder)
  } catch (error) {
    return { ok: false, problems: [{ path: CARD_MANIFEST, message: (error as Error).message }] }
  }
  const checked = validateCardFiles(files)
  return checked.ok ? { ok: true, manifest: checked.manifest, files } : checked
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
): Promise<InstalledCard | null> {
  const checked = validateCardFiles(await readCardFiles(folder))
  if (!checked.ok) return null
  const note = await readFile(path.join(folder, SOURCE_FILE), 'utf8')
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
    source: note?.source ?? { kind: 'local' },
    sample: checked.sample,
    enabled,
    installedAt: typeof note?.installedAt === 'number' ? note.installedAt : 0,
    ...(ref.startsWith(`${OWN_CARDS}/`) && (note?.source?.kind ?? 'local') === 'local'
      ? { folder }
      : {}),
    ...(typeof note?.waiting === 'string' ? { waiting: note.waiting } : {}),
  }
}

/** Writes a card's files with a note of where they came from, over what is at `target`. */
export async function writeCard(
  target: string,
  files: readonly CardFileEntry[],
  note: SourceNote,
  createOnly = false,
): Promise<void> {
  const staging = path.join(path.dirname(target), `${STAGING}${randomUUID()}`)
  try {
    for (const file of files) {
      const at = path.join(staging, file.path)
      await mkdir(path.dirname(at), { recursive: true })
      await writeFile(at, file.bytes)
    }
    await writeFile(path.join(staging, SOURCE_FILE), `${JSON.stringify(note, null, 2)}\n`)
    if (createOnly) {
      if ((await placeState(target)) !== 'empty') {
        throw new Error(`Card ${path.basename(target).replace('@', '/')} is already installed.`)
      }
      await moveIntoEmpty(staging, target)
    } else {
      await replaceFolder(staging, target)
    }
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
  private loading: Promise<void> | null = null
  private writing: Promise<unknown> = Promise.resolve()
  private lastInstalledAt = 0

  constructor(dataPath: string) {
    this.root = path.join(dataPath, 'reply-cards')
  }

  /** Reads the cards ahead of the first session, whose instructions name them. */
  static open(dataPath: string, log: LogFn): ReplyCardStore {
    const store = new ReplyCardStore(dataPath)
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
  async list(): Promise<InstalledCard[]> {
    await this.ensureLoaded()
    return this.cards
  }

  private ensureLoaded(): Promise<void> {
    this.loading ??= this.load().catch((error: unknown) => {
      this.loading = null
      throw error
    })
    return this.loading
  }

  private reloadLocked(): Promise<void> {
    this.loading = null
    return this.ensureLoaded()
  }

  private async load(): Promise<void> {
    await recoverFolders(this.root)
    this.state = await this.readState()
    const names = await readdir(this.root).catch((error: unknown) => {
      if (missing(error)) return []
      throw error
    })
    const cards: InstalledCard[] = []
    for (const name of names) {
      const ref = name.replace('@', '/')
      if (!isCardRef(ref)) continue
      const card = await this.read(ref).catch(() => null)
      if (card) {
        if (card.installedAt > this.lastInstalledAt) this.lastInstalledAt = card.installedAt
        cards.push(card)
      }
    }
    this.cards = cards.sort((a, b) => b.installedAt - a.installedAt || a.ref.localeCompare(b.ref))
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

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writing.then(work)
    this.writing = next.catch(() => {})
    return next
  }

  private async saveState(state: CardsState): Promise<void> {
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

  /** Checks and writes a card in one step, over an earlier version unless `createOnly` is set. */
  async install(
    files: readonly CardFileEntry[],
    source: CardSource,
    options: {
      version?: string
      sha256?: Readonly<Record<string, string>>
      createOnly?: boolean
    } = {},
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
    const own = source.kind !== 'marketplace'
    const id = own ? checked.manifest.id : source.slug
    const author = own ? OWN_CARDS : source.handle
    if (!isCardId(id) || (!own && author === OWN_CARDS)) {
      return { ok: false, problems: [{ path: CARD_MANIFEST, message: 'The card has no name.' }] }
    }
    const ref = `${author}/${id}`
    const target = this.folder(ref)
    const outcome = await this.enqueue<CardOutcome>(async () => {
      await this.ensureLoaded()
      if (options.createOnly) {
        const byListing =
          source.kind === 'marketplace'
            ? this.cards.find(
                (installed) =>
                  installed.source.kind === 'marketplace' &&
                  installed.source.listingId === source.listingId,
              )
            : undefined
        const conflict = byListing ?? this.cards.find((installed) => installed.ref === ref)
        if (conflict || (await placeState(target)) !== 'empty') {
          const message = conflict
            ? `Card "${conflict.name}" is already installed (id ${conflict.ref}). Use switch_extension to turn it on or off.`
            : `Card ${ref} is already installed. Use switch_extension to turn it on or off.`
          return { ok: false, problems: [{ path: '', message }] }
        }
      }
      const previousAt = this.cards.find((installed) => installed.ref === ref)?.installedAt ?? 0
      const installedAt = Math.max(Date.now(), this.lastInstalledAt + 1, previousAt + 1)
      this.lastInstalledAt = installedAt
      await writeCard(target, files, { source, installedAt }, options.createOnly)
      try {
        if (options.createOnly && this.state.off.includes(ref)) {
          await this.saveState({
            ...this.state,
            off: this.state.off.filter((other) => other !== ref),
          })
        }
        await this.reloadLocked()
        const card = this.cards.find((installed) => installed.ref === ref)
        if (!card) throw new Error('The card could not be read after it was installed.')
        return { ok: true, card }
      } catch (error) {
        if (options.createOnly) {
          await removeFolder(target).catch(() => {})
        }
        this.loading = null
        throw error
      }
    })
    if (outcome.ok) this.onChange()
    return outcome
  }

  async remove(ref: string, expected?: { installedAt: number }): Promise<void> {
    const target = this.folder(ref)
    await this.enqueue(async () => {
      await this.ensureLoaded()
      if (expected !== undefined) {
        const card = this.cards.find((installed) => installed.ref === ref)
        if (!card) {
          throw new CardStateChangedError('The installed card is no longer present.')
        }
        if (card.installedAt !== expected.installedAt || !card.enabled) {
          throw new CardStateChangedError(`${card.name} was changed since it was installed.`)
        }
      }
      await removeFolder(target)
      try {
        const used = Object.fromEntries(
          Object.entries(this.state.used).filter(([at]) => at !== ref),
        )
        await this.saveState({ off: this.state.off.filter((other) => other !== ref), used })
        await this.reloadLocked()
      } catch (error) {
        this.loading = null
        throw error
      }
    })
    this.onChange()
  }

  async setEnabled(
    ref: string,
    enabled: boolean,
    expected?: { installedAt: number; currentEnabled: boolean },
  ): Promise<void> {
    await this.enqueue(async () => {
      await this.ensureLoaded()
      const card = this.cards.find((installed) => installed.ref === ref)
      if (!card) {
        throw new CardStateChangedError(`Card ${ref} is not installed.`)
      }
      if (
        expected !== undefined &&
        (card.installedAt !== expected.installedAt || card.enabled !== expected.currentEnabled)
      ) {
        throw new CardStateChangedError(`${card.name} was changed in the meantime.`)
      }
      const off = this.state.off.filter((other) => other !== ref)
      await this.saveState({ ...this.state, off: enabled ? off : [...off, ref] })
      this.cards = this.cards.map((item) => (item.ref === ref ? { ...item, enabled } : item))
    })
    this.onChange()
  }

  /** The page of a card, with its files in it, and a note that it was drawn. */
  async page(ref: string): Promise<{ page: string; version: string } | null> {
    const card = (await this.list()).find((installed) => installed.ref === ref)
    if (!card) return null
    const files = await readCardFiles(this.folder(ref)).catch(() => [])
    const checked = validateCardFiles(files)
    if (!checked.ok) return null
    await this.enqueue(async () => {
      await this.ensureLoaded()
      if (!this.cards.some((installed) => installed.ref === ref)) return
      await this.saveState({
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
