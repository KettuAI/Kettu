// Kettu's own roles: the files of the plugins that are on and of the user's folder, read for the
// list and for the instructions a session starts with, whichever agent runs it.

import { randomUUID } from 'node:crypto'
import {
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import type {
  EditableKettuRole,
  KettuRole,
  RoleSuggests,
  SaveKettuRoleParams,
} from '@shared/agent-host'
import type { MarketRoleItem } from '@shared/marketplace'
import { PLUGIN_ITEM_NAME, type PluginResource } from '@shared/plugins'
import { countRoleChars, normalizeRoleOneLine, roleMarkdownBytes } from '@shared/role-editor-draft'
import { commandQualifier, type CommandOrigin } from '@shared/thread'
import { names, type CommandNeeds } from '../commands/format'
import { unmetNeeds, type KeptTool } from '../commands/service'
import { HostError, invalidParams, notFound } from '../errors'
import { listOf, t } from '../i18n'
import type { LogFn } from '../storage'
import {
  parseRole,
  ROLE_DESCRIPTION_CHARS,
  ROLE_FILE_BYTES,
  ROLE_SUGGESTION_CHARS,
  ROLE_TITLE_CHARS,
  serializeRole,
  type RoleDefinition,
} from './format'

/** What the user's roles folder is called in the data folder the Marketplace keeps. */
export const USER_ROLES_DIR = path.join('marketplace', 'roles')

export interface RolesDeps {
  userDataPath: string
  /** The roles of the plugins that are on, each with its file. */
  plugins(): Promise<PluginResource[]>
  /** The skills and MCP servers the Marketplace keeps. */
  kept(): { skills: readonly KeptTool[]; mcp: readonly KeptTool[] }
  /** The user's own roles were saved or deleted. */
  changed?(): void
  log: LogFn
}

/** A role a session can start as. */
export interface FoundRole {
  ref: string
  title: string
  /** The instructions the agent is given. */
  instructions: string
  suggests: RoleSuggests
  needs: CommandNeeds
}

interface Entry {
  name: string
  origin: CommandOrigin
  definition: RoleDefinition
  /** 角色定义所在的绝对文件路径。 */
  file: string
}

/** The role a reference names, the first when two share a name; the user's roles are listed first. */
function matchRole<T>(
  ref: string,
  roles: readonly T[],
  identify: (role: T) => { name: string; origin: CommandOrigin },
): T | undefined {
  const colon = ref.indexOf(':')
  const qualifier = colon > 0 ? ref.slice(0, colon) : null
  const name = colon > 0 ? ref.slice(colon + 1) : ref
  return roles.find((role) => {
    const item = identify(role)
    return item.name === name && (qualifier === null || commandQualifier(item.origin) === qualifier)
  })
}

/** The role a reference names among those a computer listed, matched as a session start does. */
export function findListedRole(ref: string, roles: readonly KettuRole[]): KettuRole | undefined {
  return matchRole(ref, roles, (role) => ({
    name: role.ref.slice(role.ref.indexOf(':') + 1),
    origin: role.origin,
  }))
}

export class RolesService {
  constructor(private readonly deps: RolesDeps) {}

  /** Where the user's own roles are kept, one `.md` file each. */
  get userDir(): string {
    return path.join(this.deps.userDataPath, USER_ROLES_DIR)
  }

  /** Every role the files hold, the user's first, so a name they share goes to the user's. */
  private async entries(): Promise<Entry[]> {
    const [user, plugins] = await Promise.all([this.userEntries(), this.pluginEntries()])
    return [...user, ...plugins]
  }

  private read(text: string, at: string): RoleDefinition | null {
    const parsed = parseRole(text)
    if (parsed.ok) return parsed.role
    this.deps.log('warn', `Left out the role ${at}: ${parsed.reason}`)
    return null
  }

  private async userEntries(): Promise<Entry[]> {
    let names: string[]
    try {
      names = await readdir(this.userDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.deps.log('warn', `Could not list the user's roles: ${(error as Error).message}`)
      }
      return []
    }
    const out: Entry[] = []
    for (const file of names.sort()) {
      if (!file.endsWith('.md') || file.startsWith('.')) continue
      const name = file.slice(0, -'.md'.length)
      if (!PLUGIN_ITEM_NAME.test(name)) continue
      const filePath = path.join(this.userDir, file)
      const text = await this.readFile(filePath)
      const definition = text === null ? null : this.read(text, file)
      if (definition) out.push({ name, origin: { kind: 'user' }, definition, file: filePath })
    }
    return out
  }

  private async pluginEntries(): Promise<Entry[]> {
    const out: Entry[] = []
    const resources = [...(await this.deps.plugins())].sort(
      (a, b) => a.pluginName.localeCompare(b.pluginName) || a.name.localeCompare(b.name),
    )
    for (const resource of resources) {
      const text = await this.readFile(resource.file)
      const definition =
        text === null ? null : this.read(text, `${resource.pluginName}:${resource.name}`)
      if (!definition) continue
      out.push({
        name: resource.name,
        origin: {
          kind: 'plugin',
          id: resource.pluginId,
          name: resource.pluginName,
          title: resource.plugin,
        },
        definition,
        file: resource.file,
      })
    }
    return out
  }

  /** A file's text, or null when it cannot be read or is larger than a role may be. */
  private async readFile(file: string): Promise<string | null> {
    try {
      if ((await stat(file)).size > ROLE_FILE_BYTES) {
        this.deps.log('warn', `Left out the role ${file}: it is larger than a role may be`)
        return null
      }
      return await readFile(file, 'utf8')
    } catch (error) {
      this.deps.log('warn', `Could not read the role ${file}: ${(error as Error).message}`)
      return null
    }
  }

  /** A role's reference: its name, qualified where another role has the same one. */
  private refOf(entry: Entry, all: readonly Entry[]): string {
    const shared = all.filter((other) => other.name === entry.name).length > 1
    return shared ? `${commandQualifier(entry.origin)}:${entry.name}` : entry.name
  }

  private describe(entry: Entry, all: readonly Entry[]): KettuRole {
    return {
      ref: this.refOf(entry, all),
      title: entry.definition.title ?? entry.name,
      description: entry.definition.description,
      suggests: entry.definition.suggests,
      origin: entry.origin,
    }
  }

  /** The roles for New session and the tools. */
  async list(): Promise<KettuRole[]> {
    const all = await this.entries()
    return all.map((entry) => this.describe(entry, all))
  }

  /** 为 Marketplace 返回包含来源与本地文件路径的自定义角色列表。 */
  async listDetailed(): Promise<MarketRoleItem[]> {
    const all = await this.entries()
    return all.map((entry) => {
      const suggestsText = [
        entry.definition.suggests.agent,
        entry.definition.suggests.model,
        entry.definition.suggests.effort,
      ]
        .filter(Boolean)
        .join(' · ')
      return {
        name: this.refOf(entry, all),
        title: entry.definition.title ?? entry.name,
        description: entry.definition.description,
        ...(suggestsText ? { suggests: suggestsText } : {}),
        origin: entry.origin.kind === 'plugin' ? 'plugin' : 'user',
        ...(entry.origin.kind === 'plugin' ? { pluginId: entry.origin.id } : {}),
        file: entry.file,
      }
    })
  }

  /** Returns full editable/inspectable role definitions for Settings > Roles. */
  async listEditable(): Promise<EditableKettuRole[]> {
    const all = await this.entries()
    return all.map((entry) => this.describeEditable(entry, all))
  }

  /** Lists every occupied Markdown slug in the user's roles folder, including unreadable files. */
  async listOccupiedUserSlugs(): Promise<string[]> {
    let entries: string[]
    try {
      entries = await readdir(this.userDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.deps.log('warn', `Could not list the user's roles: ${(error as Error).message}`)
      }
      return []
    }
    const out: string[] = []
    for (const file of entries.sort()) {
      if (file.startsWith('.') || !file.toLowerCase().endsWith('.md')) continue
      const stem = file.slice(0, -'.md'.length)
      if (!PLUGIN_ITEM_NAME.test(stem) || stem.includes('..')) continue
      out.push(stem)
    }
    return out
  }

  private async listUserDirEntries(): Promise<string[]> {
    try {
      return await readdir(this.userDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private tempRolePath(slug: string): string {
    return path.join(this.userDir, `.${slug}.${process.pid}.${randomUUID()}.tmp`)
  }

  private isHardlinkUnsupported(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException).code
    return (
      code === 'EPERM' ||
      code === 'ENOTSUP' ||
      code === 'ENOSYS' ||
      code === 'EXDEV' ||
      code === 'EACCES' ||
      code === 'EINVAL'
    )
  }

  private async isSameFile(a: string, b: string): Promise<boolean> {
    const [statA, statB] = await Promise.all([
      lstat(a, { bigint: true }),
      lstat(b, { bigint: true }),
    ])
    if (statA.ino === 0n && statB.ino === 0n) return true
    return statA.dev === statB.dev && statA.ino === statB.ino
  }

  /** Atomically creates a new role file, refusing to overwrite any existing entry at `targetPath`. */
  private async writeNewRoleFile(
    targetPath: string,
    markdown: string,
    slug: string,
  ): Promise<void> {
    await mkdir(this.userDir, { recursive: true })
    const tmpPath = this.tempRolePath(slug)
    await writeFile(tmpPath, markdown, { encoding: 'utf8', flag: 'wx' })
    try {
      await link(tmpPath, targetPath)
    } catch (error) {
      await unlink(tmpPath).catch(() => {})
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw invalidParams(t('roles.alreadyExists', { slug }))
      }
      if (this.isHardlinkUnsupported(error)) {
        try {
          await writeFile(targetPath, markdown, { encoding: 'utf8', flag: 'wx' })
          return
        } catch (fallbackError) {
          if ((fallbackError as NodeJS.ErrnoException).code === 'EEXIST') {
            throw invalidParams(t('roles.alreadyExists', { slug }))
          }
          throw fallbackError
        }
      }
      throw error
    }
    await unlink(tmpPath).catch(() => {})
  }

  /** Atomically replaces an existing role file in place. */
  private async replaceRoleFile(targetPath: string, markdown: string, slug: string): Promise<void> {
    await mkdir(this.userDir, { recursive: true })
    const tmpPath = this.tempRolePath(slug)
    try {
      await writeFile(tmpPath, markdown, { encoding: 'utf8', flag: 'wx' })
      await rename(tmpPath, targetPath)
    } catch (error) {
      await unlink(tmpPath).catch(() => {})
      throw error
    }
  }

  /** Safely handles case-only renames (e.g. Review.md -> review.md) across case-sensitive and case-insensitive filesystems. */
  private async renameCaseOnlyRoleFile(
    previousPath: string,
    targetPath: string,
    markdown: string,
    slug: string,
  ): Promise<void> {
    await mkdir(this.userDir, { recursive: true })
    const tmpPath = this.tempRolePath(slug)
    await writeFile(tmpPath, markdown, { encoding: 'utf8', flag: 'wx' })
    try {
      await link(tmpPath, targetPath)
      await unlink(tmpPath).catch(() => {})
      await this.unlinkRenamedSource(previousPath)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') {
        const same = await this.isSameFile(previousPath, targetPath).catch(() => false)
        if (!same) {
          await unlink(tmpPath).catch(() => {})
          throw invalidParams(t('roles.alreadyExists', { slug }))
        }
        try {
          await rename(previousPath, targetPath)
          await rename(tmpPath, targetPath)
          return
        } catch (renameError) {
          await unlink(tmpPath).catch(() => {})
          throw renameError
        }
      }
      if (this.isHardlinkUnsupported(error)) {
        try {
          const targetExists = await lstat(targetPath, { bigint: true })
            .then(() => true)
            .catch((statError: unknown) => {
              if ((statError as NodeJS.ErrnoException).code === 'ENOENT') return false
              throw statError
            })
          if (!targetExists) {
            await rename(tmpPath, targetPath)
            await this.unlinkRenamedSource(previousPath)
            return
          }
          const same = await this.isSameFile(previousPath, targetPath)
          if (!same) {
            await unlink(tmpPath).catch(() => {})
            throw invalidParams(t('roles.alreadyExists', { slug }))
          }
          await rename(previousPath, targetPath)
          await rename(tmpPath, targetPath)
          return
        } catch (fallbackError) {
          await unlink(tmpPath).catch(() => {})
          throw fallbackError
        }
      }
      await unlink(tmpPath).catch(() => {})
      throw error
    }
  }

  private async unlinkRenamedSource(previousPath: string): Promise<void> {
    await unlink(previousPath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.deps.log(
          'warn',
          `Could not remove renamed role ${previousPath}: ${(error as Error).message}`,
        )
      }
    })
  }

  private describeEditable(entry: Entry, all: readonly Entry[]): EditableKettuRole {
    return {
      ref: this.refOf(entry, all),
      slug: entry.name,
      title: entry.definition.title ?? entry.name,
      description: entry.definition.description,
      suggests: entry.definition.suggests,
      needs: {
        skills: [...entry.definition.needs.skills],
        mcp: [...entry.definition.needs.mcp],
      },
      body: entry.definition.body,
      origin: entry.origin,
      file: entry.file,
    }
  }

  private userRoleFile(slug: string): string {
    if (!PLUGIN_ITEM_NAME.test(slug) || slug.includes('..')) {
      throw invalidParams(t('roles.invalidSlug'))
    }
    const dir = path.resolve(this.userDir)
    const file = path.resolve(dir, `${slug}.md`)
    if (path.dirname(file) !== dir || path.basename(file) !== `${slug}.md`) {
      throw invalidParams(t('roles.invalidSlug'))
    }
    return file
  }

  /** Creates or updates a user-authored role Markdown file atomically. */
  async save(params: SaveKettuRoleParams): Promise<EditableKettuRole> {
    const targetPath = this.userRoleFile(params.slug)
    const previousSlug = params.previousSlug
    const previousPath = previousSlug !== undefined ? this.userRoleFile(previousSlug) : null

    const body = params.body.replace(/\r\n?/g, '\n').trim()
    if (body === '') throw invalidParams(t('roles.noInstructions'))

    const title = normalizeRoleOneLine(params.title)
    if (countRoleChars(title) > ROLE_TITLE_CHARS) {
      throw invalidParams(t('validate.tooLong', { key: 'title', max: ROLE_TITLE_CHARS }))
    }
    const description = normalizeRoleOneLine(params.description ?? '')
    if (countRoleChars(description) > ROLE_DESCRIPTION_CHARS) {
      throw invalidParams(
        t('validate.tooLong', { key: 'description', max: ROLE_DESCRIPTION_CHARS }),
      )
    }
    const suggests: RoleSuggests = {}
    for (const key of ['agent', 'model', 'effort'] as const) {
      const raw = params.suggests?.[key]
      if (typeof raw !== 'string') continue
      const clean = normalizeRoleOneLine(raw)
      if (countRoleChars(clean) > ROLE_SUGGESTION_CHARS) {
        throw invalidParams(
          t('validate.tooLong', { key: `suggests.${key}`, max: ROLE_SUGGESTION_CHARS }),
        )
      }
      if (clean !== '') suggests[key] = clean
    }
    const skills = names(params.needs?.skills, 'skills')
    if (typeof skills === 'string') throw invalidParams(skills)
    const mcp = names(params.needs?.mcp, 'mcp')
    if (typeof mcp === 'string') throw invalidParams(mcp)

    const definition: RoleDefinition = {
      ...(title === '' ? {} : { title }),
      description,
      suggests,
      needs: { skills, mcp },
      body,
    }
    const markdown = serializeRole(definition)
    if (roleMarkdownBytes(markdown) > ROLE_FILE_BYTES) {
      throw invalidParams(t('roles.tooLarge', { bytes: ROLE_FILE_BYTES }))
    }
    const check = parseRole(markdown)
    if (!check.ok) throw invalidParams(check.reason)

    const entries = await this.listUserDirEntries()
    const targetFile = `${params.slug}.md`
    const targetLower = targetFile.toLowerCase()

    if (previousSlug === undefined) {
      if (entries.some((entry) => entry.toLowerCase() === targetLower)) {
        throw invalidParams(t('roles.alreadyExists', { slug: params.slug }))
      }
      await this.writeNewRoleFile(targetPath, markdown, params.slug)
    } else if (previousSlug === params.slug) {
      const hasExact = entries.includes(targetFile)
      const hasOtherCase = entries.some(
        (entry) => entry !== targetFile && entry.toLowerCase() === targetLower,
      )
      if (!hasExact && hasOtherCase) {
        throw invalidParams(t('roles.alreadyExists', { slug: params.slug }))
      }
      if (hasExact) {
        await this.replaceRoleFile(targetPath, markdown, params.slug)
      } else {
        await this.writeNewRoleFile(targetPath, markdown, params.slug)
      }
    } else {
      const previousFile = `${previousSlug}.md`
      if (!entries.includes(previousFile)) {
        throw notFound(t('roles.unknown', { role: previousSlug }))
      }
      if (previousSlug.toLowerCase() === params.slug.toLowerCase()) {
        if (
          entries.some((entry) => entry !== previousFile && entry.toLowerCase() === targetLower)
        ) {
          throw invalidParams(t('roles.alreadyExists', { slug: params.slug }))
        }
        await this.renameCaseOnlyRoleFile(previousPath!, targetPath, markdown, params.slug)
      } else {
        if (entries.some((entry) => entry.toLowerCase() === targetLower)) {
          throw invalidParams(t('roles.alreadyExists', { slug: params.slug }))
        }
        await this.writeNewRoleFile(targetPath, markdown, params.slug)
        await this.unlinkRenamedSource(previousPath!)
      }
    }

    this.deps.changed?.()
    const all = await this.entries()
    const saved = all.find((entry) => entry.origin.kind === 'user' && entry.name === params.slug)
    if (!saved) {
      return {
        ref: params.slug,
        slug: params.slug,
        title: definition.title ?? params.slug,
        description: definition.description,
        suggests: definition.suggests,
        needs: definition.needs,
        body: definition.body,
        origin: { kind: 'user' },
        file: targetPath,
      }
    }
    return this.describeEditable(saved, all)
  }

  /** Deletes a user-authored role file; refuses to delete plugin-provided roles. */
  async delete(slug: string): Promise<void> {
    const targetPath = this.userRoleFile(slug)
    try {
      await unlink(targetPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const pluginRole = (await this.pluginEntries()).find((entry) => entry.name === slug)
        if (pluginRole) {
          throw new HostError('restricted', t('roles.cannotDeletePlugin', { slug }))
        }
        throw notFound(t('roles.unknown', { role: slug }))
      }
      throw error
    }
    this.deps.changed?.()
  }

  /** The role a reference names, the user's first when two share a name. */
  private async lookup(ref: string): Promise<{ entry: Entry; all: Entry[] } | null> {
    const all = await this.entries()
    const entry = matchRole(ref, all, (item) => item)
    return entry ? { entry, all } : null
  }

  /** What a reference names, without its instructions; null when no role has it. */
  async get(ref: string): Promise<KettuRole | null> {
    const found = await this.lookup(ref)
    return found ? this.describe(found.entry, found.all) : null
  }

  /** The role a reference names with its instructions, or null when no role has it. */
  async find(ref: string): Promise<FoundRole | null> {
    const found = await this.lookup(ref)
    if (!found) return null
    const { entry, all } = found
    const { definition } = entry
    return {
      ref: this.refOf(entry, all),
      title: definition.title ?? entry.name,
      instructions: definition.body,
      suggests: definition.suggests,
      needs: definition.needs,
    }
  }

  /**
   * The role a session starts as. Throws when none matches, or when a skill or MCP server it
   * names is not installed or is turned off, so the session is not started without them.
   */
  async resolve(ref: string): Promise<FoundRole> {
    const found = await this.find(ref)
    if (!found) throw notFound(t('roles.unknown', { role: ref }))
    const unmet = unmetNeeds(this.deps.kept(), found.needs)
    if (unmet.length > 0) {
      throw invalidParams(t('roles.notStarted', { role: found.title, items: listOf(unmet) }))
    }
    return found
  }
}
