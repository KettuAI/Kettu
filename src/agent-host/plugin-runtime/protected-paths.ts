// What no plugin's file call reaches, whatever the plugin may do: Kettu's own data with the other
// plugins in it, the keys and sign-ins of Kettu, the agents, browsers and the tools developers sign
// in to, and the system's key stores. What starts programs by itself can be read but not changed,
// and so can what an agent reads by itself in a project to decide what it may do. A skill, a
// command or a role can be changed, but not to one that an agent acts on without asking.
//
// One folder can have several names that `realpath` keeps apart: a bind mount on Linux, or on
// macOS the one below `/System/Volumes/Data`. So a path is compared by each name it has: its own,
// and what it is called from every folder above it that is known by another one.

import { lstat, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { KETTU_HOME_FOLDER } from '@shared/storage'
import { getEnv, type Env } from '../find-command'
import { canonicalizePath } from '../paths'
import { agentKeys, keepsKeys, runsByItself, WORKTREES_FOLDER } from './agent-keys'
import { depthInTexts, grantAt, textAt, type AgentText } from './agent-texts'
import { closedPlaces, SECOND_NAMES, startPlaces, untouchedPlaces } from './closed-places'
import { NamesByNumber, numberOf } from './file-numbers'
import { foldName, isGitName } from './git-folder'
import { agentFoldersOf, AgentLinks, decides, leads, PACKAGES_FOLDER } from './project-agents'

export interface ProtectedPathsDeps {
  platform: Platform
  /** The user's home folder. */
  home: string
  /** The folder of this Kettu's own data. */
  userDataPath: string
  /** The user's environment, which can move the folders. */
  env(): Env
  /** The configuration folders of the agents, as each one resolves its own. */
  agentFolders(): readonly string[]
  /** The folders of the user's projects. */
  projectFolders(): readonly string[]
}

/** The folders of the project or session a call works in; null for one that names its own path. */
export type Reach = readonly string[] | null

/** Paths by what `keyOf` makes of them. */
type Places = ReadonlyMap<string, string>

/** Everything here is there by its given and by its real name. */
interface Known {
  at: number
  /** Folders and files nothing below which is reachable. */
  closed: Places
  /** The ones among them that are never looked at. */
  untouched: Places
  /** Agents' folders, in which only what `keepsKeys` and `runsByItself` say is closed. */
  agents: Places
  /** Folders inside a closed one that are open: the worktrees of sessions. */
  open: Places
  /** What starts programs by itself, where it always is. */
  starts: Places
  /** The same where a variable or a link puts it. */
  moved: Places
  homes: readonly string[]
  /** Where the folders of sessions without a project are. */
  scratch: readonly string[]
  /** The real names of what is closed and of every folder above it. */
  names: NamesByNumber
  /** What agents read in the user's projects, looked for once a call changes something. */
  projects(): Promise<AgentLinks>
}

/** Why a folder cannot be moved, copied or deleted as a whole. */
export type Held = 'closed' | 'starts'

/** What a link does with the entry it stands for: a call puts it somewhere, or takes it away. */
export type LinkMove = 'comes' | 'goes'

/** Why an entry cannot come to a place: for a text of an agent, which file it is and what it has. */
export type Refusal = 'closed' | { file: string; grant: string }

/** An entry that `deep` comes to. */
interface Entry {
  real: string
  link: boolean
  folder: boolean
}

const FRESH_MS = 5_000
/** Looking at a project on a drive that does not answer never holds up the others. */
const PROJECT_MS = 2_000
export const PROTECTED_MESSAGE =
  "is not open to plugins: it is in Kettu's own data, or where the computer, a browser, an agent or a tool keeps keys and sign-ins"
export const STARTS_MESSAGE =
  'cannot be changed by a file call: the system, a shell, Git or an agent runs what is in it. A plugin that needs to change it uses process.run'
export const DECIDES_MESSAGE =
  'cannot be changed by a file call: an agent reads it by itself to decide what it may do or to run something, without asking the user. A plugin that needs to change it uses process.run'

export class ProtectedPaths {
  private known: Promise<Known> | null = null
  private readonly names: Names

  constructor(private readonly deps: ProtectedPathsDeps) {
    this.names = new Names(deps.platform)
  }

  /** A look at many paths at once, for one call: each folder above them is looked at once. */
  async look(): Promise<Look> {
    return new Look(await this.read(), this.names, this.agentLinks())
  }

  private agentLinks(): AgentLinks {
    return new AgentLinks(this.names.p, (value) => this.names.keyOf(value), this.realPaths())
  }

  private read(): Promise<Known> {
    const { known } = this
    const next = (async (): Promise<Known> => {
      const before = await known?.catch(() => null)
      return before && Date.now() - before.at < FRESH_MS ? before : this.find()
    })()
    this.known = next
    return next
  }

  private async find(): Promise<Known> {
    const { platform, home, userDataPath } = this.deps
    const { p } = this.names
    const env = this.deps.env()
    const of = { platform, home, env }
    const real = this.realPaths()
    const both = async (paths: readonly string[]): Promise<string[]> => [
      ...new Set([...paths, ...(await Promise.all(paths.map(real)))]),
    ]
    const keys = agentKeys(platform, home, (name) => getEnv(env, name, platform))
    const homes = await both([home])
    const closed = await both([userDataPath, ...closedPlaces(of), ...keys.files])
    // One that holds the home folder would close files of these names in every project.
    const agents = (await both([...keys.folders, ...this.deps.agentFolders()])).filter(
      (folder) => !homes.some((item) => this.names.holds(folder, item)),
    )
    const { usual, moved } = startPlaces(of)
    const starts = homes.flatMap((item) => startPlaces({ ...of, home: item }).usual)
    const elsewhere = await both([...usual, ...moved])
    const untouched = homes.flatMap((item) => untouchedPlaces({ ...of, home: item }))
    const places = (paths: readonly string[]): Places =>
      new Map(paths.map((item) => [this.names.keyOf(item), item]))
    return {
      at: Date.now(),
      closed: places([...closed, ...untouched]),
      untouched: places(untouched),
      agents: places(agents),
      open: places(await both([p.join(home, KETTU_HOME_FOLDER, WORKTREES_FOLDER)])),
      starts: places(starts),
      moved: places(elsewhere),
      homes,
      scratch: await both([p.join(userDataPath, 'scratch')]),
      // Of what starts programs only the folders it is in: a file of the user's dotfiles that is
      // linked there twice stays the project's own.
      names: await this.realNames(
        [...closed, ...agents, ...starts.map((item) => p.dirname(item))],
        real,
      ),
      projects: this.projects(this.deps.projectFolders(), agents),
    }
  }

  private projects(
    folders: readonly string[],
    agents: readonly string[],
  ): () => Promise<AgentLinks> {
    let found: Promise<AgentLinks> | undefined
    const find = async (): Promise<AgentLinks> => {
      const links = this.agentLinks()
      await Promise.all([
        ...folders.map((folder) => inTime(links.add(folder))),
        ...agents.map((folder) => inTime(links.addAgent(folder))),
      ])
      return links
    }
    return () => (found ??= find())
  }

  /** Gives the real path of each path, and of the folders above one that is not there yet. */
  private realPaths(): (value: string) => Promise<string> {
    const { p } = this.names
    const seen = new Map<string, Promise<string>>()
    const find = async (value: string): Promise<string> => {
      const real = await canonicalizePath(value, this.deps.platform, (at) => realpath(at)).catch(
        () => null,
      )
      if (real !== null) return real
      const above = p.dirname(value)
      return above === value ? value : p.join(await get(above), p.basename(value))
    }
    const get = (value: string): Promise<string> => {
      const found = seen.get(value) ?? find(value)
      seen.set(value, found)
      return found
    }
    return get
  }

  private async realNames(
    paths: readonly string[],
    real: (value: string) => Promise<string>,
  ): Promise<NamesByNumber> {
    const { p } = this.names
    const all = new Set<string>()
    for (const item of await Promise.all(paths.map(real))) {
      for (let at = item; !all.has(at); at = p.dirname(at)) all.add(at)
    }
    const names = new NamesByNumber()
    await Promise.all(
      [...all].map(async (item) => {
        const file = await numberOf(item)
        if (file) names.add(file, item)
      }),
    )
    return names
  }
}

/** The paths of one call, compared with what is closed. */
export class Look {
  private readonly seen = new Map<string, Promise<readonly string[]>>()
  /** The other names of what agents read in the user's projects, once a change asks for them. */
  private projects: AgentLinks | null = null
  private readonly learned = new Set<string>()

  constructor(
    private readonly known: Known,
    private readonly names: Names,
    /** The same in the folders this call works in. */
    private readonly links: AgentLinks,
  ) {}

  /**
   * Whether the real path `real` is closed. `own` is the folder of the project or session the call
   * works in, which may itself be inside a closed one.
   */
  async closes(real: string, own: string | null = null): Promise<boolean> {
    const root = this.openRoot(own)
    if (this.closed(real, root)) return true
    return (await this.every(real)).some((name) => this.closed(name, root))
  }

  /** The same without asking which file `real` itself is, for a long list of names alone. */
  async closesName(real: string, own: string | null = null): Promise<boolean> {
    const root = this.openRoot(own)
    return (await this.fromAbove(real)).some((name) => this.closed(name, root))
  }

  /** Whether a change at the real path `real` could have a program run that nobody started. */
  async starts(real: string, reach: Reach): Promise<boolean> {
    const moved = this.reachesMoved(reach)
    return (await this.every(real)).some((name) => this.starting(name, moved))
  }

  /** Whether an agent that works in a project reads what is at `real` by itself. */
  async decides(real: string, reach: Reach): Promise<boolean> {
    await this.learn(real, reach)
    return (await this.every(real)).some((name) => this.deciding(name))
  }

  /** As which skills, commands and roles agents find a file at `real`. */
  async texts(real: string, reach: Reach): Promise<AgentText[]> {
    await this.learn(real, reach)
    return this.textsOf(await this.every(real))
  }

  /**
   * Whether the folder at `real` holds something closed, so that moving, copying or deleting it as
   * a whole would take that along. With `reach`, which is for a change, also whether it holds what
   * starts programs or an agent reads by itself. A closed folder that is mounted further inside is
   * not looked for: it goes along with a move, and is as closed where it comes to, while a copy
   * looks at each entry it comes to.
   */
  async holds(real: string, reach?: Reach): Promise<Held | null> {
    const { closed, untouched, agents, starts, moved } = this.known
    const change = reach !== undefined
    if (change) await this.learn(real, reach)
    const names = await this.every(real)
    const keys = names.map((name) => this.names.keyOf(name))
    const kinds: [Places, Held][] = [
      [closed, 'closed'],
      [agents, 'closed'],
    ]
    if (change) kinds.push([starts, 'starts'])
    if (change && this.reachesMoved(reach)) kinds.push([moved, 'starts'])
    for (const [places, held] of kinds) {
      for (const [key, place] of places) {
        if (!keys.some((name) => this.names.under(name, key))) continue
        if (untouched.has(key) || (await exists(place))) return held
      }
    }
    // Further in, a key can be anywhere in an agent's folder, and what an agent reads anywhere.
    const inAgent = names.some((name) => this.inAgent(name))
    if (!inAgent && !change) return null
    let held: Held | null = null
    await this.deep(real, names, inAgent, (below, { link }) =>
      below.some((name) => {
        if (inAgent && this.closed(name, null)) held = 'closed'
        else if (change && ((inAgent && this.starting(name, false)) || this.deciding(name, link))) {
          held = 'starts'
        }
        return held !== null
      }),
    )
    return held
  }

  /**
   * Whether an entry at `target` is closed there, starts programs or is read by an agent by itself.
   * A `link` stands for all it leads to, so none may come or go where a folder with such an entry
   * would be either, nor come among the skills, commands and roles, which are read when they come.
   */
  async lands(target: string, reach: Reach, link: LinkMove | null = null): Promise<boolean> {
    await this.learn(target, reach)
    const names = this.linked(await this.fromAbove(target))
    return names.some((name) => this.refuses(name, reach, link))
  }

  /** Why the file or folder at `real` cannot be put at `target`; null when it can. */
  async brings(
    real: string,
    target: string,
    reach: Reach,
    { folder }: { folder: boolean },
  ): Promise<Refusal | null> {
    await this.learn(target, reach)
    const names = this.linked(await this.fromAbove(target))
    const read: { file: string; texts: AgentText[] }[] = []
    const refused = (below: readonly string[], entry: Entry): boolean => {
      if (below.some((name) => this.refuses(name, reach, entry.link ? 'comes' : null))) return true
      const texts = entry.folder ? [] : this.textsOf(below)
      if (texts.length > 0) read.push({ file: entry.real, texts })
      return false
    }
    const whole = names.some((name) => this.inAgent(name) || this.over(name))
    const closed = folder
      ? await this.deep(real, names, whole, refused)
      : refused(names, { real, link: false, folder })
    if (closed) return 'closed'
    for (const { file, texts } of read) {
      const grant = await grantAt(file, texts)
      if (grant !== null) return { file, grant }
    }
    return null
  }

  /**
   * Finds by which other names an agent reaches something: ones in the folders above `real`, in
   * those the call works in, and in the user's projects. What is outside the folders of the call is
   * looked at again only once `known` is old.
   */
  private async learn(real: string, reach: Reach): Promise<void> {
    const { p } = this.names
    const projects = (this.projects ??= await this.known.projects())
    const folders = new Set(reach ?? [])
    for (let at = real; at !== p.dirname(at);) {
      at = p.dirname(at)
      folders.add(at)
    }
    const added = [...folders].filter((folder) => !this.learned.has(folder))
    if (added.length === 0) return
    await Promise.all(
      added.map((folder) => {
        const own = reach?.some((root) => this.names.holds(root, folder))
        return (own ? this.links : projects).add(folder)
      }),
    )
    for (const folder of added) this.learned.add(folder)
    // What was found before may have another name now.
    this.seen.clear()
  }

  /** The names with the ones by which an agent reaches the same, `file` when that is given. */
  private linked(names: readonly string[], file: readonly string[] = []): readonly string[] {
    const { projects } = this
    if (!projects) return names
    const more = names.flatMap((name) => [...this.links.of(name), ...projects.of(name)])
    more.push(...file)
    return more.length > 0 ? [...new Set([...names, ...more])] : names
  }

  private refuses(name: string, reach: Reach, link: LinkMove | null): boolean {
    const own = reach?.find((folder) => this.names.holds(folder, name)) ?? null
    return (
      this.closed(name, this.openRoot(own)) ||
      this.starting(name, this.reachesMoved(reach)) ||
      this.deciding(name, link !== null) ||
      (link !== null && this.over(name)) ||
      (link === 'comes' && (this.amongTexts(name) || this.ledBelow(name)))
    )
  }

  private textsOf(names: readonly string[]): AgentText[] {
    return names.flatMap((name) =>
      this.agentsAbove(name).flatMap(([folder, rest]) => textAt(folder, rest) ?? []),
    )
  }

  /** Whether a link of an agent leads to something below the name. */
  private ledBelow(name: string): boolean {
    return this.links.below(name) || (this.projects?.below(name) ?? false)
  }

  /** Whether the name is a folder of skills, commands or roles, or in one. */
  private amongTexts(name: string): boolean {
    return this.agentsAbove(name).some(([folder, rest]) => depthInTexts(folder, rest) !== null)
  }

  /** The agents' folders the name is in, each with the names from there on. */
  private agentsAbove(name: string): [folder: string, rest: string[]][] {
    const { p } = this.names
    const found = agentFoldersOf(this.names.partsOf(name))
    const key = this.names.keyOf(name)
    for (let at = p.dirname(key); at !== p.dirname(at); at = p.dirname(at)) {
      if (!this.known.agents.has(at)) continue
      found.push([foldName(p.basename(at)), p.relative(at, key).split(p.sep).map(foldName)])
    }
    return found
  }

  private deciding(name: string, link = false): boolean {
    const names = this.names.partsOf(name)
    return decides(names) || (link && leads(names))
  }

  /** Whether one of the places is at the name or below it. */
  private over(name: string): boolean {
    const { closed, agents, starts, moved } = this.known
    const key = this.names.keyOf(name)
    return [closed, agents, starts, moved].some((places) => {
      for (const place of places.keys()) if (this.names.under(key, place)) return true
      return false
    })
  }

  /**
   * Whether `test` holds for an entry below the folder at `real`, which goes by `names`. Unless
   * `whole`, packages and Git's own folders are left out, in which no agent reads anything, but not
   * the packages in a skill.
   */
  private async deep(
    real: string,
    names: readonly string[],
    whole: boolean,
    test: (names: readonly string[], entry: Entry) => boolean,
  ): Promise<boolean> {
    const { p } = this.names
    for (const entry of await readdir(real, { withFileTypes: true })) {
      const below = this.linked(names.map((name) => p.join(name, entry.name)))
      const at = p.join(real, entry.name)
      const folder = entry.isDirectory()
      if (test(below, { real: at, link: entry.isSymbolicLink(), folder })) return true
      if (!folder) continue
      if (!whole && isGitName(entry.name)) continue
      if (!whole && entry.name === PACKAGES_FOLDER && !below.some((n) => this.amongTexts(n))) {
        continue
      }
      if (await this.deep(at, below, whole, test)) return true
    }
    return false
  }

  private closed(name: string, root: string | null): boolean {
    const { p } = this.names
    const { closed, agents, open } = this.known
    const key = this.names.keyOf(name)
    for (let at = key; ;) {
      if (at === root || open.has(at)) return false
      if (closed.has(at)) return true
      if (agents.has(at) && at !== key && keepsKeys(p.relative(at, key).split(p.sep))) return true
      const above = p.dirname(at)
      if (above === at) return false
      at = above
    }
  }

  private starting(name: string, alsoMoved: boolean): boolean {
    const { p } = this.names
    const { agents, starts, moved } = this.known
    const key = this.names.keyOf(name)
    for (let at = key; ;) {
      if (starts.has(at) || (alsoMoved && moved.has(at))) return true
      if (agents.has(at) && at !== key && runsByItself(p.relative(at, key).split(p.sep))) {
        return true
      }
      const above = p.dirname(at)
      if (above === at) return false
      at = above
    }
  }

  /** Whether the name is inside an agent's folder, in what is the agent's own there. */
  private inAgent(name: string): boolean {
    const { p } = this.names
    const key = this.names.keyOf(name)
    for (let at = p.dirname(key); ;) {
      if (this.known.agents.has(at)) {
        return !p.relative(at, key).split(p.sep).includes(WORKTREES_FOLDER)
      }
      const above = p.dirname(at)
      if (above === at) return false
      at = above
    }
  }

  /**
   * Whether the places that a variable or a link moved count too. A project they were moved to is
   * the user's own dotfiles, which stay open in it.
   */
  private reachesMoved(reach: Reach): boolean {
    return (
      reach === null ||
      reach.some((folder) => this.known.homes.some((home) => this.names.holds(folder, home)))
    )
  }

  /**
   * The folder a call works in, when it is open although it is inside a closed one: a session's in
   * Kettu's data, or a project the user opened by a Mac's second name for it.
   */
  private openRoot(own: string | null): string | null {
    if (own === null) return null
    const key = this.names.keyOf(own)
    const inside = [...this.known.scratch, ...SECOND_NAMES].some((folder) => {
      const around = this.names.keyOf(folder)
      return key !== around && this.names.under(around, key)
    })
    return inside ? key : null
  }

  /** Every name `real` goes by. */
  private async every(real: string): Promise<readonly string[]> {
    const file = await numberOf(real)
    const names = await this.fromAbove(real)
    if (!file) return this.linked(names)
    const known = await this.known.names.of(file)
    const { links, projects } = this
    const read = projects ? await Promise.all([links.ofFile(file), projects.ofFile(file)]) : []
    return this.linked([...new Set([...names, ...known])], read.flat())
  }

  /** The names it has from the folder it is in. */
  private async fromAbove(real: string): Promise<readonly string[]> {
    const { p } = this.names
    const folder = p.dirname(real)
    if (folder === real) return [real]
    let names = this.seen.get(folder)
    if (!names) {
      names = this.every(folder)
      this.seen.set(folder, names)
    }
    const name = p.basename(real)
    return (await names).map((item) => p.join(item, name))
  }
}

/** Compares names by the platform's rules: case does not count on Windows and most Macs. */
class Names {
  readonly p: path.PlatformPath

  constructor(private readonly platform: Platform) {
    this.p = platform === 'win32' ? path.win32 : path.posix
  }

  keyOf(value: string): string {
    // Resolving takes a separator at the end away.
    const plain = this.p.resolve(value)
    return this.platform === 'linux' ? plain : foldName(plain)
  }

  /** The names a path is made of, compared without case everywhere: a disk may ignore it. */
  partsOf(value: string): string[] {
    return this.p.resolve(value).split(this.p.sep).filter(Boolean).map(foldName)
  }

  /** Whether `inner` is `outer` or below it. */
  holds(outer: string, inner: string): boolean {
    return this.under(this.keyOf(outer), this.keyOf(inner))
  }

  /** The same for two that are keys already. */
  under(outer: string, inner: string): boolean {
    return (
      inner === outer || inner.startsWith(outer.endsWith(this.p.sep) ? outer : outer + this.p.sep)
    )
  }
}

/** Waits for `done`, but not longer than one project may take. */
async function inTime(done: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, PROJECT_MS)
  })
  await Promise.race([done, late]).finally(() => clearTimeout(timer))
}

function exists(target: string): Promise<boolean> {
  return lstat(target).then(
    () => true,
    () => false,
  )
}
