// Host-side storage for downloaded Bot templates under `<userDataPath>/marketplace/bot-templates/<id>/`.
// Every template passes Tier 1 static validation (`bot.yaml` + `ROLE.md` + optional sanitized assets)
// before anything is written to disk. Removing a cached template never affects Bots already created
// from it.

import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  BOT_TEMPLATE_LIMITS,
  BOT_TEMPLATE_MANIFEST,
  BOT_TEMPLATE_ROLE,
  buildSanitizedBotTemplate,
  validateBotTemplateFiles,
  type BotTemplateFileEntry,
  type BotTemplateProblem,
  type BotTemplateSource,
  type InstalledBotTemplate,
} from '@shared/bot-templates'
import type { BotView } from '@shared/bots'
import type { PublishStaging } from '../marketplace/publish-staging'
import { recoverFolders, removeFolder, replaceFolder } from '../replace-folder'
import type { LogFn } from '../storage'

const SOURCE_FILE = '.kettu-source.json'
const STAGING = '.staging-'
const JUNK = new Set(['.git', '.ds_store', 'thumbs.db', SOURCE_FILE])
const MAX_DEPTH = 6
const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i

const STATIC_MIME: Record<string, 'image/png' | 'image/webp' | 'image/svg+xml'> = {
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
}

interface SourceNote {
  source: BotTemplateSource
  installedAt: number
}

export type BotTemplateInstallOutcome =
  { ok: true; template: InstalledBotTemplate } | { ok: false; problems: BotTemplateProblem[] }

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

function sha256Hex(text: string | Uint8Array): string {
  return createHash('sha256').update(text).digest('hex')
}

/** Converts an inline static avatar asset in a Bot template bundle into a data URL, if present. */
export function botTemplateStaticAvatarDataUrl(
  files: readonly BotTemplateFileEntry[],
  idlePath: string | undefined,
): string | null {
  if (!idlePath) return null
  const normalized = idlePath.replaceAll('\\', '/')
  const file = files.find((entry) => entry.path.replaceAll('\\', '/') === normalized)
  if (!file) return null
  const mime = STATIC_MIME[path.posix.extname(normalized).toLowerCase()]
  if (!mime) return null
  return `data:${mime};base64,${Buffer.from(file.bytes).toString('base64')}`
}

/** Reads every regular file inside a local Bot template folder, rejecting symlinks and oversize trees. */
export async function readBotTemplateFiles(root: string): Promise<BotTemplateFileEntry[]> {
  const files: BotTemplateFileEntry[] = []
  let total = 0
  const walk = async (folder: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) throw new Error('Bot template folders are nested too deep.')
    for (const name of await readdir(folder)) {
      if (JUNK.has(name.toLowerCase())) continue
      const at = path.join(folder, name)
      const stat = await lstat(at)
      if (stat.isSymbolicLink()) {
        throw new Error(`Symbolic links are not allowed in Bot templates (${name}).`)
      }
      if (stat.isDirectory()) {
        await walk(at, `${prefix}${name}/`, depth + 1)
      } else if (stat.isFile()) {
        total += stat.size
        if (files.length >= BOT_TEMPLATE_LIMITS.files || total > BOT_TEMPLATE_LIMITS.bytes) {
          throw new Error(
            `A Bot template is at most ${BOT_TEMPLATE_LIMITS.bytes / (1024 * 1024)} MiB in ${BOT_TEMPLATE_LIMITS.files} files.`,
          )
        }
        files.push({ path: `${prefix}${name}`, bytes: new Uint8Array(await readFile(at)) })
      }
    }
  }
  await walk(root, '', 0)
  return files
}

