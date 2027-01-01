// Kettu's own roles: the files of the plugins that are on and of the user's folder, read for the
// list and for the instructions a session starts with, whichever agent runs it.

import { createHash, randomUUID } from 'node:crypto'
import {
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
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
import {
  ROLE_TEMPLATE_LIMITS,
  ROLE_TEMPLATE_MANIFEST,
  sanitizeRoleForPublish,
  validateRoleTemplateFiles,
  type InstalledMarketRole,
  type MarketRoleSource,
  type RoleTemplateFileEntry,
  type RoleTemplateProblem,
} from '@shared/role-templates'
import { commandQualifier, type CommandOrigin } from '@shared/thread'
import { names, type CommandNeeds } from '../commands/format'
import { unmetNeeds, type KeptTool } from '../commands/service'
import { HostError, invalidParams, notFound } from '../errors'
import { listOf, t } from '../i18n'
import type { PublishStaging } from '../marketplace/publish-staging'
import { recoverFolders, removeFolder, replaceFolder } from '../replace-folder'
import { writeFileAtomic, type LogFn } from '../storage'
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
  /** A Marketplace role's title and description by language. */
  locales?: InstalledMarketRole['locales']
  /** 角色定义所在的绝对文件路径。 */
  file: string
  /** Enabled state for Marketplace-installed roles (always true for user/plugin roles). */
  enabled?: boolean
}

const MARKET_ROLES_SUBDIR = '.market'
const MARKET_SOURCE_FILE = '.kettu-source.json'
const MARKET_STATE_FILE = 'state.json'
const MARKET_STAGING = '.staging-'
const MARKET_JUNK = new Set(['.git', '.ds_store', 'thumbs.db', MARKET_SOURCE_FILE])
const SAFE_MARKET_ROLE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i

interface MarketRoleSourceNote {
  source: MarketRoleSource
  installedAt: number
}

interface MarketRolesState {
  disabled: string[]
}

export type RoleTemplateInstallOutcome =
  { ok: true; role: InstalledMarketRole } | { ok: false; problems: RoleTemplateProblem[] }

