// How a plugin is told which project something belongs to: by a key and a name, never by where the
// folder is. The key is the one the user's own computers and the memory backends agree on, so what
// a plugin keeps by it holds on each of them.

import type { Platform } from '@shared/platform'
import { folderName, pathKey } from '../paths'
import {
  buildPortableProjectIdentities,
  readGitOriginRepoId,
  resolvePortableProjectKey,
} from '../portable-project-key'

/** Both null for a session without a project. */
export interface PluginProjectRef {
  projectKey: string | null
  projectName: string | null
}

interface NamedFolder {
  path: string
  name: string
}

export interface PluginProjectRefsDeps {
  /** Every project the user has, archived ones included. */
  projects(): readonly NamedFolder[]
  /** The project a folder is the main one of, or one of the added ones. */
  find(folder: string): NamedFolder | undefined
  /** Whether the folder is a session's own, made because it was started without a project. */
  scratch(folder: string): boolean
  platform(): Platform
  now?(): number
  readRepoId?(folder: string): Promise<string | null>
}

export const NO_PROJECT: PluginProjectRef = { projectKey: null, projectName: null }
/** A project's key depends on its repository's address, which may change without a word to Kettu. */
const FRESH_MS = 60_000
/** Reading a folder on a drive that does not answer never holds up what waits for the key. */
const READ_MS = 2_000

interface Known {
  signature: string
  at: number
  keys: Promise<Map<string, string>>
  /** The address of a folder's repository, read once however many folders are compared with it. */
  repoId(folder: string): Promise<string | null>
  /** The folders asked for that are no project of the user's any more. */
  others: Map<string, Promise<string>>
}

export class PluginProjectRefs {
  private known: Known | null = null
  private readonly now: () => number

  constructor(private readonly deps: PluginProjectRefsDeps) {
    this.now = deps.now ?? Date.now
  }

  /** The projects of these folders, in their order; it never rejects. */
  async of(folders: readonly (string | null | undefined)[]): Promise<PluginProjectRef[]> {
    const known = this.current()
    return Promise.all(folders.map((folder) => (folder ? this.ref(known, folder) : NO_PROJECT)))
  }

  async one(folder: string | null | undefined): Promise<PluginProjectRef> {
    return (await this.of([folder]))[0]!
  }

  /** What the user calls the project of a folder, or the folder itself when it is in none. */
  name(folder: string): string {
    return this.deps.find(folder)?.name ?? folderName(folder, this.deps.platform())
  }

  private async ref(known: Known, folder: string): Promise<PluginProjectRef> {
    const project = this.deps.find(folder)
    if (!project && this.deps.scratch(folder)) return NO_PROJECT
    const platform = this.deps.platform()
    if (project) {
      const key = (await known.keys).get(pathKey(project.path, platform))
      if (key) return { projectKey: key, projectName: project.name }
    }
    const name = project?.name ?? folderName(folder, platform)
    const id = pathKey(folder, platform)
    let other = known.others.get(id)
    if (!other) {
      other = resolvePortableProjectKey(
        { path: project?.path ?? folder, name },
        this.deps.projects(),
        known.repoId,
        platform,
      )
      known.others.set(id, other)
    }
    return { projectKey: await other, projectName: name }
  }

  /**
   * The keys of the projects as they are now. Once they are old they are read again, and what is
   * known serves until that is done, so an event that waits for a key seldom waits for a folder.
   */
  private current(): Known {
    const projects = this.deps.projects().map(({ path, name }) => ({ path, name }))
    const signature = JSON.stringify(projects.map(({ path, name }) => [path, name]))
    const now = this.now()
    const { known } = this
    if (known?.signature !== signature) return (this.known = this.read(projects, signature, now))
    if (now - known.at >= FRESH_MS) {
      known.at = now
      const next = this.read(projects, signature, now)
      void next.keys.then(() => {
        if (this.known === known) this.known = next
      })
    }
    return known
  }

  private read(projects: readonly NamedFolder[], signature: string, at: number): Known {
    const platform = this.deps.platform()
    const read = new Map<string, Promise<string | null>>()
    const repoId = (folder: string): Promise<string | null> => {
      let id = read.get(folder)
      if (!id) read.set(folder, (id = this.repoId(folder)))
      return id
    }
    return {
      signature,
      at,
      repoId,
      keys: buildPortableProjectIdentities(projects, repoId, platform).then(
        (identities) =>
          new Map(identities.map((item) => [pathKey(item.project.path, platform), item.activeKey])),
      ),
      others: new Map(),
    }
  }

  private readonly repoId = (folder: string): Promise<string | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), READ_MS)
    })
    const read = (this.deps.readRepoId ?? readGitOriginRepoId)(folder).catch(() => null)
    return Promise.race([read, late]).finally(() => clearTimeout(timer))
  }
}
