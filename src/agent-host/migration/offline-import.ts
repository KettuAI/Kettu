// Offline standard migration folder (`kettu-migration.json`), Bot export (`.zip`),
// and `ROLE.md` / `SOUL.md` folder reader with strict path-traversal, symlink-escape,
// zip-bomb, and secret-scanning protection.
// Designed for reuse by Settings › Import & Migration (#3451) and Unified Import Bot (#6809).

import { append } from '@shared/append'
import type { Dirent } from 'node:fs'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type JSZip from 'jszip'
import {
  normalizeBotAvatar,
  slugifyBotHandle,
  type BotAvatar,
  type BotMoveFile,
} from '@shared/bots'
import {
  MIGRATION_MAX_BOT_HANDLE_CHARS,
  MIGRATION_MAX_BOT_ID_CHARS,
  MIGRATION_MAX_BOT_MEMORIES,
  MIGRATION_MAX_BOT_NAME_CHARS,
  MIGRATION_MAX_BOT_ROUTINES,
  MIGRATION_MAX_BOT_SKILL_REFS,
  MIGRATION_MAX_TEXT_CHARS,
  MIGRATION_MAX_WORKSPACE_FILES,
  MIGRATION_SCHEMA_VERSION,
  validateMigrationPlanV1,
  type MigratedBot,
  type MigratedBotMemory,
  type MigrationBotRoleSource,
  type MigratedBotRoutine,
  type MigrationPlanV1,
  type SkippedItem,
} from '@shared/migration-contract'
import { t } from '../i18n'
import { isGeneratedMemoryIndex } from '../memory/entry-file'
import { isMacosExtra, readBotPackage, type BotPackageSource } from './bot-package'
import {
  isMigrationCredentialPath,
  sanitizeMigrationPlanSecrets,
  scanMigrationFileForSecrets,
} from './secret-scan'
import { BOT_ZIP_LIMITS, declaredZipEntrySize, openZip, ZipLimitError } from './zip-reader'

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024
const MAX_BOT_FILE_BYTES = 512 * 1024
const MAX_SPACE_FILE_BYTES = BOT_ZIP_LIMITS.entryBytes
const MAX_SPACE_FILES = MIGRATION_MAX_WORKSPACE_FILES
const MAX_PREVIEW_SPACE_FILES = 10_000
const MAX_SKIPPED_SPACE_ITEMS = 1_000
const MAX_SPACE_TOTAL_BYTES = 8 * 1024 * 1024
const UNIX_FILE_TYPE_MASK = 0o170000
const UNIX_SYMLINK_MODE = 0o120000

function compareDirentNames(a: Dirent, b: Dirent): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

/** The folder or `.zip` a Bot was read from, which its `space/` files are restored from later. */
export interface OfflineBotSource {
  botId: string
  path: string
}

export interface OfflineImportInspectResult {
  plan: MigrationPlanV1
  sourceLabel: string
  /** Null for a manifest, whose Bots only claim where they came from. */
  botSource: OfflineBotSource | null
}

async function isSafeContainedPath(rootDir: string, candidate: string): Promise<boolean> {
  try {
    const resolvedRoot = await realpath(path.resolve(rootDir))
    const resolvedCandidate = path.resolve(resolvedRoot, candidate)
    await lstat(resolvedCandidate)
    const realCandidate = await realpath(resolvedCandidate)
    const rel = path.relative(resolvedRoot, realCandidate)
    if (rel === '') return true
    return !rel.startsWith('..') && rel !== '..' && !path.isAbsolute(rel)
  } catch {
    return false
  }
}

async function readSafeTextFile(rootDir: string, filePath: string): Promise<string | null> {
  if (!(await isSafeContainedPath(rootDir, filePath))) return null
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size > MAX_BOT_FILE_BYTES) return null
    return await readFile(filePath, 'utf8')
  } catch {
    return null
  }
}