async function readStoredTemplate(
  folder: string,
  id: string,
): Promise<InstalledBotTemplate | null> {
  const files = await readBotTemplateFiles(folder)
  const checked = validateBotTemplateFiles(files)
  if (!checked.ok) return null
  const note = await readFile(path.join(folder, SOURCE_FILE), 'utf8')
    .then((text) => JSON.parse(text) as Partial<SourceNote> | null)
    .catch(() => null)
  const source: BotTemplateSource = note?.source ?? { kind: 'local', path: folder }
  const { manifest, roleMarkdown, hasDeliveryRule } = checked
  const slug = source.kind === 'marketplace' ? source.slug : (manifest.id ?? id)
  const version = source.kind === 'marketplace' ? source.version : (manifest.version ?? '1.0.0')
  const staticAvatarDataUrl =
    manifest.identity?.avatar?.mode === 'static'
      ? botTemplateStaticAvatarDataUrl(files, manifest.identity.avatar.idle)
      : null
  return {
    id,
    slug,
    name: manifest.name,
    description: manifest.description,
    version,
    ...(manifest.category ? { category: manifest.category } : {}),
    ...(manifest.locales ? { locales: manifest.locales } : {}),
    source,
    manifest,
    roleMarkdown,
    roleSha256: sha256Hex(roleMarkdown),
    hasDeliveryRule,
    installedAt: typeof note?.installedAt === 'number' ? note.installedAt : 0,
    ...(staticAvatarDataUrl ? { staticAvatarDataUrl } : {}),
    folder,
  }
}

