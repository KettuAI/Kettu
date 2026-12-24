// Where a plugin's call works: a project of the user's, by the key that is the same on each of
// their computers or by its folder, the folder a session works in, what the user chose in one of
// the plugin's settings, or, for a plugin that may use files anywhere, a path of its own. What it
// names is found on this host here, and a path in it is read as the platform would, so that nothing
// in it leads elsewhere.

import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { canonicalizePath, folderName, isAbsolutePath, isInside, pathKey } from '../paths'
import {
  buildPortableProjectIdentities,
  readGitOriginRepoId,
  type PortableProjectIdentity,
} from '../portable-project-key'
import {
  checkAnywhere,
  checkRelative,
  pathOf,
  placeOf,
  segments as segmentsOf,
  type Args,
} from './args'
import type { PluginFilePlace } from '@shared/plugin-slot-content'
import { chosenFolder, type ChosenTarget } from './chosen-place'

/** A project's key follows its repository's address, which may change without a word to Kettu. */
const FRESH_MS = 10_000
/** Reading a project on a drive that does not answer never holds up the others. */
const READ_MS = 2_000

/** How a place is named back to the plugin, in answers and events. */
export type PlaceName = { project: string } | { session: string } | { setting: string }

export interface Place {
  name: PlaceName
  /** The real path of its folder. */
  root: string
  /** The folder and, for a project, the ones the user added to it: a link may lead from one to another. */
  folders: readonly string[]
  /** The name of the one file in `root` it stands for, when the user chose a file. */
  only?: string
  /**
   * As the user knows it, for the plugin's page and a report about it: for a session its project,
   * never its own title, which says what the user works on.
   */
  title: string
}

/** What a call names: a path in a place, or one anywhere on the computer. */
export interface Spot {
  /** Null for a path anywhere on the computer. */
  place: Place | null
  /** The real path of what `path` starts from. */
  root: string
  folders: readonly string[]
  /** The path below `root`, its segments joined with `/`; '' for `root` itself. */
  path: string
  /** As the plugin gave it, for its errors and answers. */
  shown: string
}

interface ProjectLike {
  path: string
  name: string
  folders?: readonly string[]
}

export interface PlacesParts {
  platform: Platform
  homeDir: string
  projects: {
    named(): readonly { path: string; name: string }[]
    find(folder: string): ProjectLike | undefined
  }
  sessions: {
    sessionFolder(sessionId: string): string | null
    /** The project of the session worktree at `folder`. */
    worktreeProject?(folder: string): string | null
    pluginSessions: {
      /** Which sessions plugins may know of: a Bot's private work is no place for them. */
      knows(sessionId: string): boolean
      /** The sessions of a project, a task's steps and a routine's runs too, and unknown ones. */
      within?(projectPath: string): readonly { id: string }[]
    }
  }
  /**
   * What a `folder` or `file` setting of a plugin holds; throws for any other key. Only the file
   * calls need it.
   */
  plugins?: { chosen(pluginId: string, key: string): ChosenTarget }
}

export interface PlacesOptions {
  readRepoId?(folder: string): Promise<string | null>
  now?(): number
}

type Identities = readonly PortableProjectIdentity[]

export class PluginPlaces {
  private known: { signature: string; at: number; identities: Promise<Identities> } | null = null

  constructor(
    private readonly parts: () => PlacesParts,
    private readonly options: PlacesOptions = {},
  ) {}

  /** The place `o` names with `project` or `session`; null when it names none. */
  async named(o: Readonly<Args>): Promise<Place | null> {
    const place = placeOf(o)
    if (place === null || place.kind === 'setting') return null
    return place.kind === 'project' ? this.project(place.name) : this.session(place.name)
  }

  /** The place `o` names, which must name one. */
  async required(o: Readonly<Args>): Promise<Place> {
    const place = await this.named(o)
    if (!place) throw new Error('Name a project or a session')
    return place
  }

  /** What the user chose in a setting of the plugin, as it is now. */
  async chosen(pluginId: string, key: string): Promise<Place> {
    const { platform, homeDir, plugins } = this.parts()
    if (!plugins) throw new Error('A setting names no place here')
    const target = plugins.chosen(pluginId, key)
    const { root, only } = await chosenFolder(key, target, homeDir, platform)
    const p = platform === 'win32' ? path.win32 : path.posix
    return {
      name: { setting: key },
      root,
      folders: [only === undefined ? root : p.join(root, only)],
      ...(only === undefined ? {} : { only }),
      title: folderName(root, platform),
    }
  }