function parseBotMetaJson(raw: string | null): {
  name?: string
  handle?: string
  description?: string
  avatar?: BotAvatar
  skillRefs: string[]
  routines: MigratedBotRoutine[]
} {
  if (!raw) return { skillRefs: [], routines: [] }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { skillRefs: [], routines: [] }
    }
    const name =
      typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : undefined
    const handle =
      typeof parsed.handle === 'string' && parsed.handle.trim() ? parsed.handle.trim() : undefined
    const description =
      typeof parsed.description === 'string' && parsed.description.trim()
        ? parsed.description.trim()
        : undefined
    const normalizedAvatar = parsed.avatar !== undefined ? normalizeBotAvatar(parsed.avatar) : null
    const avatar =
      normalizedAvatar &&
      (normalizedAvatar.kind === 'preset' || normalizedAvatar.kind === 'monogram')
        ? normalizedAvatar
        : undefined
    const skillRefs = Array.isArray(parsed.skillRefs)
      ? parsed.skillRefs.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : []
    const routines: MigratedBotRoutine[] = Array.isArray(parsed.routines)
      ? parsed.routines.flatMap((entry) => {
          if (!entry || typeof entry !== 'object') return []
          const rec = entry as Record<string, unknown>
          if (typeof rec.name !== 'string' || typeof rec.schedule !== 'string') return []
          if (!rec.name.trim() || !rec.schedule.trim()) return []
          return [
            {
              name: rec.name.trim(),
              schedule: rec.schedule.trim(),
              ...(typeof rec.prompt === 'string' ? { prompt: rec.prompt } : {}),
              enabled: false as const,
            },
          ]
        })
      : []
    return { name, handle, description, avatar, skillRefs, routines }
  } catch {
    return { skillRefs: [], routines: [] }
  }
}

function isZipSymlink(entry: JSZip.JSZipObject): boolean {
  const perms = (entry as { unixPermissions?: number | null }).unixPermissions
  if (typeof perms !== 'number' || !Number.isFinite(perms)) return false
  return (perms & UNIX_FILE_TYPE_MASK) === UNIX_SYMLINK_MODE
}

/** A file of an archive that passed the path checks. */
interface ZipFile {
  /** Its path in the archive with `/` between its parts, and those parts. */
  name: string
  parts: string[]
  entry: JSZip.JSZipObject
}

