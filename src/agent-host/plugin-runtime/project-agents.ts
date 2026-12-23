// What an agent reads by itself in the folder it works in, to decide what it may do or to run
// something without asking: its settings, its servers, its hooks, extensions and plugins. Such a
// file can lift the limit the user set on what a plugin starts, so no file call changes one. What
// an agent is told there stays open: instructions, memory, and the skills, commands and roles that
// `agent-texts.ts` finds nothing in.
//
// An agent can be started in any folder of a project, so these names count at any depth.

import { readdir, readlink, stat } from 'node:fs/promises'
import path from 'node:path'
import { projectMcpConfigPaths } from '../marketplace/mcp-config-paths'
import { NOTICE_PLACES } from '../project-settings'
import { agentKeys, isSettings, runsByItself, WORKTREES_FOLDER } from './agent-keys'
import { depthInTexts, sharesTexts, textAt } from './agent-texts'
import { foldName } from './git-folder'

/** The folders agents have in a project besides the ones named as in the home folder. */
const MORE_FOLDERS: readonly string[] = ['.agent', '_agents', '_agent', '.windsurf']
/** Folders on the way to settings, where the rest of an agent's folder leads to none. */
const ON_THE_WAY: ReadonlySet<string> = new Set(['settings', 'config', 'agent', 'rules'])
/** What an agent is told, so a link to it changes nothing of what it may do. */
const TOLD: ReadonlySet<string> = new Set([
  'skills',
  'skill',
  'commands',
  'command',
  'agents',
  'memory',
  'prompts',
  WORKTREES_FOLDER,
])
/** Packages bring such files of their authors' along, and no agent is started in one. */
export const PACKAGES_FOLDER = 'node_modules'
/** How far in a project's folder a file of an agent is: `.kiro/settings/mcp.json`. */
const DEPTH = 3
/** How far below a folder of skills, commands or roles one of them is: `skills/pdf/SKILL.md`. */
const TEXT_DEPTH = 2
const ANY_AGENT = '.agents'
const LINKS_MAX = 40

const FOLDERS: ReadonlySet<string> = new Set([
  ...agentKeys('linux', '/', () => undefined).folders.flatMap(projectName),
  ...MORE_FOLDERS,
])
/** Files and folders by where they are in a project, by the first of their names. */
const PLACES = placesByFirst([
  ...projectMcpConfigPaths('/', 'linux').map((file) => file.path.slice(1)),
  ...Object.values(NOTICE_PLACES).flatMap((places) =>
    places.map(({ folder, only }) => (only ? `${folder}/${only}` : folder)),
  ),
  '.github/mcp.json',
  '.github/copilot/settings.json',
  '.github/copilot/settings.local.json',
])

/** An agent's folder in a project goes by its name in the home folder, or in `~/.config`. */
function projectName(folder: string): string[] {
  const names = folder.split('/').filter(Boolean)
  const name = names[0] === '.config' || names[0] === '.local' ? names.at(-1) : names[0]
  return name ? [(name.startsWith('.') ? name : `.${name}`).toLowerCase()] : []
}

function placesByFirst(files: readonly string[]): ReadonlyMap<string, readonly string[][]> {
  const places = new Map<string, string[][]>()
  for (const file of files) {
    const [first, ...rest] = file.toLowerCase().split('/')
    places.set(first!, [...(places.get(first!) ?? []), rest])
  }
  return places
}

/** Whether an agent reads what `names` lead to, each as `foldName` gives it, by itself. */
export function decides(names: readonly string[]): boolean {
  if (names.includes(PACKAGES_FOLDER)) return false
  return names.some((name, at) => {
    const rest = names.slice(at + 1)
    if (PLACES.get(name)?.some((place) => place.every((item, i) => item === rest[i]))) return true
    return FOLDERS.has(name) && rest.length > 0 && (isSettings(rest) || runsByItself(rest))
  })
}

/** Whether `names` are an agent's own folder, or one that such a file is in. */
function holdsThem(names: readonly string[]): boolean {
  return names.some((name, at) => {
    const rest = names.slice(at + 1)
    if (FOLDERS.has(name) && rest.length === 0) return true
    return PLACES.get(name)?.some(
      (place) => place.length > rest.length && rest.every((item, i) => item === place[i]),
    )
  })
}

/** Whether a folder that a link of these names leads to could have such a file in it. */
export function leads(names: readonly string[]): boolean {
  if (names.includes(PACKAGES_FOLDER)) return false
  if (holdsThem(names)) return true
  return names.some((name, at) => {
    const rest = names.slice(at + 1)
    return (
      FOLDERS.has(name) &&
      !rest.some((item) => TOLD.has(item)) &&
      !/\.mdc?$/.test(rest.at(-1) ?? '')
    )
  })
}

