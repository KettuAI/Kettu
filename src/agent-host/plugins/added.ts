// What a plugin's script adds while it runs, beside what its package holds: MCP servers, skills
// and slash commands. Each goes through the check a package's own goes through, is kept by the id
// the plugin's items have, so the user picks its agents and switches it in the same places, and
// lives as long as the plugin: off with it, applied again to each new version, gone with it.

import { mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { redactLogText } from '@shared/log/process-log'
import { SKILL_NAME, serverName, type MarketServer, type MarketSkill } from '@shared/marketplace'
import { PLUGIN_ITEM_NAME, pluginItemId, type PluginAdded, type PluginItem } from '@shared/plugins'
import { COMMAND_FILE_BYTES, parseCommand } from '../commands/format'
import { HostError } from '../errors'
import { tEnglish } from '../i18n'
import { logText } from '../localized-error'
import { grantIn, textAt } from '../plugin-runtime/agent-texts'
import { foldName } from '../plugin-runtime/git-folder'
import { SKILL_FILE, SKILL_MD_BYTES, skillFields } from '../marketplace/skill-catalog'
import { recoverFolders, removeFolder, replaceFolder } from '../replace-folder'
import type { LogFn } from '../storage'
import { packagePath } from './manifest'
import { parseServer, serverSpec, type DeclaredSettings, type PortableServer } from './mcp'
import {
  PACKAGE_LIMITS,
  readPackageFolder,
  safePackagePath,
  type PackageFile,
  type PluginPackage,
} from './package'
import type { PluginRecord } from './store'
import { registered, registrationAccess, rememberRemoval, serverSwitch } from './install-undo'

export const EXTENSION_PERMISSION = 'extensions.register'
export const EXTENSION_KINDS = ['mcp', 'skill', 'command'] as const
export type ExtensionKind = (typeof EXTENSION_KINDS)[number]

/** What the plugin's record keeps of what its script added; the files are in its folder. */
export interface AddedExtensions {
  /** As the script gave them, checked again for each version of the package. */
  servers: { name: string; entry: Record<string, unknown> }[]
  skills: { name: string; description: string }[]
  commands: { name: string; description: string }[]
}

/** An item as `extensions.list` gives it. */
export interface AddedItem {
  kind: ExtensionKind
  name: string
  description: string
  /** For a server: how it is reached, and its command line or URL. */
  type?: PortableServer['type']
  runs?: string
  /** Whether the user has it on, and the agents they give it to; a command goes to every agent. */
  on: boolean
  agents: 'all' | string[]
}

type NamedSkill = { name: string; description: string; files: PackageFile[] }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reads the record's `added` back from its file, leaving out what does not read. */
export function addedOf(value: unknown): AddedExtensions | undefined {
  if (!record(value)) return undefined
  const rows = (list: unknown, name: RegExp): Record<string, unknown>[] =>
    Array.isArray(list)
      ? list.filter((row) => record(row) && typeof row.name === 'string' && name.test(row.name))
      : []
  const described = (list: unknown, name: RegExp): { name: string; description: string }[] =>
    rows(list, name).map((row) => ({
      name: row.name as string,
      description: typeof row.description === 'string' ? row.description : '',
    }))
  const added: AddedExtensions = {
    servers: rows(value.servers, PLUGIN_ITEM_NAME).flatMap((row) =>
      record(row.entry) ? [{ name: row.name as string, entry: row.entry }] : [],
    ),
    skills: described(value.skills, SKILL_NAME),
    commands: described(value.commands, PLUGIN_ITEM_NAME),
  }
  return empty(added) ? undefined : added
}

function empty(added: AddedExtensions): boolean {
  return added.servers.length + added.skills.length + added.commands.length === 0
}

function refused(what: string, why: string): HostError {
  return new HostError('invalid_params', `Kettu does not take ${what}: ${why}`)
}

/** A server the script gives, checked as one of its package's `mcp.json` is. */
async function checkServer(
  name: string,
  entry: Record<string, unknown>,
  root: string,
  settings: DeclaredSettings,
): Promise<PortableServer> {
  const inner = packagePath(entry.command)
  const bundled =
    inner !== null &&
    (await stat(path.join(root, ...inner.split('/'))).then(
      (info) => info.isFile(),
      () => false,
    ))
  const read = parseServer(name, entry, bundled ? [{ path: inner }] : [], settings, tEnglish)
  if (typeof read === 'string') throw refused(`the MCP server "${name}"`, read)
  return read
}

function checkSkill(files: readonly PackageFile[], fallback: string): NamedSkill {
  let bytes = 0
  const seen = new Set<string>()
  for (const file of files) {
    const key = file.path.normalize('NFC').toLowerCase()
    if (!safePackagePath(file.path) || seen.has(key)) {
      throw refused(
        'the skill',
        `${file.path.slice(0, 200)} is not a path it may have, or is twice`,
      )
    }
    seen.add(key)
    bytes += file.data.length
  }
  if (files.length > PACKAGE_LIMITS.files || bytes > PACKAGE_LIMITS.bytes) {
    throw refused('the skill', 'it is larger than a plugin may be')
  }
  const main = files.find((file) => file.path === SKILL_FILE)
  if (!main) throw refused('the skill', `it has no ${SKILL_FILE}`)
  try {
    const text = main.data.subarray(0, SKILL_MD_BYTES).toString('utf8')
    return { ...skillFields(text, fallback), files: [...files] }
  } catch (error) {
    throw refused('the skill', logText(error))
  }
}

function checkCommand(name: string, text: string): { name: string; description: string } {
  const what = `the command "${name}"`
  if (!PLUGIN_ITEM_NAME.test(name)) throw refused(what, tEnglish('plugins.reason.name'))
  if (Buffer.byteLength(text) > COMMAND_FILE_BYTES) {
    throw refused(what, tEnglish('plugins.reason.tooLarge'))
  }
  const parsed = parseCommand(text)
  if (!parsed.ok) throw refused(what, parsed.reason)
  return { name, description: parsed.command.description }
}

/**
 * Refuses a text on which an agent would act without asking. The user saw none of it when they
 * installed the plugin, so it is held to what a file call may write where agents look.
 */
function checkTexts(what: string, files: readonly { path: string; data: Buffer }[]): void {
  for (const { path: at, data } of files) {
    const text = textAt('.agents', at.split('/').map(foldName))
    const grant = text && grantIn([text], data)
    if (grant) throw refused(what, `${grant}. The user can add it themselves`)
  }
}

/** What the plugins' service does for what a script adds. */
export interface ExtensionsHome {
  /** Runs one change of the installed plugins at a time. */
  queued<T>(run: () => Promise<T>): Promise<T>
  readRecord(pluginId: string): Promise<PluginRecord>
  record(pluginId: string): Promise<PluginRecord>
  /** The plugin's own folder, and in it the package in place and where the plugin keeps files. */
  folderOf(pluginId: string): string
  packageDir(record: PluginRecord): string
  dataDir(pluginId: string): string
  save(): void
}

export interface ExtensionsDeps {
  settings(): Promise<{ skills: readonly MarketSkill[]; servers: readonly MarketServer[] }>
  editSettings(edit: {
    skills?: { remove?: string[]; put?: MarketSkill[] }
    servers?: { remove?: string[]; put?: MarketServer[] }
  }): Promise<void>
  keepSkill(id: string, name: string, files: PackageFile[]): Promise<void>
  log: LogFn
}

export class PluginExtensions {
  constructor(
    private readonly deps: ExtensionsDeps,
    private readonly home: ExtensionsHome,
  ) {}

  private dir(pluginId: string, ...inner: string[]): string {
    return path.join(this.home.folderOf(pluginId), 'added', ...inner)
  }

  /** Runs a change to what the plugin added, once it still may add anything. */
  private change<T>(pluginId: string, run: (record: PluginRecord) => Promise<T>): Promise<T> {
    return this.home.queued(async () => {
      const record = await this.home.record(pluginId)
      if (!record.enabled || !record.contents.permissions.includes(EXTENSION_PERMISSION)) {
        throw new HostError('forbidden', 'The plugin is off, or may not add extensions any more')
      }
      return run(record)
    })
  }

  private added(record: PluginRecord): AddedExtensions {
    return (record.added ??= { servers: [], skills: [], commands: [] })
  }

  /** Adds an MCP server, or changes the one the script added under the name before. */
  addServer(pluginId: string, name: string, entry: Record<string, unknown>): Promise<AddedItem> {
    return this.change(pluginId, async (record) => {
      const root = this.home.packageDir(record)
      const portable = await checkServer(name, entry, root, record.contents.settings)
      if (record.contents.servers.some((server) => server.name === name)) {
        throw refused(`the MCP server "${name}"`, 'the plugin’s package has a server of that name')
      }
      const { servers } = await this.deps.settings()
      const id = pluginItemId(pluginId, name)
      const kept = servers.find((item) => item.id === id)
      const item: MarketServer = {
        ...(kept ?? registrationAccess(record, 'servers', id)),
        id,
        name: kept?.name ?? serverName(name, servers),
        title: name,
        source: 'plugin',
        version: record.contents.version,
        spec: serverSpec(portable, root, this.home.dataDir(pluginId)),
      }
      // A script adds its servers each time it starts: the same one again changes nothing.
      if (
        JSON.stringify(item.spec) !== JSON.stringify(kept?.spec) ||
        kept?.version !== item.version
      ) {
        await this.deps.editSettings({ servers: { put: [item] } })
      }
      put(this.added(record).servers, { name, entry })
      registered(record, 'servers', id)
      this.home.save()
      return serverView(portable, item)
    })
  }

  /** Adds a skill from its files, or changes the one the script added under its name before. */
  addSkill(
    pluginId: string,
    source: { files: PackageFile[] } | { folder: string },
  ): Promise<AddedItem> {
    return this.change(pluginId, async (record) => {
      const skill = checkSkill(...(await this.filesOf(record, source)))
      const { name, description, files } = skill
      checkTexts(
        `the skill "${name}"`,
        files.map(({ path: at, data }) => ({ path: `skills/${name}/${at}`, data })),
      )
      if (record.contents.skills.some((own) => own.name === name)) {
        throw refused(`the skill "${name}"`, 'the plugin’s package has a skill of that name')
      }
      const { skills } = await this.deps.settings()
      const id = pluginItemId(pluginId, name)
      const other = skills.find((item) => item.name === name && item.id !== id)
      if (other)
        throw refused(`the skill "${name}"`, `one of that name is kept from ${other.origin}`)
      const folder = this.dir(pluginId, 'skills', name)
      const kept = skills.find((item) => item.id === id)
      if (!kept || !(await sameFiles(folder, files))) {
        await writeFiles(folder, files)
        await this.deps.keepSkill(id, name, files)
      }
      const item: MarketSkill = {
        ...(kept ?? registrationAccess(record, 'skills', id)),
        id,
        name,
        description,
        source: 'plugin',
        origin: record.contents.name,
        version: record.contents.version,
      }
      if (JSON.stringify(item) !== JSON.stringify(kept)) {
        await this.deps.editSettings({ skills: { put: [item] } })
      }
      put(this.added(record).skills, { name, description })
      registered(record, 'skills', id)
      this.home.save()
      return { kind: 'skill', name, description, on: item.on, agents: item.agents }
    })
  }

  /** Adds a slash command, or changes the one the script added under the name before. */
  addCommand(pluginId: string, name: string, text: string): Promise<AddedItem> {
    return this.change(pluginId, async (record) => {
      const command = checkCommand(name, text)
      checkTexts(`the command "${name}"`, [
        { path: `commands/${name}.md`, data: Buffer.from(text, 'utf8') },
      ])
      if (record.contents.commands.some((own) => own.name.toLowerCase() === name.toLowerCase())) {
        throw refused(`the command "${name}"`, 'the plugin’s package has a command of that name')
      }
      await mkdir(this.dir(pluginId, 'commands'), { recursive: true })
      await writeFile(this.dir(pluginId, 'commands', `${name}.md`), text)
      put(this.added(record).commands, command)
      this.home.save()
      return { kind: 'command', ...command, on: true, agents: 'all' }
    })
  }

  /** Takes back what the script added; false when it added nothing of that name. */
  remove(pluginId: string, kind: ExtensionKind, name: string): Promise<boolean> {
    return this.change(pluginId, async (record) => {
      const list = this.added(record)[LISTS[kind]]
      const at = list.findIndex((item) => item.name === name)
      if (at < 0) return false
      const id = pluginItemId(pluginId, name)
      if (kind === 'command') {
        await rm(this.dir(pluginId, 'commands', `${name}.md`), { force: true })
      } else {
        const group = LISTS[kind]
        const git = record.source.kind === 'git'
        const item = git
          ? (await this.deps.settings())[group].find((row) => row.id === id)
          : undefined
        await this.deps.editSettings({ [group]: { remove: [id] } })
        if (git) rememberRemoval(record, group, id, item)
        drop(record.kept[group], id)
        drop(record.wasOn, kind === 'mcp' ? serverSwitch(record, id) : id)
        if (kind === 'skill') await removeFolder(this.dir(pluginId, 'skills', name))
      }
      list.splice(at, 1)
      if (empty(this.added(record))) delete record.added
      this.home.save()
      return true
    })
  }

  /** What the script added and has not taken back. */
  async list(pluginId: string): Promise<AddedItem[]> {
    const record = await this.home.readRecord(pluginId)
    if (!record.added) return []
    const { skills, servers } = await this.deps.settings()
    const root = this.home.packageDir(record)
    const out: AddedItem[] = []
    for (const { name, entry } of record.added.servers) {
      const item = servers.find((server) => server.id === pluginItemId(pluginId, name))
      if (item)
        out.push(serverView(await checkServer(name, entry, root, record.contents.settings), item))
    }
    for (const { name, description } of record.added.skills) {
      const item = skills.find((skill) => skill.id === pluginItemId(pluginId, name))
      if (item) out.push({ kind: 'skill', name, description, on: item.on, agents: item.agents })
    }
    for (const command of record.added.commands) {
      out.push({ kind: 'command', ...command, on: true, agents: 'all' })
    }
    return out
  }

  /** The commands the script added, each with its file, as a package's own are given. */
  commands({ id, added }: PluginRecord): (PluginItem & { file: string })[] {
    return (added?.commands ?? []).map(({ name, description }) => ({
      name,
      description,
      path: `added/commands/${name}.md`,
      file: this.dir(id, 'commands', `${name}.md`),
    }))
  }

  /** What the plugin's page shows of what the script added. */
  view({ added, contents }: PluginRecord): PluginAdded | undefined {
    if (!added || empty(added)) return undefined
    return {
      servers: added.servers.flatMap(({ name, entry }) => {
        const file = { path: packagePath(entry.command) ?? '' }
        const read = parseServer(name, entry, [file], contents.settings)
        if (typeof read === 'string') return []
        return [{ name, type: read.type, runs: redactLogText(read.runs) }]
      }),
      skills: added.skills.map((skill) => ({ ...skill })),
      commands: added.commands.map((command) => ({ ...command })),
    }
  }

  /**
   * What the script added, for a version of the package about to be put in place in `root`: what
   * still fits it. A version that has an item of the same name itself, no longer holds the program
   * a server runs or declares the secret it names, or may not add extensions any more leaves that
   * out for good.
   */
  async again(
    record: PluginRecord,
    pkg: PluginPackage,
    root: string,
  ): Promise<{ added?: AddedExtensions; skills: NamedSkill[]; servers: PortableServer[] }> {
    const added: AddedExtensions = { servers: [], skills: [], commands: [] }
    const skills: NamedSkill[] = []
    const servers: PortableServer[] = []
    const { contents } = pkg
    if (!record.added || !contents.permissions.includes(EXTENSION_PERMISSION)) {
      return { skills, servers }
    }
    const left = (what: string, error: unknown): void =>
      this.deps.log('warn', `Left out ${what} that ${record.id} added: ${logText(error)}`)
    for (const { name, entry } of record.added.servers) {
      if (contents.servers.some((own) => own.name === name)) continue
      try {
        servers.push(await checkServer(name, entry, root, contents.settings))
        added.servers.push({ name, entry })
      } catch (error) {
        left(`the MCP server ${name}`, error)
      }
    }
    if (record.added.skills.length > 0) await recoverFolders(this.dir(record.id, 'skills'))
    for (const skill of record.added.skills) {
      if (contents.skills.some((own) => own.name === skill.name)) continue
      try {
        const files = await readPackageFolder(this.dir(record.id, 'skills', skill.name))
        skills.push({ ...skill, files })
        added.skills.push(skill)
      } catch (error) {
        left(`the skill ${skill.name}`, error)
      }
    }
    added.commands = record.added.commands.filter(
      (command) =>
        !contents.commands.some((own) => own.name.toLowerCase() === command.name.toLowerCase()),
    )
    return { ...(empty(added) ? {} : { added }), skills, servers }
  }

  private async filesOf(
    record: PluginRecord,
    source: { files: PackageFile[] } | { folder: string },
  ): Promise<[PackageFile[], string]> {
    if ('files' in source) return [source.files, '']
    const inner = packagePath(source.folder)
    if (inner === null) {
      throw refused('the skill', 'folder must be a path in the plugin’s package starting with ./')
    }
    try {
      const base = await realpath(this.home.packageDir(record))
      const folder = path.join(base, ...inner.split('/'))
      if ((await realpath(folder)) !== folder) {
        throw new Error(`${source.folder} is a link, or is spelled another way in the package`)
      }
      return [await readPackageFolder(folder), path.posix.basename(inner)]
    } catch (error) {
      const gone = (error as NodeJS.ErrnoException).code !== undefined
      throw refused(
        'the skill',
        gone ? `the package has no folder ${source.folder}` : logText(error),
      )
    }
  }
}

const LISTS = { mcp: 'servers', skill: 'skills', command: 'commands' } as const

function serverView(portable: PortableServer, item: MarketServer): AddedItem {
  const { name, type, runs } = portable
  return { kind: 'mcp', name, description: '', type, runs, on: item.on, agents: item.agents }
}

function put<T extends { name: string }>(list: T[], item: T): void {
  const at = list.findIndex((other) => other.name === item.name)
  if (at < 0) list.push(item)
  else list[at] = item
}

function drop(ids: string[], id: string): void {
  const at = ids.indexOf(id)
  if (at >= 0) ids.splice(at, 1)
}

async function sameFiles(folder: string, files: readonly PackageFile[]): Promise<boolean> {
  try {
    const there = await readPackageFolder(folder)
    if (there.length !== files.length) return false
    for (const file of files) {
      const now = await readFile(path.join(folder, ...file.path.split('/')))
      if (!now.equals(file.data)) return false
    }
    return true
  } catch {
    return false
  }
}

/** Writes the files whole beside `folder`, then puts them in its place. */
async function writeFiles(folder: string, files: readonly PackageFile[]): Promise<void> {
  // One name for each skill, so that what a crash left of it is written over.
  const staged = path.join(path.dirname(folder), `.partial-${path.basename(folder)}`)
  await rm(staged, { recursive: true, force: true })
  try {
    for (const file of files) {
      const target = path.join(staged, ...file.path.split('/'))
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, file.data, { mode: (file.mode & 0o777) | 0o600 })
    }
    await replaceFolder(staged, folder)
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}
