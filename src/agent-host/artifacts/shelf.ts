// How the user keeps this computer's artifacts: the folders, the pinned ones and their own order.
// Kept in a file beside the artifacts' records, which know nothing of it.

import path from 'node:path'
import {
  applyShelfPatch,
  MAX_ARTIFACT_FOLDERS,
  parseArtifactShelf,
  type ArtifactFolder,
  type ArtifactShelf,
  type ArtifactShelfPatch,
} from '@shared/artifact-shelf'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import { JsonFile, type LogFn } from '../storage'
import type { ArtifactStore } from './store'

export interface ArtifactShelvesDeps {
  userDataPath: string
  log: LogFn
  /** The signed-in Kettu account, whose folders show; null when signed out. */
  account(): string | null
  /** The artifacts of other accounts, which the current one never hears of. */
  hidden(): Promise<readonly string[]>
  /** Every artifact there is, in Recently deleted too. */
  known(): Promise<readonly string[]>
  changed(patch: ArtifactShelfPatch): void
}

/** The shelf of every account, and whose each folder is; one of nobody's shows to all. */
interface StoredShelf extends ArtifactShelf {
  owners: Record<string, string>
}

function parseStored(raw: unknown): StoredShelf {
  const shelf = parseArtifactShelf(raw)
  const { owners } = (typeof raw === 'object' && raw !== null ? raw : {}) as { owners?: unknown }
  const known = new Set(shelf.folders.map((folder) => folder.id))
  return {
    ...shelf,
    owners: Object.fromEntries(
      Object.entries(typeof owners === 'object' && owners !== null ? owners : {}).filter(
        (entry): entry is [string, string] => known.has(entry[0]) && typeof entry[1] === 'string',
      ),
    ),
  }
}

function without<T>(from: Record<string, T>, drop: (id: string) => boolean): Record<string, T> {
  return Object.fromEntries(Object.entries(from).filter(([id]) => !drop(id)))
}

/** The shelf of the artifacts a store holds. */
export function shelvesOf(
  store: Pick<ArtifactStore, 'account' | 'hiddenIds' | 'briefs'>,
  userDataPath: string,
  log: LogFn,
  changed: (patch: ArtifactShelfPatch) => void,
): ArtifactShelves {
  return new ArtifactShelves({
    userDataPath,
    log,
    account: () => store.account(),
    hidden: () => store.hiddenIds(),
    known: async () => (await store.briefs()).map((artifact) => artifact.id),
    changed,
  })
}

export class ArtifactShelves {
  private readonly file: JsonFile<StoredShelf>
  private state: StoredShelf = parseStored(null)
  private reading: Promise<void> | null = null
  /** The changes in turn, so each starts from what the one before it left on disk. */
  private changing: Promise<unknown> = Promise.resolve()

  constructor(private readonly deps: ArtifactShelvesDeps) {
    this.file = new JsonFile<StoredShelf>({
      file: path.join(deps.userDataPath, 'state', 'artifact-shelf.json'),
      version: 1,
      migrations: {},
      parse: parseStored,
      empty: () => parseStored(null),
      serialize: (state) => ({ version: 1, ...state }),
      log: deps.log,
    })
  }

  private read(): Promise<void> {
    this.reading ??= this.file.load().then(
      (state) => {
        this.state = state
      },
      (error: unknown) => {
        this.reading = null
        throw error
      },
    )
    return this.reading
  }

  private shows(folder: ArtifactFolder, account: string | null): boolean {
    const owner = this.state.owners[folder.id]
    return owner === undefined || owner === account
  }

  /** What the signed-in account sees of it. */
  async get(): Promise<ArtifactShelf> {
    await this.read()
    const account = this.deps.account()
    const hidden = new Set(await this.deps.hidden())
    const { state } = this
    const folders = state.folders.filter((folder) => this.shows(folder, account))
    const shown = new Set(folders.map((folder) => folder.id))
    const isHidden = (id: string): boolean => hidden.has(id)
    return {
      folders: folders.map((folder) => ({ ...folder })),
      members: without(state.members, (id) => hidden.has(id) || !shown.has(state.members[id]!)),
      pins: without(state.pins, isHidden),
      ranks: without(state.ranks, isHidden),
    }
  }

  /** Makes a change whole or not at all; on disk before it is answered. */
  async change(patch: ArtifactShelfPatch): Promise<void> {
    await this.read()
    const account = this.deps.account()
    const hidden = new Set(await this.deps.hidden())
    for (const changes of [patch.members, patch.pins, patch.ranks]) {
      const other = Object.keys(changes ?? {}).find((id) => hidden.has(id))
      if (other !== undefined) throw notFound(`${other} not found`)
    }
    await this.write((state) => {
      const known = new Map(state.folders.map((folder) => [folder.id, folder]))
      const owners = { ...state.owners }
      for (const [id, value] of Object.entries(patch.folders ?? {})) {
        const folder = known.get(id)
        if (folder && !this.shows(folder, account)) throw notFound(t('artifacts.noFolder'))
        if (value === null) delete owners[id]
        else if (!folder && account !== null) owners[id] = account
      }
      const next = { ...applyShelfPatch(state, patch), owners }
      if (
        next.folders.length > MAX_ARTIFACT_FOLDERS &&
        next.folders.length > state.folders.length
      ) {
        throw invalidParams(t('artifacts.tooManyFolders', { max: MAX_ARTIFACT_FOLDERS }))
      }
      // A folder another device dissolved meanwhile, or one of another account.
      const open = new Set(
        next.folders
          .filter(({ id }) => owners[id] === undefined || owners[id] === account)
          .map(({ id }) => id),
      )
      for (const folder of Object.values(patch.members ?? {})) {
        if (folder !== null && !open.has(folder)) throw notFound(t('artifacts.noFolder'))
      }
      return next
    })
    this.deps.changed(patch)
  }

  /** Forgets the artifacts that are gone for good. */
  async prune(): Promise<void> {
    await this.read()
    const known = new Set(await this.deps.known())
    const gone = (id: string): boolean => !known.has(id)
    const { members, pins, ranks } = this.state
    if (![members, pins, ranks].some((entries) => Object.keys(entries).some(gone))) return
    await this.write((state) => ({
      ...state,
      members: without(state.members, gone),
      pins: without(state.pins, gone),
      ranks: without(state.ranks, gone),
    }))
  }

  private write(edit: (state: StoredShelf) => StoredShelf): Promise<void> {
    const change = this.changing.then(async () => {
      const before = this.state
      const next = edit(before)
      if (this.file.readOnly) throw new HostError('unavailable', t('artifacts.shelfNewer'))
      this.file.save(next)
      if (!(await this.file.flushWritten())) {
        // The file tries a failed write again by itself: this has it write the old shelf instead.
        this.file.save(before)
        throw new HostError('unavailable', t('artifacts.shelfNotSaved'))
      }
      this.state = next
    })
    this.changing = change.catch(() => {})
    return change
  }
}