/**
 * The agents' folders that `names` lead into, each with the names from there on. In packages there
 * is none, while packages in one of them are as much in it as anything.
 */
export function agentFoldersOf(names: readonly string[]): [folder: string, rest: string[]][] {
  const packages = names.indexOf(PACKAGES_FOLDER)
  return names.flatMap((name, at) => {
    const its = (FOLDERS.has(name) || sharesTexts(name)) && (packages < 0 || at < packages)
    return its && at < names.length - 1 ? [[name, names.slice(at + 1)]] : []
  })
}

/**
 * What agents read directly in `folder`, by themselves or as a skill, a command or a role, and the
 * folders of theirs it is in. `own` is for a folder that is an agent's own, where only the texts
 * are looked for.
 */
async function entriesOf(folder: string, p: path.PlatformPath, own: boolean): Promise<string[]> {
  const found: string[] = []
  const look = async (at: string, above: readonly string[]): Promise<void> => {
    const entries = await readdir(at).catch(() => [])
    await Promise.all(
      entries.map(async (entry) => {
        const names = [...above, foldName(entry)]
        const [agent, rest] = agentFoldersOf(names)[0] ?? ['', []]
        const depth = depthInTexts(agent, rest)
        if (depth !== null) {
          // A skill is a folder with its text in it, and commands and roles can be in one too.
          if (depth < TEXT_DEPTH || textAt(agent, rest)) found.push(p.join(at, entry))
          if (depth < TEXT_DEPTH) await look(p.join(at, entry), names)
          return
        }
        const within = holdsThem(names) || (above.length > 0 && ON_THE_WAY.has(names.at(-1)!))
        if (own || (!within && !decides(names))) return
        found.push(p.join(at, entry))
        if (names.length < DEPTH) await look(p.join(at, entry), names)
      }),
    )
  }
  // As the folder of some agent, whichever it is.
  await look(folder, own ? [ANY_AGENT] : [])
  return found
}

/**
 * The other names of what agents read in some folders: where a link among those files leads, and
 * which file or folder each one is, for one that has two names or is mounted elsewhere.
 */
export class AgentLinks {
  private readonly paths = new Map<string, Set<string>>()
  private readonly ids = new Map<string, Set<string>>()
  private readonly looked = new Map<string, Promise<void>>()

  /** `real` gives a real path, also of what is not there yet. */
  constructor(
    private readonly p: path.PlatformPath,
    private readonly keyOf: (value: string) => string,
    private readonly real: (value: string) => Promise<string>,
  ) {}

  /** Looks at what is in the folder, unless it did before. */
  add(folder: string): Promise<void> {
    const key = this.keyOf(folder)
    const looked = this.looked.get(key) ?? this.look(folder, false)
    this.looked.set(key, looked)
    return looked
  }

  /** Looks at the skills, commands and roles in a folder that is an agent's own. */
  addAgent(folder: string): Promise<void> {
    return this.look(folder, true)
  }

  /** The names under which an agent finds what is at `name`, which is the file or folder `id`. */
  of(name: string, id: string | null = null): readonly string[] {
    const byPath = this.paths.get(this.keyOf(name))
    const byId = id === null ? undefined : this.ids.get(id)
    return byPath || byId ? [...(byPath ?? []), ...(byId ?? [])] : []
  }

  /** Whether a link leads an agent to something below `name`, also when nothing is there. */
  below(name: string): boolean {
    const folder = this.keyOf(name) + this.p.sep
    for (const place of this.paths.keys()) if (place.startsWith(folder)) return true
    return false
  }

  private async look(folder: string, own: boolean): Promise<void> {
    await Promise.all(
      (await entriesOf(folder, this.p, own)).map(async (entry) => {
        const [target, id] = await Promise.all([this.targetOf(entry), idOf(entry)])
        put(this.paths, this.keyOf(target), entry)
        if (id !== null) put(this.ids, id, entry)
      }),
    )
  }

  /** Where `entry` leads, also when nothing is there. */
  private async targetOf(entry: string): Promise<string> {
    let at = entry
    for (let i = 0; i < LINKS_MAX; i++) {
      const text = await readlink(at).catch(() => null)
      if (text === null) break
      at = this.p.resolve(await this.real(this.p.dirname(at)), text)
    }
    return this.real(at)
  }
}

function put(map: Map<string, Set<string>>, key: string, name: string): void {
  map.set(key, (map.get(key) ?? new Set()).add(name))
}

/** Which file or folder a path leads to; null when nothing is there. */
export async function idOf(target: string): Promise<string | null> {
  try {
    const info = await stat(target, { bigint: true })
    // Some network drives give no inode.
    return info.ino === 0n ? null : `${info.dev}:${info.ino}`
  } catch {
    return null
  }
}