  /**
   * The path `o` names: `path` below its project or session, or below the folder in a setting of
   * the plugin `pluginId`, or an absolute one for a plugin whose `permissions` hold the wider one.
   * `whole` lets it name the place's own folder, by leaving `path` out.
   */
  async spot(
    o: Readonly<Args>,
    permissions: readonly string[],
    { whole = false, pluginId = null as string | null } = {},
  ): Promise<Spot> {
    const { platform, homeDir } = this.parts()
    const given = pathOf(o)
    const place = (await this.setting(o, pluginId)) ?? (await this.named(o))
    const p = platform === 'win32' ? path.win32 : path.posix
    if (place) {
      checkRelative(given, platform === 'win32')
      const relative = segments(given, platform).join('/')
      const { only } = place
      if (only !== undefined) {
        if (relative !== '' && relative !== only) {
          throw new Error('The user chose a file in this setting: leave path out')
        }
        return { place, root: place.root, folders: place.folders, path: only, shown: only }
      }
      if (relative === '' && !whole) throw new Error('path must name a file or folder')
      const { root, folders } = place
      return { place, root, folders, path: relative, shown: relative === '' ? '.' : relative }
    }
    const home = /^~(?:$|[\\/])/.test(given)
    const absolute = home ? p.join(homeDir, given.slice(1)) : given
    checkAnywhere(given, isAbsolutePath(absolute, platform), permissions)
    // `\\server\share` signs in to that server, and `\\?\` and `\\.\` reach past the checks.
    if (platform === 'win32' && /^[\\/]{2}/.test(absolute)) {
      throw new Error('path must start with a drive letter: a network or device path is not taken')
    }
    const { root } = p.parse(p.normalize(absolute))
    const relative = segments(absolute.slice(root.length), platform).join('/')
    return { place: null, root, folders: [root], path: relative, shown: given }
  }

  private async setting(o: Readonly<Args>, pluginId: string | null): Promise<Place | null> {
    const place = placeOf(o)
    return place?.kind === 'setting' && pluginId !== null ? this.chosen(pluginId, place.name) : null
  }

  /** The key of the user's project whose folder, or added folder, is `folder`; null for none. */
  async keyOf(folder: string): Promise<string | null> {
    const { projects, platform } = this.parts()
    const project = projects.find(folder)
    if (!project) return null
    const key = pathKey(project.path, platform)
    const identities = await this.identities()
    return (
      identities.find((item) => pathKey(item.project.path, platform) === key)?.activeKey || null
    )
  }

  /**
   * How a plugin names `folder`: the project it is in, with the path below it, or the session whose
   * worktree it is; null for a folder of neither.
   */
  async nameOf(folder: string): Promise<(PlaceName & { path: string }) | null> {
    const { projects, sessions, platform } = this.parts()
    const p = platform === 'win32' ? path.win32 : path.posix
    const own = sessions.worktreeProject?.(folder)
    if (own) {
      const { pluginSessions } = sessions
      const here = (pluginSessions.within?.(own) ?? []).filter(({ id }) => {
        const at = sessions.sessionFolder(id)
        return at !== null && pathKey(at, platform) === pathKey(folder, platform)
      })
      const session = here.find(({ id }) => pluginSessions.knows(id))
      if (session) return { session: session.id, path: '' }
      if (here.length > 0) return null
    }
    const holder = this.holderOf(folder)
    const project = projects.find(folder)?.path ?? holder?.path
    const key = project === undefined ? null : await this.keyOf(project)
    if (key === null) return null
    const inside = holder && !projects.find(folder)
    return {
      project: key,
      path: inside ? p.relative(holder.path, folder).split(p.sep).join('/') : '',
    }
  }

  /**
   * How a plugin's file calls name the file at `file` below the open folder `folder`: in the session
   * whose folder it is, or in its project. Each name is resolved as the calls would before it is
   * given, so it leads to this very file or is not given at all. A folder the user added to a project
   * has no name but its own path, which only a plugin that may see `paths` is told; a session that
   * plugins may not know of is never named.
   */
  async fileAt(
    folder: string,
    file: string,
    { paths, sessionId }: { paths: boolean; sessionId?: string },
  ): Promise<PluginFilePlace | null> {
    const { projects, sessions, platform } = this.parts()
    const p = platform === 'win32' ? path.win32 : path.posix
    const root = await this.real(folder)
    if (root === null) return null
    const below = (base: string): string => p.relative(base, folder).split(p.sep).join('/')
    const leads = async (name: { project: string } | { session: string }, inner: string) => {
      const place = await this.named(name).catch(() => null)
      const found = place && (await this.real(p.join(place.root, inner)))
      if (!found || pathKey(found, platform) !== pathKey(root, platform)) return null
      return { ...name, path: inner === '' ? file : `${inner}/${file}` }
    }
    const inSession = async (owner: string): Promise<PluginFilePlace | null> => {
      const ids = sessions.pluginSessions.within?.(owner).map(({ id }) => id) ?? []
      for (const id of sessionId === undefined ? ids : [sessionId, ...ids]) {
        const at = sessions.pluginSessions.knows(id) ? sessions.sessionFolder(id) : null
        if (at === null || !within(folder, [at], platform)) continue
        const place = await leads({ session: id }, below(at))
        if (place) return place
      }
      return null
    }
    const worktreeOf = sessions.worktreeProject?.(folder)
    if (worktreeOf) return inSession(worktreeOf)
    const holder = this.holderOf(folder)
    const key = holder && (await this.keyOf(holder.path))
    return (
      (key ? await leads({ project: key }, below(holder.path)) : null) ??
      (paths && projects.find(folder) ? await leads({ project: folder }, '') : null) ??
      inSession(folder)
    )
  }

