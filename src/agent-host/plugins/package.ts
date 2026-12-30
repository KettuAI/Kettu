// A plugin package as read from its files: the manifest, the skills in `skills/`, the MCP servers
// of `mcp.json`, the icon in `assets/`, and Kettu's own items in `sh.kettu/`. Reading runs
// nothing; an item that does not read is left out with a warning, and only the manifest, Kettu's
// entry in it or an unsafe path refuses the package.

import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { isArtifactTypeName, type ArtifactTypeName } from '@shared/artifact-types'
import { validateCardFiles, type CardFileEntry } from '@shared/market-cards'
import {
  PLUGIN_FOLDERS,
  PLUGIN_ITEM_NAME,
  PLUGIN_NAMESPACE,
  type PluginCard,
  type PluginContents,
  type PluginFolder,
  type PluginItem,
  type PluginLocales,
  type PluginSkill,
  type PluginTexts,
} from '@shared/plugins'
import { PLUGIN_FRAME_FOLDER, PLUGIN_FRAME_LIMITS } from '@shared/plugin-frame/policy'
import type { PluginViewDecl } from '@shared/plugin-views'
import {
  LISTING_FILE,
  LISTING_FILE_BYTES,
  parseListingManifest,
  type ListingManifest,
} from '@shared/listing-manifest'
import { MARKET_ICON_LIMITS } from '@shared/market-publish'
import { t } from '../i18n'
import { frontmatter } from '../marketplace/frontmatter'
import { isIgnoredSkillEntry } from '../marketplace/ignored-entries'
import { SKILL_FILE, SKILL_MD_BYTES, skillFields } from '../marketplace/skill-catalog'
import { parseWorkflow, problemText } from '../workflow/format'
import { allowancesIn } from './allowances'
import { ICON_FILES, iconDataUrl, iconType } from './icon'
import { mergePluginLocales, parseManifest, refusal, type PluginManifest } from './manifest'
import { parseServers, type PortableServer } from './mcp'
import { withIcons } from './slots'

/** A file of a package, by its path inside it with `/` between its parts. */
export interface PackageFile {
  path: string
  data: Buffer
  mode: number
}

export interface PackageLimits {
  files: number
  bytes: number
}

export const PACKAGE_LIMITS: PackageLimits = { files: 2_000, bytes: 50 * 1024 * 1024 }
export const MANIFEST_FILE = 'plugin.json'
const MANIFEST_BYTES = 256 * 1024
const ITEM_BYTES = 256 * 1024
/** The file a folder item of each kind is defined by. */
const ENTRY_FILES: Record<PluginFolder, string> = {
  commands: 'command.md',
  roles: 'role.md',
  workflows: 'workflow.yaml',
  themes: 'theme.json',
  templates: 'template.json',
}
/** The extensions a single-file item of each kind may have; null takes any. */
const FILE_TYPES: Record<PluginFolder, readonly string[] | null> = {
  commands: ['.md'],
  roles: ['.md'],
  workflows: ['.yaml', '.yml'],
  themes: ['.json'],
  templates: null,
}

/** A package read whole: what it holds, and what installing it needs beyond that. */
export interface PluginPackage {
  manifest: PluginManifest
  contents: PluginContents
  servers: PortableServer[]
  files: PackageFile[]
}

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