async function readRoleFolderFiles(root: string): Promise<RoleTemplateFileEntry[]> {
  const files: RoleTemplateFileEntry[] = []
  let total = 0
  const walk = async (folder: string, prefix: string, depth: number): Promise<void> => {
    if (depth > 6) throw new Error('Role template folders are nested too deep.')
    for (const name of await readdir(folder)) {
      if (MARKET_JUNK.has(name.toLowerCase())) continue
      const at = path.join(folder, name)
      const info = await lstat(at)
      if (info.isSymbolicLink()) {
        throw new Error(`Symbolic links are not allowed in role templates (${name}).`)
      }
      if (info.isDirectory()) {
        await walk(at, `${prefix}${name}/`, depth + 1)
      } else if (info.isFile()) {
        total += info.size
        if (files.length >= ROLE_TEMPLATE_LIMITS.files || total > ROLE_TEMPLATE_LIMITS.bytes) {
          throw new Error(
            `A role template is at most ${ROLE_TEMPLATE_LIMITS.bytes / 1024} KiB in ${ROLE_TEMPLATE_LIMITS.files} files.`,
          )
        }
        files.push({ path: `${prefix}${name}`, bytes: new Uint8Array(await readFile(at)) })
      }
    }
  }
  await walk(root, '', 0)
  return files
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
  private cachedMarketListingIds: string[] = []
  private marketWriting: Promise<unknown> = Promise.resolve()

  constructor(private readonly deps: RolesDeps) {
    // Prime cached Marketplace listing IDs asynchronously for standings checks.
    void this.listMarket().catch(() => {})
  }

  /** Where the user's own roles are kept, one `.md` file each. */
  get userDir(): string {
    return path.join(this.deps.userDataPath, USER_ROLES_DIR)
  }

  /** Where Marketplace-installed role templates are stored (hidden from user `.md` scans). */
  get marketDir(): string {
    return path.join(this.userDir, MARKET_ROLES_SUBDIR)
  }

  /** Marketplace listing IDs of installed role templates (for version standings checks). */
  listingIds(): string[] {
    return [...this.cachedMarketListingIds]
  }

  private marketFolder(id: string): string {
    if (!SAFE_MARKET_ROLE_ID.test(id)) throw invalidParams(`Invalid role template id: ${id}`)
    return path.join(this.marketDir, id)
  }

  private async readMarketState(): Promise<MarketRolesState> {
    try {
      const raw = JSON.parse(
        await readFile(path.join(this.marketDir, MARKET_STATE_FILE), 'utf8'),
      ) as Partial<MarketRolesState> | null
      return {
        disabled: Array.isArray(raw?.disabled)
          ? raw.disabled.filter(
              (id): id is string => typeof id === 'string' && SAFE_MARKET_ROLE_ID.test(id),
            )
          : [],
      }
    } catch {
      return { disabled: [] }
    }
  }

  private async writeMarketState(state: MarketRolesState): Promise<void> {
    const written = this.marketWriting.then(async () => {
      await mkdir(this.marketDir, { recursive: true })
      await writeFileAtomic(
        path.join(this.marketDir, MARKET_STATE_FILE),
        `${JSON.stringify(state, null, 2)}\n`,
      )
    })
    this.marketWriting = written.catch(() => {})
    await written
  }

  /** Lists all Marketplace/imported role templates (both enabled and disabled). */
  async listMarket(): Promise<InstalledMarketRole[]> {
    await recoverFolders(this.marketDir)
    const state = await this.readMarketState()
    const disabled = new Set(state.disabled)
    let names: string[]
    try {
      names = await readdir(this.marketDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cachedMarketListingIds = []
        return []
      }
      throw error
    }
    const out: InstalledMarketRole[] = []
    for (const id of names.sort()) {
      if (id.startsWith('.') || !SAFE_MARKET_ROLE_ID.test(id)) continue
      const folder = path.join(this.marketDir, id)
      const info = await lstat(folder).catch(() => null)
      if (!info?.isDirectory()) continue
      const role = await this.readMarketRole(folder, id, !disabled.has(id)).catch(() => null)
      if (role) out.push(role)
    }
    out.sort((a, b) => b.installedAt - a.installedAt || a.title.localeCompare(b.title))
    this.cachedMarketListingIds = out.flatMap((role) =>
      role.source.kind === 'marketplace' ? [role.source.listingId] : [],
    )
    return out
  }

  private async readMarketRole(
    folder: string,
    id: string,
    enabled: boolean,
  ): Promise<InstalledMarketRole | null> {
    const files = await readRoleFolderFiles(folder)
    const checked = validateRoleTemplateFiles(files, { allowPrivateSuggestions: true })
    if (!checked.ok) return null
    const note = await readFile(path.join(folder, MARKET_SOURCE_FILE), 'utf8')
      .then((text) => JSON.parse(text) as Partial<MarketRoleSourceNote> | null)
      .catch(() => null)
    const source: MarketRoleSource = note?.source ?? { kind: 'local', path: folder }
    const { manifest } = checked
    const slug =
      source.kind === 'marketplace'
        ? source.slug
        : manifest.name
            ?.toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 48) || id
    const version = source.kind === 'marketplace' ? source.version : (manifest.version ?? '1.0.0')
    return {
      id,
      slug,
      title: manifest.name ?? slug,
      description: manifest.description,
      version,
      ...(manifest.category ? { category: manifest.category } : {}),
      ...(manifest.locales ? { locales: manifest.locales } : {}),
      suggests: manifest.suggests,
      needs: { skills: [...manifest.skills], mcp: [...manifest.mcp] },
      body: manifest.body,
      source,
      enabled,
      installedAt: typeof note?.installedAt === 'number' ? note.installedAt : 0,
      file: path.join(folder, ROLE_TEMPLATE_MANIFEST),
    }
  }

  /** Installs a Marketplace or local role template bundle atomically. */
  async installMarket(
    files: readonly RoleTemplateFileEntry[],
    source: MarketRoleSource,
    options: { version?: string; sha256?: Readonly<Record<string, string>> } = {},
  ): Promise<RoleTemplateInstallOutcome> {
    const changed = files.filter(({ path: at, bytes }) => {
      const expected = options.sha256?.[at]
      return expected && createHash('sha256').update(bytes).digest('hex') !== expected
    })
    if (changed.length > 0) {
      const message = 'The downloaded file does not match its published checksum.'
      return { ok: false, problems: changed.map((file) => ({ path: file.path, message })) }
    }
    const checked = validateRoleTemplateFiles(files, { expectedVersion: options.version })
    if (!checked.ok) return checked
    const id =
      source.kind === 'marketplace'
        ? source.listingId
        : checked.manifest.name
            ?.toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 48) || `local-${randomUUID().slice(0, 8)}`
    if (!SAFE_MARKET_ROLE_ID.test(id)) {
      return {
        ok: false,
        problems: [{ path: ROLE_TEMPLATE_MANIFEST, message: 'Role template has an invalid id.' }],
      }
    }
    const target = this.marketFolder(id)
    const staging = path.join(this.marketDir, `${MARKET_STAGING}${randomUUID()}`)
    try {
      for (const file of files) {
        const at = path.join(staging, ...file.path.split('/'))
        await mkdir(path.dirname(at), { recursive: true })
        await writeFile(at, file.bytes)
      }
      await writeFile(
        path.join(staging, MARKET_SOURCE_FILE),
        `${JSON.stringify({ source, installedAt: Date.now() }, null, 2)}\n`,
      )
      await replaceFolder(staging, target)
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    const all = await this.listMarket()
    const installed = all.find((entry) => entry.id === id)
    if (!installed) throw new Error('The role template could not be read after it was installed.')
    this.deps.changed?.()
    return { ok: true, role: installed }
  }

  /** Installs a standalone role template from a local folder containing `ROLE.md`. */
  async installFolder(folderPath: string): Promise<RoleTemplateInstallOutcome> {
    let files: RoleTemplateFileEntry[]
    try {
      files = await readRoleFolderFiles(folderPath)
    } catch (error) {
      return {
        ok: false,
        problems: [{ path: ROLE_TEMPLATE_MANIFEST, message: (error as Error).message }],
      }
    }
    return this.installMarket(files, { kind: 'local', path: folderPath })
  }

  /** Enables or disables a Marketplace-installed role template without uninstalling it. */
  async setMarketEnabled(id: string, enabled: boolean): Promise<void> {
    const all = await this.listMarket()
    if (!all.some((entry) => entry.id === id)) {
      throw notFound(t('roles.unknown', { role: id }))
    }
    const state = await this.readMarketState()
    const disabled = state.disabled.filter((other) => other !== id)
    if (!enabled) disabled.push(id)
    await this.writeMarketState({ disabled })
    this.deps.changed?.()
  }

  /** Uninstalls a Marketplace-installed role template cleanly. */
  async uninstallMarket(id: string): Promise<void> {
    await removeFolder(this.marketFolder(id))
    const state = await this.readMarketState()
    if (state.disabled.includes(id)) {
      await this.writeMarketState({ disabled: state.disabled.filter((other) => other !== id) })
    }
    await this.listMarket()
    this.deps.changed?.()
  }

  /** Stages a sanitized user-authored role into managed staging for the unified Publish flow. */
  async preparePublish(
    slug: string,
    staging: PublishStaging,
  ): Promise<{ folder: string; stripped: string[]; warnings: string[] }> {
    const userRoles = await this.userEntries()
    const found = userRoles.find((entry) => entry.name === slug)
    if (!found) throw notFound(t('roles.unknown', { role: slug }))
    const sanitized = sanitizeRoleForPublish({
      title: found.definition.title ?? found.name,
      description: found.definition.description,
      suggests: found.definition.suggests,
      needs: found.definition.needs,
      body: found.definition.body,
    })
    const folder = await staging.stageFiles([
      { path: ROLE_TEMPLATE_MANIFEST, data: Buffer.from(sanitized.markdown, 'utf8') },
    ])
    return { folder, stripped: sanitized.stripped, warnings: sanitized.warnings }
  }

  private async marketEntries(includeDisabled = false): Promise<Entry[]> {
    const market = await this.listMarket()
    const out: Entry[] = []
    for (const role of market) {
      if (!includeDisabled && !role.enabled) continue
      const origin: CommandOrigin =
        role.source.kind === 'marketplace'
          ? {
              kind: 'marketplace',
              listingId: role.source.listingId,
              handle: role.source.handle,
              slug: role.source.slug,
              version: role.source.version,
            }
          : {
              kind: 'marketplace',
              listingId: role.id,
              handle: 'local',
              slug: role.slug,
              version: role.version,
            }
      out.push({
        name: role.slug,
        origin,
        definition: {
          title: role.title,
          description: role.description,
          suggests: role.suggests,
          needs: { skills: [...role.needs.skills], mcp: [...role.needs.mcp] },
          body: role.body,
        },
        ...(role.locales ? { locales: role.locales } : {}),
        file: role.file,
        enabled: role.enabled,
      })
    }
    return out
  }

  /** Every role the files hold: user > marketplace > plugin precedence. */
  private async entries(options?: { includeDisabledMarket?: boolean }): Promise<Entry[]> {
    const [user, market, plugins] = await Promise.all([
      this.userEntries(),
      this.marketEntries(options?.includeDisabledMarket === true),
      this.pluginEntries(),
    ])
    return [...user, ...market, ...plugins]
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
      ...(entry.locales ? { locales: entry.locales } : {}),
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
        origin:
          entry.origin.kind === 'plugin'
            ? 'plugin'
            : entry.origin.kind === 'marketplace'
              ? 'marketplace'
              : 'user',
        ...(entry.origin.kind === 'plugin' ? { pluginId: entry.origin.id } : {}),
        ...(entry.origin.kind === 'marketplace' ? { listingId: entry.origin.listingId } : {}),
        file: entry.file,
      }
    })
  }

  /** Returns full editable/inspectable role definitions for Settings > Roles (including disabled Marketplace roles). */
  async listEditable(): Promise<EditableKettuRole[]> {
    const all = await this.entries({ includeDisabledMarket: true })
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
      ...(entry.locales ? { locales: entry.locales } : {}),
      suggests: entry.definition.suggests,
      needs: {
        skills: [...entry.definition.needs.skills],
        mcp: [...entry.definition.needs.mcp],
      },
      body: entry.definition.body,
      origin: entry.origin,
      ...(entry.origin.kind === 'marketplace' ? { enabled: entry.enabled !== false } : {}),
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