  private real(folder: string): Promise<string | null> {
    return canonicalizePath(folder, this.parts().platform, (at) => realpath(at)).catch(() => null)
  }

  /**
   * What the user calls a folder they work in: its project, or its own name when it is in none. The
   * folder of a worktree is often named after what is done in it, so it goes by its project.
   */
  titleOf(folder: string): string {
    const { projects, sessions, platform } = this.parts()
    const source = sessions.worktreeProject?.(folder) ?? folder
    const project = projects.find(source)
    if (project) return this.titleIn(project, source)
    return this.holderOf(source)?.name ?? folderName(source, platform)
  }

  /** The name of the project, with that of the folder for one the user added to it. */
  private titleIn({ path: main, name }: { path: string; name: string }, folder: string): string {
    const { platform } = this.parts()
    return pathKey(main, platform) === pathKey(folder, platform)
      ? name
      : `${name}: ${folderName(folder, platform)}`
  }

  /** The project `folder` is in, the innermost of several. */
  private holderOf(folder: string): { path: string; name: string } | undefined {
    const { projects, platform } = this.parts()
    return projects
      .named()
      .filter((project) => within(folder, [project.path], platform))
      .sort((a, b) => b.path.length - a.path.length)[0]
  }

  private async session(id: string): Promise<Place> {
    const { sessions } = this.parts()
    const folder = sessions.pluginSessions.knows(id) ? sessions.sessionFolder(id) : null
    if (folder === null) throw new Error('There is no such session')
    const root = await this.folder(folder, "The session's folder is not there any more")
    return { name: { session: id }, root, folders: [root], title: this.titleOf(folder) }
  }

  private async project(value: string): Promise<Place> {
    const { projects, platform } = this.parts()
    const p = platform === 'win32' ? path.win32 : path.posix
    let folder: string
    if (isAbsolutePath(value, platform)) {
      folder = p.resolve(value)
      if (!projects.find(folder)) {
        const real = await canonicalizePath(folder, platform, (at) => realpath(at)).catch(
          () => null,
        )
        if (real === null || !projects.find(real)) {
          throw new Error('No project of the user has this folder')
        }
        folder = real
      }
    } else {
      folder = this.byKey(value, await this.identities()).project.path
    }
    const project = projects.find(folder)
    if (!project) throw new Error('There is no such project')
    const root = await this.folder(folder, "The project's folder is not there now")
    const folders = new Map([[pathKey(root, platform), root]])
    for (const item of [project.path, ...(project.folders ?? [])]) {
      const real = await canonicalizePath(item, platform, (at) => realpath(at)).catch(() => null)
      if (real !== null) folders.set(pathKey(real, platform), real)
    }
    return {
      name: { project: (await this.keyOf(project.path)) ?? value },
      root,
      folders: [...folders.values()],
      title: this.titleIn(project, folder),
    }
  }

  private byKey(key: string, identities: Identities): PortableProjectIdentity {
    const active = identities.filter((item) => item.activeKey === key)
    // A key from before another project of the same name came, or from another computer.
    const found =
      active.length > 0
        ? active
        : identities.filter((item) => item.baseKey === key || item.disambiguatedKeys.has(key))
    if (found.length === 0) throw new Error('There is no such project')
    if (found.length > 1) {
      throw new Error('Several projects go by this key now; read the key of the one you mean again')
    }
    return found[0]!
  }

  private async folder(value: string, gone: string): Promise<string> {
    const real = await canonicalizePath(value, this.parts().platform, (at) => realpath(at)).catch(
      () => null,
    )
    if (real === null || !(await stat(real).catch(() => null))?.isDirectory()) throw new Error(gone)
    return real
  }

  /** What each project goes by, read again once one changed or they are old. */
  private identities(): Promise<Identities> {
    const { projects, platform } = this.parts()
    const named = projects.named()
    const signature = JSON.stringify(named.map(({ path: at, name }) => [at, name]))
    const now = (this.options.now ?? Date.now)()
    if (this.known?.signature === signature && now - this.known.at < FRESH_MS) {
      return this.known.identities
    }
    const identities = buildPortableProjectIdentities(named, this.repoId, platform)
    this.known = { signature, at: now, identities }
    return identities
  }

  private readonly repoId = (folder: string): Promise<string | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), READ_MS)
    })
    const read = (this.options.readRepoId ?? readGitOriginRepoId)(folder).catch(() => null)
    return Promise.race([read, late]).finally(() => clearTimeout(timer))
  }
}

/** A path's segments, or an error for one that the platform would read as something else. */
export function segments(value: string, platform: Platform): string[] {
  return segmentsOf(value, platform === 'win32')
}

/** Whether the real path `real` is one of `folders` or inside one. */
export function within(real: string, folders: readonly string[], platform: Platform): boolean {
  const key = pathKey(real, platform)
  return folders.some(
    (folder) => key === pathKey(folder, platform) || isInside(real, folder, platform),
  )
}