async function writeStoredTemplate(
  target: string,
  files: readonly BotTemplateFileEntry[],
  note: SourceNote,
): Promise<void> {
  const staging = path.join(path.dirname(target), `${STAGING}${randomUUID()}`)
  try {
    for (const file of files) {
      const at = path.join(staging, ...file.path.split('/'))
      await mkdir(path.dirname(at), { recursive: true })
      await writeFile(at, file.bytes)
    }
    await writeFile(path.join(staging, SOURCE_FILE), `${JSON.stringify(note, null, 2)}\n`)
    await replaceFolder(staging, target)
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

function buildSanitizedInput(bot: BotView, packMarketplaceRef?: string | null) {
  const skills = (bot.ownTools ?? [])
    .filter((tool) => tool.kind === 'skill')
    .map((tool) => tool.name)
  const mcp = (bot.ownTools ?? []).filter((tool) => tool.kind === 'mcp').map((tool) => tool.name)
  return buildSanitizedBotTemplate({
    name: bot.name,
    handle: bot.handle,
    description: bot.description,
    avatar: bot.avatar,
    agentId: bot.agentId,
    model: bot.model,
    effort: bot.effort,
    grants: bot.grants.flatMap((grant) =>
      'level' in grant ? [{ kind: grant.kind, level: grant.level }] : [],
    ),
    skills,
    mcp,
    limits: {
      ...(typeof bot.limits.maxConcurrent === 'number'
        ? { maxConcurrent: bot.limits.maxConcurrent }
        : {}),
      ...(typeof bot.limits.maxDaily === 'number' ? { maxDailyRuns: bot.limits.maxDaily } : {}),
      ...(typeof bot.limits.timeLimitMinutes === 'number'
        ? { maxRunMinutes: bot.limits.timeLimitMinutes }
        : {}),
    },
    roleMarkdown: bot.roleMarkdown,
    packMarketplaceRef,
  })
}

export class BotTemplateStore {
  readonly root: string
  /** Called after cached templates change. */
  onChange: () => void = () => {}
  private templates: InstalledBotTemplate[] = []
  private loading: Promise<void> | null = null

  constructor(dataPath: string) {
    this.root = path.join(dataPath, 'marketplace', 'bot-templates')
  }

  static open(dataPath: string, log: LogFn): BotTemplateStore {
    const store = new BotTemplateStore(dataPath)
    void store
      .list()
      .catch((error: unknown) => log('warn', `Could not read Bot templates: ${String(error)}`))
    return store
  }

  folder(id: string): string {
    if (!SAFE_ID.test(id)) throw new Error(`Invalid Bot template id: ${id}`)
    return path.join(this.root, id)
  }

  async list(): Promise<InstalledBotTemplate[]> {
    await (this.loading ??= this.load())
    return this.templates
  }

  async get(id: string): Promise<InstalledBotTemplate | null> {
    return (await this.list()).find((entry) => entry.id === id) ?? null
  }

  /** Marketplace listing IDs currently cached locally (checked for version standings). */
  listingIds(): string[] {
    return this.templates.flatMap(({ source }) =>
      source.kind === 'marketplace' ? [source.listingId] : [],
    )
  }

  private async load(): Promise<void> {
    await recoverFolders(this.root)
    const names = await readdir(this.root).catch((error: unknown) => {
      if (missing(error)) return []
      throw error
    })
    const loaded: InstalledBotTemplate[] = []
    for (const name of names) {
      if (name.startsWith('.') || !SAFE_ID.test(name)) continue
      const entry = await readStoredTemplate(path.join(this.root, name), name).catch(() => null)
      if (entry) loaded.push(entry)
    }
    this.templates = loaded.sort(
      (a, b) => b.installedAt - a.installedAt || a.name.localeCompare(b.name),
    )
  }

  private async reload(): Promise<void> {
    this.loading = this.load()
    await this.loading
    this.onChange()
  }

  async installFolder(folderPath: string): Promise<BotTemplateInstallOutcome> {
    let files: BotTemplateFileEntry[]
    try {
      files = await readBotTemplateFiles(folderPath)
    } catch (error) {
      return {
        ok: false,
        problems: [{ path: BOT_TEMPLATE_MANIFEST, message: (error as Error).message }],
      }
    }
    return this.install(files, { kind: 'local', path: folderPath })
  }

  async install(
    files: readonly BotTemplateFileEntry[],
    source: BotTemplateSource,
    options: { version?: string; sha256?: Readonly<Record<string, string>> } = {},
  ): Promise<BotTemplateInstallOutcome> {
    const changed = files.filter(({ path: at, bytes }) => {
      const expected = options.sha256?.[at]
      return expected && sha256Hex(bytes) !== expected
    })
    if (changed.length > 0) {
      const message = 'The downloaded file does not match its published checksum.'
      return { ok: false, problems: changed.map((file) => ({ path: file.path, message })) }
    }
    const checked = validateBotTemplateFiles(files, { expectedVersion: options.version })
    if (!checked.ok) return checked
    const id =
      source.kind === 'marketplace'
        ? source.listingId
        : (checked.manifest.id ??
            checked.manifest.name
              .toLowerCase()
              .replace(/[^a-z0-9-]+/g, '-')
              .replace(/^-+|-+$/g, '')
              .slice(0, 48)) ||
          `local-${randomUUID().slice(0, 8)}`
    if (!SAFE_ID.test(id)) {
      return {
        ok: false,
        problems: [{ path: BOT_TEMPLATE_MANIFEST, message: 'The Bot template has an invalid id.' }],
      }
    }
    await writeStoredTemplate(this.folder(id), files, { source, installedAt: Date.now() })
    await this.reload()
    const template = this.templates.find((entry) => entry.id === id)
    if (!template) throw new Error('The Bot template could not be read after it was installed.')
    return { ok: true, template }
  }

  /** Removes a cached template from disk without touching any Bots already created from it. */
  async remove(id: string): Promise<void> {
    await this.list()
    await removeFolder(this.folder(id))
    await this.reload()
  }

  /** Writes a sanitized offline Bot template folder (`bot.yaml` + `ROLE.md`) to `targetDir`. */
  async exportFromBot(
    bot: BotView,
    targetDir: string,
    packMarketplaceRef?: string | null,
  ): Promise<{ folder: string; stripped: string[]; warnings: string[] }> {
    const sanitized = buildSanitizedInput(bot, packMarketplaceRef)
    const folderName =
      bot.handle
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'bot-template'
    const folder = path.join(path.resolve(targetDir), folderName)
    await mkdir(folder, { recursive: true })
    await Promise.all([
      writeFile(path.join(folder, BOT_TEMPLATE_MANIFEST), sanitized.botYaml, 'utf8'),
      writeFile(path.join(folder, BOT_TEMPLATE_ROLE), sanitized.roleMarkdown, 'utf8'),
    ])
    return { folder, stripped: sanitized.stripped, warnings: sanitized.warnings }
  }

  /** Stages a sanitized Bot template inside managed staging for the unified Publish wizard. */
  async stagePublishFromBot(
    bot: BotView,
    staging: PublishStaging,
    packMarketplaceRef?: string | null,
  ): Promise<{ folder: string; stripped: string[]; warnings: string[] }> {
    const sanitized = buildSanitizedInput(bot, packMarketplaceRef)
    const folder = await staging.stageFiles([
      { path: BOT_TEMPLATE_MANIFEST, data: Buffer.from(sanitized.botYaml, 'utf8') },
      { path: BOT_TEMPLATE_ROLE, data: Buffer.from(sanitized.roleMarkdown, 'utf8') },
    ])
    return { folder, stripped: sanitized.stripped, warnings: sanitized.warnings }
  }
}
