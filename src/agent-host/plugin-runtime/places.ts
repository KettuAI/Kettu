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
import { optionalText, text, type Args } from './args'
import { chosenFolder, type ChosenTarget } from './chosen-place'

export const ANYWHERE_PERMISSION = 'files.anywhere'
export const PLACE_KEYS = ['project', 'session'] as const
/** For the file calls, which also take what the user chose in a setting. */
export const FILE_PLACE_KEYS = [...PLACE_KEYS, 'setting'] as const
const NAME_CHARS = 4_096
export const PATH_CHARS = 4_096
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
    list?(projectPath: string): readonly { id: string }[]
    /** Which sessions plugins may know of: a Bot's private work is no place for them. */
    pluginSessions: { knows(sessionId: string): boolean }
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
    const project = optionalText(o, 'project', NAME_CHARS)
    const session = optionalText(o, 'session', NAME_CHARS)
    if (project !== undefined && session !== undefined) {
      throw new Error('Name a project or a session, not both')
    }
    if (project !== undefined) return this.project(project)
    return session === undefined ? null : this.session(session)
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
    const value = o.path
    if (value !== undefined && (typeof value !== 'string' || value.length > PATH_CHARS)) {
      throw new Error(`path must be text of at most ${PATH_CHARS} characters`)
    }
    const given = value ?? ''
    if (given.includes('\0')) throw new Error('path must not contain a NUL character')
    const place = (await this.setting(o, pluginId)) ?? (await this.named(o))
    const p = platform === 'win32' ? path.win32 : path.posix
    if (place) {
      if (
        (platform === 'win32' ? /^[\\/]/ : /^\//).test(given) ||
        isAbsolutePath(given, platform)
      ) {
        throw new Error(
          'path must be relative to the project, session or setting; leave those out for an absolute path',
        )
      }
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
    if (!isAbsolutePath(absolute, platform)) {
      throw new Error(
        given === ''
          ? 'Name a project or a session, and a path in it'
          : 'Name the project or the session the path is in',
      )
    }
    if (!permissions.includes(ANYWHERE_PERMISSION)) {
      throw new Error(
        `A path outside the projects needs the permission ${ANYWHERE_PERMISSION}; name a project or a session and a path in it`,
      )
    }
    // `\\server\share` signs in to that server, and `\\?\` and `\\.\` reach past the checks.
    if (platform === 'win32' && /^[\\/]{2}/.test(absolute)) {
      throw new Error('path must start with a drive letter: a network or device path is not taken')
    }
    const { root } = p.parse(p.normalize(absolute))
    const relative = segments(absolute.slice(root.length), platform).join('/')
    return { place: null, root, folders: [root], path: relative, shown: given }
  }

  private async setting(o: Readonly<Args>, pluginId: string | null): Promise<Place | null> {
    if (o.setting === undefined || pluginId === null) return null
    if (o.project !== undefined || o.session !== undefined) {
      throw new Error('Name a project, a session or a setting, only one of them')
    }
    return this.chosen(pluginId, text(o, 'setting', NAME_CHARS))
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
      const session = sessions.list?.(own).find(({ id }) => {
        const at = sessions.sessionFolder(id)
        return at !== null && pathKey(at, platform) === pathKey(folder, platform)
      })
      if (session) {
        return sessions.pluginSessions.knows(session.id) ? { session: session.id, path: '' } : null
      }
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

const RESERVED =
  /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|$)/i

/** A path's segments, or an error for one that the platform would read as something else. */
export function segments(value: string, platform: Platform): string[] {
  const windows = platform === 'win32'
  const parts = value.split(windows ? /[\\/]/ : '/').filter((part) => part !== '' && part !== '.')
  for (const part of parts) {
    if (part === '..') throw new Error('path must not contain ..')
    if (!windows) continue
    // A colon names a drive or a stream of the file, and Windows drops a dot or space at the end.
    if (/[<>:"|?*]/.test(part) || hasControl(part) || /[. ]$/.test(part) || RESERVED.test(part)) {
      throw new Error(`path has a name Windows does not take: ${part.slice(0, 100)}`)
    }
  }
  return parts
}

function hasControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) < 0x20) return true
  return false
}

/** Whether the real path `real` is one of `folders` or inside one. */
export function within(real: string, folders: readonly string[], platform: Platform): boolean {
  const key = pathKey(real, platform)
  return folders.some(
    (folder) => key === pathKey(folder, platform) || isInside(real, folder, platform),
  )
}