/** Sorts out links, paths that leave the archive and what macOS added; every reader starts here. */
function checkZipEntries(entries: JSZip.JSZipObject[]): {
  files: ZipFile[]
  rejected: SkippedItem[]
} {
  const files: ZipFile[] = []
  const rejected: SkippedItem[] = []
  for (const entry of entries) {
    const originalName = (entry as { unsafeOriginalName?: string }).unsafeOriginalName ?? entry.name
    const reject = (reason: string): void => {
      rejected.push({ source: 'orca', category: 'symlink-escape', label: originalName, reason })
    }
    const cleanOriginal = originalName.replace(/\\/g, '/').replace(/^\.\//, '')
    const name = entry.name.replace(/\\/g, '/').replace(/^\.\//, '')
    if (isZipSymlink(entry)) {
      reject('Archive entry is a symbolic link and was rejected')
      continue
    }
    if (!isSafeZipEntryName(cleanOriginal) || !isSafeZipEntryName(name)) {
      reject('Archive entry contains disallowed path traversal')
      continue
    }
    const parts = zipPathParts(name)
    if (parts.some((part, index) => isMacosExtra(part, index < parts.length - 1))) continue
    files.push({ name, parts, entry })
  }
  return { files, rejected }
}

function zipPackageSource(
  files: ZipFile[],
  folders: string[],
  read: (entry: JSZip.JSZipObject) => Promise<Buffer>,
): BotPackageSource {
  const folderPaths = [
    ...files.map((file) => file.parts.slice(0, -1)),
    ...folders.map((name) => zipPathParts(name)),
  ]
  const named = new Map(
    files
      .filter((file) => !isMigrationCredentialPath(file.name))
      .map((file) => [file.parts.join('/'), file]),
  )
  return {
    foldersIn: async (folder) => [
      ...new Set(folderPaths.flatMap((parts) => pathInside(parts, folder)?.slice(0, 1) ?? [])),
    ],
    filesIn: async (folder) =>
      [...named.values()].flatMap((file) => {
        const inside = pathInside(file.parts, folder)
        return inside?.length === 1 ? inside : []
      }),
    read: async (folder, name) => {
      const file = named.get(folder ? `${folder}/${name}` : name)
      return file ? (await read(file.entry)).toString('utf8') : null
    },
  }
}

/** The parts of a path below `folder`, itself named with `/`, or null when it is not in there. */
function pathInside(parts: string[], folder: string): string[] | null {
  const outer = folder ? folder.split('/') : []
  if (parts.length <= outer.length || outer.some((part, index) => part !== parts[index])) {
    return null
  }
  return parts.slice(outer.length)
}

/** A workspace file's path in `space/`, or null for a file that is not in there. */
function spacePath(file: ZipFile, spaceFolder: string | null): string | null {
  const rel = spaceFolder === null ? null : pathInside(file.parts, spaceFolder)?.join('/')
  return rel && isSafeZipEntryName(rel) ? rel : null
}

function folderPackageSource(targetFolder: string): BotPackageSource {
  const list = (folder: string): Promise<Dirent[]> =>
    readdir(path.join(targetFolder, folder), { withFileTypes: true }).catch(() => [])
  return {
    // A link to a folder is no folder here, as an archive's links are not followed either.
    foldersIn: async (folder) =>
      (await list(folder)).filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    filesIn: async (folder) =>
      (await list(folder)).filter((entry) => !entry.isDirectory()).map((entry) => entry.name),
    read: (folder, name) => readSafeTextFile(targetFolder, path.join(targetFolder, folder, name)),
  }
}

/** Whether an entry found in a Bot's folder may be read: it is no link and lies in that folder. */
async function isOwnEntry(folderPath: string, entry: Dirent, fullPath: string): Promise<boolean> {
  return !entry.isSymbolicLink() && (await isSafeContainedPath(folderPath, fullPath))
}

async function listFolderSkillRefs(folderPath: string): Promise<string[]> {
  const skillsDir = path.join(folderPath, '.agents', 'skills')
  if (!(await isSafeContainedPath(folderPath, skillsDir))) return []
  const entries = await readdir(skillsDir, { withFileTypes: true }).catch(() => [])
  const out: string[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = path.join(skillsDir, entry.name)
    if (!(await isSafeContainedPath(folderPath, full))) continue
    out.push(`.agents/skills/${entry.name}`)
    // Stop one past the contract limit so preview reports overflow instead of truncating.
    if (out.length > MIGRATION_MAX_BOT_SKILL_REFS) break
  }
  return out
}

function normalizeOfflineBotIdentity(
  prefix: 'offline-bot' | 'offline-zip',
  rawName: string,
  rawHandle?: string,
): { id: string; name: string; handle: string } {
  const name = rawName.slice(0, MIGRATION_MAX_BOT_NAME_CHARS).trim() || 'Imported Bot'
  const fallbackHandle = slugifyBotHandle(name).slice(0, MIGRATION_MAX_BOT_HANDLE_CHARS) || 'bot'
  const handle =
    (rawHandle ?? fallbackHandle).slice(0, MIGRATION_MAX_BOT_HANDLE_CHARS).trim() || fallbackHandle
  const id = `${prefix}-${handle}`.slice(0, MIGRATION_MAX_BOT_ID_CHARS)
  return { id, name, handle }
}

function assertOfflineBotLimits(counts: {
  memories?: number
  routines?: number
  skills?: number
}): void {
  if (counts.memories !== undefined && counts.memories > MIGRATION_MAX_BOT_MEMORIES) {
    throw new Error(t('migration.botTooManyMemories', { max: MIGRATION_MAX_BOT_MEMORIES }))
  }
  if (counts.routines !== undefined && counts.routines > MIGRATION_MAX_BOT_ROUTINES) {
    throw new Error(t('migration.botTooManyRoutines', { max: MIGRATION_MAX_BOT_ROUTINES }))
  }
  if (counts.skills !== undefined && counts.skills > MIGRATION_MAX_BOT_SKILL_REFS) {
    throw new Error(t('migration.botTooManySkills', { max: MIGRATION_MAX_BOT_SKILL_REFS }))
  }
}

function finalizeOfflineBotPlan(
  rawPlan: MigrationPlanV1,
  sourceLabel: string,
  sourcePath: string,
): OfflineImportInspectResult {
  const sanitized = sanitizeMigrationPlanSecrets(rawPlan)
  const validated = validateMigrationPlanV1(sanitized)
  if (!validated.ok) {
    throw new Error(`Invalid offline Bot package: ${validated.error}`)
  }
  const bot = validated.plan.bots[0]
  return {
    plan: validated.plan,
    sourceLabel,
    botSource: bot ? { botId: bot.id, path: sourcePath } : null,
  }
}

async function countFolderSpaceFiles(
  folderPath: string,
  spaceDir: string,
  skipped: SkippedItem[],
  botName: string,
): Promise<{ total: number; markdown: number; rejected: number }> {
  if (!(await isSafeContainedPath(folderPath, spaceDir))) {
    return { total: 0, markdown: 0, rejected: 0 }
  }
  let total = 0
  let eligible = 0
  let markdown = 0
  let rejected = 0
  let skippedSpace = 0
  const fileTooLarge = (): string =>
    t('migration.fileTooLarge', { mb: MAX_SPACE_FILE_BYTES / 1024 / 1024 })
  const tooManyFiles = (): string => t('migration.workspaceTooManyFiles', { max: MAX_SPACE_FILES })
  const walk = async (dir: string, prefix: string): Promise<void> => {
    if (total >= MAX_PREVIEW_SPACE_FILES) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    entries.sort(compareDirentNames)
    for (const entry of entries) {
      if (total >= MAX_PREVIEW_SPACE_FILES) break
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = path.join(dir, entry.name)
      if (isMacosExtra(entry.name, entry.isDirectory())) continue
      if (isMigrationCredentialPath(rel)) {
        skipped.push({
          source: 'orca',
          category: 'credential',
          label: `${botName}/space/${rel}`,
          reason: 'Credential file excluded from workspace import',
          path: full,
        })
        continue
      }
      if (!(await isOwnEntry(folderPath, entry, full))) {
        rejected += 1
        skipped.push({
          source: 'orca',
          category: 'symlink-escape',
          label: `${botName}/space/${rel}`,
          reason: 'Symlink in bot folder was not followed',
          path: full,
        })
        continue
      }
      const info = await stat(full).catch(() => null)
      if (!info) continue
      if (info.isDirectory()) {
        await walk(full, rel)
      } else if (info.isFile()) {
        if (info.size > MAX_SPACE_FILE_BYTES) {
          if (skippedSpace < MAX_SKIPPED_SPACE_ITEMS) {
            skippedSpace += 1
            skipped.push({
              source: 'orca',
              category: 'unsupported',
              label: `${botName}/space/${rel}`,
              reason: fileTooLarge(),
              path: rel,
            })
          }
          continue
        }
        total += 1
        if (entry.name.toLowerCase().endsWith('.md')) markdown += 1
        if (eligible < MAX_SPACE_FILES) {
          eligible += 1
        } else if (skippedSpace < MAX_SKIPPED_SPACE_ITEMS) {
          skippedSpace += 1
          skipped.push({
            source: 'orca',
            category: 'unsupported',
            label: `${botName}/space/${rel}`,
            reason: tooManyFiles(),
            path: rel,
          })
        }
      }
    }
  }
  await walk(spaceDir, '')
  return { total, markdown, rejected }
}

async function inspectStandardMigrationManifest(
  manifestFile: string,
): Promise<OfflineImportInspectResult> {
  const rootDir = path.dirname(manifestFile)
  if (!(await isSafeContainedPath(rootDir, manifestFile))) {
    throw new Error('Selected migration manifest escapes its root folder')
  }
  const info = await stat(manifestFile)
  if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) {
    throw new Error('kettu-migration.json is missing or exceeds the 16 MB size limit')
  }
  const rawText = await readFile(manifestFile, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new Error('kettu-migration.json is not valid JSON')
  }
  const validated = validateMigrationPlanV1(parsed)
  if (!validated.ok) {
    throw new Error(`Invalid kettu-migration.json: ${validated.error}`)
  }
  const sanitized = sanitizeMigrationPlanSecrets(validated.plan)
  const label = path.basename(rootDir) || 'Offline migration folder'
  return { plan: sanitized, sourceLabel: label, botSource: null }
}

async function inspectBotFolder(targetFolder: string): Promise<OfflineImportInspectResult> {
  const skipped: SkippedItem[] = []
  let rejected = 0
  const files = await readBotPackage(folderPackageSource(targetFolder))
  const folderPath = path.join(targetFolder, files.folder)
  const { role: roleFileText, soul: soulFileText, botJson: botJsonText } = files
  const roleText = roleFileText ?? soulFileText
  const roleSource: MigrationBotRoleSource =
    roleFileText !== null ? 'ROLE.md' : soulFileText !== null ? 'SOUL.md' : 'none'

  if (roleText === null && botJsonText === null) {
    throw new Error('Folder does not contain kettu-migration.json, ROLE.md, SOUL.md, or bot.json')
  }

  const meta = parseBotMetaJson(botJsonText)
  assertOfflineBotLimits({ routines: meta.routines.length })
  const fallbackName = path.basename(folderPath) || 'Imported Bot'
  const { id, name, handle } = normalizeOfflineBotIdentity(
    'offline-bot',
    meta.name ?? fallbackName,
    meta.handle,
  )
  const memories: MigratedBotMemory[] = []

  if (files.memory !== null) {
    memories.push({
      filename: 'MEMORY.md',
      content: files.memory.slice(0, MIGRATION_MAX_TEXT_CHARS),
    })
  }

  const memoryDir = files.memoryFolder && path.join(targetFolder, files.memoryFolder)
  if (memoryDir && (await isSafeContainedPath(folderPath, memoryDir))) {
    const entries = await readdir(memoryDir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (isMacosExtra(entry.name, entry.isDirectory())) continue
      const fullPath = path.join(memoryDir, entry.name)
      if (isMigrationCredentialPath(entry.name)) {
        skipped.push({
          source: 'orca',
          category: 'credential',
          label: `${name}/${entry.name}`,
          reason: 'Credential file excluded from offline import',
          path: fullPath,
        })
        continue
      }
      if (!(await isOwnEntry(folderPath, entry, fullPath))) {
        rejected += 1
        skipped.push({
          source: 'orca',
          category: 'symlink-escape',
          label: `${name}/${entry.name}`,
          reason: 'Symlink in bot folder was not followed',
          path: fullPath,
        })
        continue
      }
      if (!entry.name.toLowerCase().endsWith('.md')) continue
      const content = await readSafeTextFile(folderPath, fullPath)
      if (content === null || isGeneratedMemoryIndex(entry.name, content)) continue
      if (content.trim().length > 0) {
        assertOfflineBotLimits({ memories: memories.length + 1 })
        memories.push({
          filename: `memory/${entry.name}`,
          content: content.slice(0, MIGRATION_MAX_TEXT_CHARS),
        })
      }
    }
  }

  const discoveredSkills = await listFolderSkillRefs(folderPath)
  const mergedSkills = Array.from(new Set([...meta.skillRefs, ...discoveredSkills]))
  assertOfflineBotLimits({ skills: mergedSkills.length })
  const spaceStats = files.spaceFolder
    ? await countFolderSpaceFiles(
        folderPath,
        path.join(targetFolder, files.spaceFolder),
        skipped,
        name,
      )
    : { total: 0, markdown: 0, rejected: 0 }
  rejected += spaceStats.rejected

  const bot: MigratedBot = {
    id,
    source: 'orca',
    origin: 'folder',
    roleSource,
    name,
    handle,
    ...(meta.description ? { description: meta.description } : {}),
    ...(meta.avatar ? { avatar: meta.avatar } : {}),
    roleMarkdown: (roleText ?? '').slice(0, MIGRATION_MAX_TEXT_CHARS),
    memories,
    skillRefs: mergedSkills,
    routines: meta.routines,
    sourcePath: folderPath,
    workspaceFileCount: spaceStats.total,
    workspaceMarkdownCount: spaceStats.markdown,
    ...(rejected > 0 ? { zipTraversalRejectedCount: rejected } : {}),
  }

  return finalizeOfflineBotPlan(
    {
      schemaVersion: MIGRATION_SCHEMA_VERSION,
      migratorVersion: 'offline-folder',
      generatedAt: new Date().toISOString(),
      sources: [],
      projects: [],
      sessions: [],
      bots: [bot],
      repoInitScripts: [],
      skipped,
      warnings: [],
    },
    name,
    folderPath,
  )
}

function isSafeZipEntryName(entryName: string): boolean {
  if (!entryName || entryName.includes('\0')) return false
  const normalized = entryName.replace(/\\/g, '/')
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false
  const segments = normalized.split('/')
  return !segments.some((seg) => seg === '..')
}

/** The parts of an archive path, whichever separator wrote it and without `.` parts. */
function zipPathParts(entryName: string): string[] {
  return entryName.split(/[\\/]/).filter((part) => part !== '' && part !== '.')
}

async function inspectZipArchive(zipPath: string): Promise<OfflineImportInspectResult> {
  const { entries, folders, read, verify } = await openZip(zipPath)
  const archiveSizeBytes = (await stat(zipPath)).size

  const checked = checkZipEntries(entries)
  const rejected = checked.rejected.length
  const skipped: SkippedItem[] = [...checked.rejected]
  const readable = checked.files.filter((file) => {
    if (!isMigrationCredentialPath(file.name)) return true
    skipped.push({
      source: 'orca',
      category: 'credential',
      label: file.name,
      reason: 'Credential file excluded from archive import',
    })
    return false
  })

  // Case 1: Archive contains a standard `kettu-migration.json` plan. One in a workspace is a file
  // like any other there.
  const manifest = readable.find(
    ({ parts }) =>
      parts.at(-1) === 'kettu-migration.json' &&
      !parts.slice(0, -1).some((part) => part.toLowerCase() === 'space'),
  )
  if (manifest) {
    const text = (await read(manifest.entry)).toString('utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error('Archive kettu-migration.json is not valid JSON')
    }
    const validated = validateMigrationPlanV1(parsed)
    if (!validated.ok) {
      throw new Error(`Invalid kettu-migration.json in archive: ${validated.error}`)
    }
    const merged = sanitizeMigrationPlanSecrets({
      ...validated.plan,
      skipped: [...validated.plan.skipped, ...skipped],
    })
    return { plan: merged, sourceLabel: path.basename(zipPath), botSource: null }
  }

  // Case 2: Kettu Bot export `.zip` (`bot.json`, `ROLE.md`/`SOUL.md`, `memory/*.md`, `space/*`).
  const files = await readBotPackage(zipPackageSource(checked.files, folders, read))
  const { role: roleFileText, soul: soulFileText, botJson: botJsonText } = files
  const roleText = roleFileText ?? soulFileText
  const roleSource: MigrationBotRoleSource =
    roleFileText !== null ? 'ROLE.md' : soulFileText !== null ? 'SOUL.md' : 'none'
  if (botJsonText === null && roleText === null) {
    throw new Error('Archive does not contain kettu-migration.json, bot.json, ROLE.md, or SOUL.md')
  }

  const meta = parseBotMetaJson(botJsonText)
  assertOfflineBotLimits({ routines: meta.routines.length, skills: meta.skillRefs.length })
  const fallbackName = path.basename(zipPath, path.extname(zipPath)) || 'Imported Bot'
  const { id, name, handle } = normalizeOfflineBotIdentity(
    'offline-zip',
    meta.name ?? fallbackName,
    meta.handle,
  )

  const memories: MigratedBotMemory[] = []
  if (files.memory !== null) {
    memories.push({
      filename: 'MEMORY.md',
      content: files.memory.slice(0, MIGRATION_MAX_TEXT_CHARS),
    })
  }
  for (const file of readable) {
    const inMemory = files.memoryFolder ? pathInside(file.parts, files.memoryFolder) : null
    const base = inMemory?.length === 1 ? inMemory[0]! : null
    if (base === null || !base.toLowerCase().endsWith('.md')) continue
    const content = (await read(file.entry)).toString('utf8')
    if (content.trim().length === 0 || isGeneratedMemoryIndex(base, content)) continue
    assertOfflineBotLimits({ memories: memories.length + 1 })
    memories.push({
      filename: `memory/${base}`,
      content: content.slice(0, MIGRATION_MAX_TEXT_CHARS),
    })
  }

  let workspaceFileCount = 0
  let workspaceMarkdownCount = 0
  let eligibleSpaceFiles = 0
  let spaceBytes = 0
  let skippedSpace = 0
  const fileTooLarge = (): string =>
    t('migration.fileTooLarge', { mb: MAX_SPACE_FILE_BYTES / 1024 / 1024 })
  const tooManyFiles = (): string => t('migration.workspaceTooManyFiles', { max: MAX_SPACE_FILES })
  const skipSpace = (rel: string, reason: string): void => {
    if (skippedSpace >= MAX_SKIPPED_SPACE_ITEMS) return
    skippedSpace += 1
    skipped.push({
      source: 'orca',
      category: 'unsupported',
      label: `${name}/space/${rel}`,
      reason,
      path: rel,
    })
  }
  for (const file of readable) {
    const spaceRel = spacePath(file, files.spaceFolder)
    if (spaceRel === null) continue
    const declaredSize = declaredZipEntrySize(file.entry)
    if (declaredSize !== undefined && declaredSize > MAX_SPACE_FILE_BYTES) {
      skipSpace(spaceRel, fileTooLarge())
      continue
    }
    if (eligibleSpaceFiles >= MAX_SPACE_FILES) {
      workspaceFileCount += 1
      if (spaceRel.toLowerCase().endsWith('.md')) workspaceMarkdownCount += 1
      skipSpace(spaceRel, tooManyFiles())
      continue
    }
    if (declaredSize !== undefined && spaceBytes + declaredSize > MAX_SPACE_TOTAL_BYTES) {
      skipSpace(spaceRel, t('migration.workspaceFull'))
      break
    }
    let actualBytes: number
    try {
      actualBytes = await verify(file.entry)
    } catch (error) {
      if (!(error instanceof ZipLimitError)) throw error
      if (error.limit === 'entry') {
        skipSpace(spaceRel, fileTooLarge())
        continue
      }
      skipSpace(spaceRel, t('migration.workspaceFull'))
      break
    }
    if (actualBytes > MAX_SPACE_FILE_BYTES) {
      skipSpace(spaceRel, fileTooLarge())
      continue
    }
    if (spaceBytes + actualBytes > MAX_SPACE_TOTAL_BYTES) {
      skipSpace(spaceRel, t('migration.workspaceFull'))
      break
    }
    spaceBytes += actualBytes
    eligibleSpaceFiles += 1
    workspaceFileCount += 1
    if (spaceRel.toLowerCase().endsWith('.md')) workspaceMarkdownCount += 1
  }

  const bot: MigratedBot = {
    id,
    source: 'orca',
    origin: 'kettu-zip',
    roleSource,
    name,
    handle,
    ...(meta.description ? { description: meta.description } : {}),
    ...(meta.avatar ? { avatar: meta.avatar } : {}),
    roleMarkdown: (roleText ?? '').slice(0, MIGRATION_MAX_TEXT_CHARS),
    memories,
    skillRefs: meta.skillRefs,
    routines: meta.routines,
    sourcePath: zipPath,
    workspaceFileCount,
    workspaceMarkdownCount,
    archiveSizeBytes,
    zipChecked: true,
    ...(rejected > 0 ? { zipTraversalRejectedCount: rejected } : {}),
  }

  return finalizeOfflineBotPlan(
    {
      schemaVersion: MIGRATION_SCHEMA_VERSION,
      migratorVersion: 'offline-zip',
      generatedAt: new Date().toISOString(),
      sources: [],
      projects: [],
      sessions: [],
      bots: [bot],
      repoInitScripts: [],
      skipped,
      warnings: [],
    },
    path.basename(zipPath),
    zipPath,
  )
}

/**
 * Safely extracts non-credential, secret-scanned `space/` files from an offline Bot `.zip`
 * archive or folder so they can be restored into a newly created standalone Bot's workspace.
 */
export async function extractBotWorkspaceFilesFromTarget(
  targetPath: string,
  botName: string,
): Promise<{ files: BotMoveFile[]; skipped: SkippedItem[] }> {
  const resolved = path.resolve(targetPath)
  const info = await stat(resolved)

  const files: BotMoveFile[] = []
  const skipped: SkippedItem[] = []
  // Counts every file read, those the secret scan drops included, so it bounds the scan as well.
  let totalBytes = 0
  let skippedSpace = 0
  const skipOversized = (rel: string, reason: string): void => {
    if (skippedSpace >= MAX_SKIPPED_SPACE_ITEMS) return
    skippedSpace += 1
    skipped.push({
      source: 'orca',
      category: 'unsupported',
      label: `${botName}/space/${rel}`,
      reason,
      path: rel,
    })
  }
  const fileTooLarge = (): string =>
    t('migration.fileTooLarge', { mb: MAX_SPACE_FILE_BYTES / 1024 / 1024 })
  const tooManyFiles = (): string => t('migration.workspaceTooManyFiles', { max: MAX_SPACE_FILES })
  const add = (rel: string, data: Buffer): void => {
    const secret = scanMigrationFileForSecrets(data)
    if (secret) {
      skipped.push({
        source: 'orca',
        category: 'secret-memory',
        label: `${botName}/space/${rel}`,
        reason: `Workspace file skipped because it contains suspected secret (${secret})`,
        path: rel,
      })
      return
    }
    files.push({ path: rel, data: data.toString('base64') })
  }

  if (info.isFile() && resolved.toLowerCase().endsWith('.zip')) {
    const { entries, folders, read } = await openZip(resolved)
    const checked = checkZipEntries(entries)
    append(skipped, checked.rejected)
    const { spaceFolder } = await readBotPackage(zipPackageSource(checked.files, folders, read))
    for (const file of checked.files) {
      const rel = spacePath(file, spaceFolder)
      if (rel === null) continue
      if (isMigrationCredentialPath(rel)) {
        skipped.push({
          source: 'orca',
          category: 'credential',
          label: `${botName}/space/${rel}`,
          reason: 'Credential file excluded from workspace import',
        })
        continue
      }
      const declaredSize = declaredZipEntrySize(file.entry)
      if (declaredSize !== undefined && declaredSize > MAX_SPACE_FILE_BYTES) {
        skipOversized(rel, fileTooLarge())
        continue
      }
      if (files.length >= MAX_SPACE_FILES) {
        skipOversized(rel, tooManyFiles())
        continue
      }
      let data: Buffer
      try {
        data = await read(file.entry)
      } catch (error) {
        if (!(error instanceof ZipLimitError)) throw error
        if (error.limit === 'entry') {
          skipOversized(rel, fileTooLarge())
          continue
        }
        skipOversized(rel, t('migration.workspaceFull'))
        break
      }
      if (totalBytes + data.byteLength > MAX_SPACE_TOTAL_BYTES) {
        skipOversized(rel, t('migration.workspaceFull'))
        break
      }
      totalBytes += data.byteLength
      add(rel, data)
    }
    return { files, skipped }
  }

  if (info.isDirectory()) {
    const { spaceFolder } = await readBotPackage(folderPackageSource(resolved))
    if (spaceFolder === null) return { files: [], skipped: [] }
    const spaceDir = path.join(resolved, spaceFolder)
    if (!(await isSafeContainedPath(resolved, spaceDir))) return { files: [], skipped: [] }
    let spaceFull = false
    let visitedFiles = 0
    const walk = async (dir: string, prefix: string): Promise<void> => {
      if (spaceFull || visitedFiles >= MAX_PREVIEW_SPACE_FILES) return
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
      entries.sort(compareDirentNames)
      for (const entry of entries) {
        if (spaceFull || visitedFiles >= MAX_PREVIEW_SPACE_FILES) break
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name
        const full = path.join(dir, entry.name)
        if (isMacosExtra(entry.name, entry.isDirectory())) continue
        if (!isSafeZipEntryName(rel) || isMigrationCredentialPath(rel)) {
          skipped.push({
            source: 'orca',
            category: isMigrationCredentialPath(rel) ? 'credential' : 'symlink-escape',
            label: `${botName}/space/${rel}`,
            reason: 'Unsafe or credential file excluded from workspace import',
            path: full,
          })
          continue
        }
        if (!(await isOwnEntry(resolved, entry, full))) {
          skipped.push({
            source: 'orca',
            category: 'symlink-escape',
            label: `${botName}/space/${rel}`,
            reason: 'Symlink in bot folder was not followed',
            path: full,
          })
          continue
        }
        const entryStat = await stat(full).catch(() => null)
        if (!entryStat) continue
        if (entryStat.isDirectory()) {
          await walk(full, rel)
        } else if (entryStat.isFile()) {
          visitedFiles += 1
          if (entryStat.size > MAX_SPACE_FILE_BYTES) {
            skipOversized(rel, fileTooLarge())
            continue
          }
          if (files.length >= MAX_SPACE_FILES) {
            skipOversized(rel, tooManyFiles())
            continue
          }
          if (totalBytes + entryStat.size > MAX_SPACE_TOTAL_BYTES) {
            skipOversized(rel, t('migration.workspaceFull'))
            spaceFull = true
            return
          }
          const data = await readFile(full)
          totalBytes += data.byteLength
          add(rel, data)
        }
      }
    }
    await walk(spaceDir, '')
  }

  return { files, skipped }
}

/**
 * Inspects an offline migration folder (`kettu-migration.json`), a standalone `ROLE.md` / `SOUL.md`
 * folder, a direct `kettu-migration.json` file, or a Kettu Bot export `.zip` archive into a
 * validated, secret-sanitized `MigrationPlanV1`.
 */
export async function inspectOfflineMigrationTarget(
  targetPath: string,
): Promise<OfflineImportInspectResult> {
  const resolved = path.resolve(targetPath)
  const info = await stat(resolved)

  if (info.isDirectory()) {
    const manifestPath = path.join(resolved, 'kettu-migration.json')
    const hasManifest = await stat(manifestPath)
      .then((s) => s.isFile())
      .catch(() => false)
    if (hasManifest) {
      return inspectStandardMigrationManifest(manifestPath)
    }
    return inspectBotFolder(resolved)
  }

  if (info.isFile()) {
    const lower = resolved.toLowerCase()
    if (lower.endsWith('.zip')) {
      return inspectZipArchive(resolved)
    }
    if (path.basename(lower) === 'kettu-migration.json' || lower.endsWith('.json')) {
      return inspectStandardMigrationManifest(resolved)
    }
    if (path.basename(lower) === 'role.md' || path.basename(lower) === 'soul.md') {
      return inspectBotFolder(path.dirname(resolved))
    }
  }

  throw new Error(
    'Unsupported offline migration package: select a kettu-migration.json folder, Bot .zip, or ROLE.md/SOUL.md folder',
  )
}