/** Whether a path stays inside the package on every system. */
export function safePackagePath(file: string): boolean {
  if (file.length === 0 || file.length > 512) return false
  if (/[\\:*?"<>|]/.test(file) || /\p{Cc}/u.test(file)) return false
  return file
    .split('/')
    .every(
      (part) =>
        part !== '' &&
        part !== '.' &&
        part !== '..' &&
        !/[. ]$/.test(part) &&
        !WINDOWS_RESERVED.test(part),
    )
}

function text(file: PackageFile, max: number): string {
  return file.data.subarray(0, max).toString('utf8')
}

function oneLine(value: string | undefined, max = 1_024): string {
  return (value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

/** The skills of `skills/`: each immediate subfolder with a SKILL.md that reads. */
function readSkills(files: readonly PackageFile[], warnings: string[]): PluginSkill[] {
  const skills: PluginSkill[] = []
  for (const file of files) {
    const parts = file.path.split('/')
    if (parts.length !== 3 || parts[0] !== 'skills' || parts[2] !== SKILL_FILE) continue
    const folder = `skills/${parts[1]!}`
    try {
      const fields = skillFields(text(file, SKILL_MD_BYTES), parts[1]!)
      if (skills.some((skill) => skill.name === fields.name)) {
        throw new Error(t('plugins.reason.duplicate', { name: fields.name }))
      }
      skills.push({ ...fields, path: folder })
    } catch (error) {
      warnings.push(t('plugins.warn.item', { path: folder, reason: (error as Error).message }))
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name))
}

const CARD_JUNK = new Set(['.ds_store', 'thumbs.db'])
const CARD_ROOTS = ['cards/', `${PLUGIN_NAMESPACE}/cards/`] as const

/** The reply cards of `cards/` (and `sh.kettu/cards/`): each immediate subfolder that validates. */
function readCards(files: readonly PackageFile[], warnings: string[]): PluginCard[] {
  const grouped = new Map<string, CardFileEntry[]>()
  for (const root of CARD_ROOTS) {
    for (const file of files) {
      if (!file.path.startsWith(root)) continue
      const rest = file.path.slice(root.length)
      const slash = rest.indexOf('/')
      if (slash < 0) continue
      const dir = rest.slice(0, slash)
      const inner = rest.slice(slash + 1)
      if (!dir || dir.startsWith('.') || !inner) continue
      const base = inner.slice(inner.lastIndexOf('/') + 1).toLowerCase()
      if (CARD_JUNK.has(base)) continue
      const folder = `${root}${dir}`
      const list = grouped.get(folder) ?? []
      list.push({ path: inner, bytes: new Uint8Array(file.data) })
      grouped.set(folder, list)
    }
  }
  const cards: PluginCard[] = []
  const seen = new Set<string>()
  for (const [folder, entries] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const checked = validateCardFiles(entries)
    if (!checked.ok) {
      warnings.push(
        t('plugins.warn.item', {
          path: folder,
          reason: checked.problems[0]?.message ?? t('plugins.reason.entry'),
        }),
      )
      continue
    }
    const { id, name, description, locales } = checked.manifest
    if (seen.has(id.toLowerCase())) {
      warnings.push(
        t('plugins.warn.item', {
          path: folder,
          reason: t('plugins.reason.duplicate', { name: id }),
        }),
      )
      continue
    }
    seen.add(id.toLowerCase())
    cards.push({
      name: id,
      title: name,
      description,
      ...(locales ? { locales } : {}),
      path: folder,
    })
  }
  return cards.sort((a, b) => a.name.localeCompare(b.name))
}

function jsonFields(source: string): {
  name?: string
  title?: string
  description?: string
  summary?: string
  type?: ArtifactTypeName
} | null {
  try {
    const raw = JSON.parse(source) as unknown
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
    const { name, title, description, summary, type } = raw as Record<string, unknown>
    return {
      ...(typeof name === 'string' ? { name } : {}),
      ...(typeof title === 'string' ? { title } : {}),
      ...(typeof description === 'string' ? { description } : {}),
      ...(typeof summary === 'string' ? { summary } : {}),
      ...(isArtifactTypeName(type) ? { type } : {}),
    }
  } catch {
    return null
  }
}

/** An item's own name and description from the file that defines it, or why it does not read. */
function itemFields(
  kind: PluginFolder,
  file: PackageFile,
): { title?: string; description: string; artifactType?: ArtifactTypeName } | string {
  const lower = file.path.toLowerCase()
  if (file.data.length > ITEM_BYTES && kind !== 'templates') return t('plugins.reason.tooLarge')
  if (kind === 'workflows') {
    const read = parseWorkflow(file.data.toString('utf8'))
    if (!read.workflow) {
      const problem = read.problems[0]
      return problem ? `${problem.at} ${problemText(problem)}`.trim() : t('plugins.reason.entry')
    }
    return { title: read.workflow.name, description: '' }
  }
  if (lower.endsWith('.md')) {
    const fields = frontmatter(text(file, ITEM_BYTES))
    const title = oneLine(fields.name, 100)
    return { ...(title ? { title } : {}), description: oneLine(fields.description) }
  }
  if (lower.endsWith('.json')) {
    const fields = jsonFields(text(file, ITEM_BYTES))
    if (fields === null) return t('plugins.reason.entry')
    const title = oneLine(fields.name ?? (kind === 'templates' ? fields.title : undefined), 100)
    const description = oneLine(
      fields.description ?? (kind === 'templates' ? fields.summary : undefined),
    )
    return {
      ...(title ? { title } : {}),
      description,
      ...(kind === 'templates' && fields.type ? { artifactType: fields.type } : {}),
    }
  }
  return { description: '' }
}

/** The items of one `sh.kettu/` subfolder: each file, or folder with the kind's own file, is one. */
function readItems(
  kind: PluginFolder,
  files: readonly PackageFile[],
  warnings: string[],
): PluginItem[] {
  const prefix = `${PLUGIN_NAMESPACE}/${kind}/`
  const items: PluginItem[] = []
  const seen = new Set<string>()
  const leftOut = (at: string, reason: string): void => {
    warnings.push(t('plugins.warn.item', { path: at, reason }))
  }
  for (const file of files) {
    if (!file.path.startsWith(prefix)) continue
    const parts = file.path.slice(prefix.length).split('/')
    const first = parts[0]!
    let name: string
    if (parts.length === 1) {
      const ext = path.posix.extname(first)
      const types = FILE_TYPES[kind]
      if (first.startsWith('.')) continue
      if (types && !types.includes(ext.toLowerCase())) {
        leftOut(file.path, t('plugins.reason.type', { types: types.join(', ') }))
        continue
      }
      name = ext ? first.slice(0, -ext.length) : first
    } else if (parts.length === 2 && parts[1] === ENTRY_FILES[kind]) {
      name = first
    } else {
      continue
    }
    const at = `${prefix}${first}`
    if (!PLUGIN_ITEM_NAME.test(name)) {
      leftOut(at, t('plugins.reason.name'))
      continue
    }
    if (seen.has(name.toLowerCase())) {
      leftOut(at, t('plugins.reason.duplicate', { name }))
      continue
    }
    const fields = itemFields(kind, file)
    if (typeof fields === 'string') {
      leftOut(at, fields)
      continue
    }
    seen.add(name.toLowerCase())
    items.push({ name, ...fields, path: file.path })
  }
  // A folder without its kind's file holds nothing Kettu can list.
  const folders = new Set(
    files
      .filter(
        (file) => file.path.startsWith(prefix) && file.path.slice(prefix.length).includes('/'),
      )
      .map((file) => file.path.slice(prefix.length).split('/')[0]!),
  )
  for (const folder of folders) {
    if (!files.some((file) => file.path === `${prefix}${folder}/${ENTRY_FILES[kind]}`)) {
      leftOut(`${prefix}${folder}`, t('plugins.reason.noFile', { file: ENTRY_FILES[kind] }))
    }
  }
  return items.sort((a, b) => a.name.localeCompare(b.name))
}

/** The first icon file that is the image its name says, at most 512 KB, as a data URL. */
function readIcon(files: readonly PackageFile[]): string | null {
  for (const [file, type] of ICON_FILES) {
    const icon = files.find((item) => item.path === file)
    if (icon && icon.data.length <= MARKET_ICON_LIMITS.bytes && iconType(icon.data) === type) {
      return iconDataUrl(icon.data, type)
    }
  }
  return null
}

/**
 * Reads a package from its files. Throws with the reason when it has no manifest Kettu installs,
 * or a file's path could leave the package.
 */
/** The package's `.kettu/listing.json`, the fields that read; null without one. */
function listingOf(files: readonly PackageFile[]): ListingManifest | null {
  const file = files.find((item) => item.path === LISTING_FILE)
  if (!file || file.data.byteLength > LISTING_FILE_BYTES) return null
  return parseListingManifest(file.data.toString('utf8')).manifest
}

export function readPackage(files: readonly PackageFile[], appVersion: string): PluginPackage {
  const seen = new Set<string>()
  for (const file of files) {
    if (!safePackagePath(file.path)) {
      throw refusal(t('plugins.unsafePath', { path: file.path.slice(0, 200) }))
    }
    // Paths that differ only in case or normalization collide on macOS and Windows volumes.
    const key = file.path.normalize('NFC').toLowerCase()
    if (seen.has(key)) {
      throw refusal(t('plugins.unsafePath', { path: file.path.slice(0, 200) }))
    }
    seen.add(key)
  }
  const manifestFile = files.find((file) => file.path === MANIFEST_FILE)
  if (!manifestFile) throw refusal(t('plugins.noManifest'))
  if (manifestFile.data.length > MANIFEST_BYTES) throw refusal(t('plugins.notJson'))
  const manifest = parseManifest(manifestFile.data.toString('utf8'), appVersion)
  const warnings = [...manifest.warnings]
  const kettu = manifest.kettu
  if (kettu?.script && !files.some((file) => file.path === kettu.script)) {
    throw refusal(t('plugins.noScript', { path: kettu.script }))
  }
  checkPages(files, kettu?.views ?? [])
  const skills = readSkills(files, warnings)
  const cards = readCards(files, warnings)
  const mcp = files.find((file) => file.path === 'mcp.json')
  const servers = mcp
    ? parseServers(text(mcp, MANIFEST_BYTES), manifest.spec, files, kettu?.settings ?? [], warnings)
    : []
  const folder = (kind: PluginFolder): PluginItem[] => readItems(kind, files, warnings)
  const hooks = files.some((file) => file.path === 'hooks.json' || file.path.startsWith('hooks/'))
  if (hooks) warnings.push(t('plugins.warn.hooks'))
  const unknown = new Set(
    files
      .filter((file) => file.path.startsWith(`${PLUGIN_NAMESPACE}/`))
      .map((file) => file.path.split('/')[1]!)
      .filter((name) => !(PLUGIN_FOLDERS as readonly string[]).includes(name)),
  )
  // The script, what it loads, its pages and its icons may live anywhere in the namespace's folder; native.json is a Tier 3 descriptor.
  const scriptTop = kettu?.script?.startsWith(`${PLUGIN_NAMESPACE}/`)
    ? kettu.script.split('/')[1]
    : undefined
  const iconTops = new Set(
    (kettu?.slots ?? []).map((entry) => entry.iconFile?.split('/')).map((parts) => parts?.[1]),
  )
  const pageTop = kettu?.views.some((view) => view.entry) ? PLUGIN_FRAME_FOLDER.split('/')[1] : ''
  for (const name of unknown) {
    if (name === pageTop) continue
    if (name === scriptTop || name === 'native.json' || name === 'cards' || iconTops.has(name)) {
      continue
    }
    warnings.push(
      t('plugins.warn.item', {
        path: `${PLUGIN_NAMESPACE}/${name}`,
        reason: t('plugins.reason.unknownFolder'),
      }),
    )
  }
  const kettuTextLocales: PluginLocales = {}
  for (const [lang, value] of Object.entries(kettu?.titles ?? {})) {
    const trimmed = value.trim()
    if (trimmed) kettuTextLocales[lang] = { ...(kettuTextLocales[lang] ?? {}), title: trimmed }
  }
  for (const [lang, value] of Object.entries(kettu?.descriptions ?? {})) {
    const trimmed = value.trim()
    if (trimmed) {
      kettuTextLocales[lang] = { ...(kettuTextLocales[lang] ?? {}), description: trimmed }
    }
  }
  // `.kettu/listing.json` holds the listing's text and wins over the manifest's `sh.kettu` entry.
  const listing = listingOf(files)
  const listingLocales: PluginLocales = {}
  for (const [lang, entry] of Object.entries(listing?.locales ?? {})) {
    listingLocales[lang] = {
      ...(entry.name ? { name: entry.name, title: entry.name } : {}),
      ...(entry.description ? { description: entry.description } : {}),
    }
  }
  const mergedLocales = mergePluginLocales(
    manifest.i18n,
    manifest.locales,
    kettuTextLocales,
    kettu?.locales,
    listingLocales,
  )
  const titles: PluginTexts = {}
  const descriptions: PluginTexts = {}
  for (const source of [
    manifest.i18n,
    manifest.locales,
    kettuTextLocales,
    kettu?.locales,
    listingLocales,
  ]) {
    if (!source) continue
    for (const [lang, entry] of Object.entries(source)) {
      const localizedTitle = entry.title ?? entry.name
      if (localizedTitle) titles[lang] = localizedTitle
      const localizedDesc = entry.description ?? entry.summary
      if (localizedDesc) descriptions[lang] = localizedDesc
    }
  }
  const hasNativeFile = files.some(
    (file) => file.path === 'native.json' || file.path === `${PLUGIN_NAMESPACE}/native.json`,
  )
  const native =
    hasNativeFile ||
    (kettu?.native !== null && kettu?.native !== false && kettu?.native !== undefined)
  const category = listing?.category ?? kettu?.category ?? manifest.category
  const tags = listing?.tags ?? kettu?.tags ?? []
  const commands = folder('commands')
  const contents: PluginContents = {
    name: manifest.name,
    title: manifest.displayName ?? manifest.name,
    description: oneLine(manifest.description, 2_000),
    version: manifest.version,
    author: manifest.author,
    homepage: manifest.homepage,
    repository: manifest.repository,
    license: manifest.license,
    titles,
    descriptions,
    ...(category !== null ? { category } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(Object.keys(mergedLocales).length > 0 ? { locales: mergedLocales } : {}),
    ...(native ? { native: true } : {}),
    ...(kettu?.programs ? { programs: kettu.programs } : {}),
    kettu: kettu?.kettu ?? null,
    icon: readIcon(files),
    skills,
    servers: servers.map(({ name, type, runs }) => ({ name, type, runs })),
    commands,
    roles: folder('roles'),
    workflows: folder('workflows'),
    themes: folder('themes'),
    templates: folder('templates'),
    ...(cards.length > 0 ? { cards } : {}),
    allows: allowancesIn({ skills, commands }, files),
    script: kettu?.script && kettu.api !== null ? { entry: kettu.script, api: kettu.api } : null,
    permissions: kettu?.permissions ?? [],
    events: kettu?.events ?? [],
    settings: kettu?.settings ?? [],
    ...(kettu && kettu.sections.length > 0 ? { settingSections: kettu.sections } : {}),
    tools: kettu?.tools ?? [],
    ...(kettu?.background ? { background: kettu.background } : {}),
    ...(kettu && kettu.provides.length > 0 ? { provides: kettu.provides } : {}),
    ...(kettu && kettu.requires.length > 0 ? { requires: kettu.requires } : {}),
    views: kettu?.views ?? [],
    actions: kettu?.actions ?? [],
    slots: withIcons(kettu?.slots ?? [], files, warnings),
    mentions: kettu?.mentions ?? [],
    links: kettu?.links ?? [],
    channels: kettu?.channels ?? [],
    botChannels: kettu?.botChannels ?? [],
    syncBackend: kettu?.syncBackend ?? null,
    memoryBackend: kettu?.memoryBackend ?? null,
    quotaSource: kettu?.quotaSource ?? null,
    hooks,
    warnings,
  }
  return { manifest, contents, servers, files: [...files] }
}

/** Refuses a package whose own pages are missing or too large to draw. */
function checkPages(files: readonly PackageFile[], views: readonly PluginViewDecl[]): void {
  const pages = views.filter((view) => view.entry !== undefined)
  if (pages.length === 0) return
  for (const { id, entry } of pages) {
    if (!files.some((file) => `./${file.path}` === entry)) {
      throw refusal(t('plugins.viewNoFile', { view: id, path: entry }))
    }
  }
  const bytes = files
    .filter((file) => file.path.startsWith(PLUGIN_FRAME_FOLDER))
    .reduce((sum, file) => sum + file.data.length, 0)
  if (bytes <= PLUGIN_FRAME_LIMITS.files) return
  const mb = PLUGIN_FRAME_LIMITS.files / 1024 / 1024
  throw refusal(t('plugins.viewFiles', { folder: PLUGIN_FRAME_FOLDER, mb }))
}

/**
 * A folder's files for a package. A link anywhere in it refuses the folder, so nothing is read
 * from outside it; `.git` is passed over. Of a folder its author works in, the dependencies and
 * other entries a publish leaves out are passed over too.
 */
export async function readPackageFolder(
  root: string,
  limits: PackageLimits = PACKAGE_LIMITS,
  authored = false,
  /** Files and folders that are no part of the package. */
  skip: readonly string[] = [],
): Promise<PackageFile[]> {
  const files: PackageFile[] = []
  let bytes = 0
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (prefix === '' && entry.name === '.git') continue
      if (authored && isIgnoredSkillEntry(entry)) continue
      const full = path.join(dir, entry.name)
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (skip.includes(relative)) continue
      if (entry.isSymbolicLink()) throw refusal(t('plugins.link', { path: relative }))
      if (entry.isDirectory()) {
        await walk(full, relative)
        continue
      }
      if (!entry.isFile()) continue
      const info = await lstat(full)
      bytes += info.size
      if (files.length >= limits.files || bytes > limits.bytes) {
        throw refusal(
          t('plugins.tooLarge', { files: limits.files, mb: limits.bytes / (1024 * 1024) }),
        )
      }
      files.push({ path: relative, data: await readFile(full), mode: info.mode })
    }
  }
  await walk(root, '')
  return files
}
