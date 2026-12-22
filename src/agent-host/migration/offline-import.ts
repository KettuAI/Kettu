// Offline standard migration folder (`kettu-migration.json`), Bot export (`.zip`),
// and `ROLE.md` / `SOUL.md` folder reader with strict path-traversal, symlink-escape,
// zip-bomb, and secret-scanning protection.
// Designed for reuse by Settings › Import & Migration (#3451) and Unified Import Bot (#6809).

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
  MIGRATION_MAX_TEXT_CHARS,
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
import { isGeneratedMemoryIndex, isMemoryIndexFile } from '../memory/entry-file'
import { readBotPackage } from './bot-package'
import {
  isMigrationCredentialPath,
  sanitizeMigrationPlanSecrets,
  scanMigrationFileForSecrets,
} from './secret-scan'
import { BOT_ZIP_LIMITS, openZip, ZipLimitError } from './zip-reader'

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024
const MAX_BOT_FILE_BYTES = 512 * 1024
const MAX_SPACE_FILE_BYTES = BOT_ZIP_LIMITS.entryBytes
const MAX_SPACE_FILES = 200
const MAX_SPACE_TOTAL_BYTES = 8 * 1024 * 1024
const UNIX_FILE_TYPE_MASK = 0o170000
const UNIX_SYMLINK_MODE = 0o120000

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

function extractSpaceRelPath(entryName: string): string | null {
  const normalized = entryName.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!isSafeZipEntryName(normalized)) return null
  const lower = normalized.toLowerCase()
  if (lower.startsWith('space/')) {
    const rel = normalized.slice('space/'.length)
    return rel && isSafeZipEntryName(rel) ? rel : null
  }
  const idx = lower.indexOf('/space/')
  if (idx >= 0) {
    const rel = normalized.slice(idx + '/space/'.length)
    return rel && isSafeZipEntryName(rel) ? rel : null
  }
  return null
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
    if (out.length >= 200) break
  }
  return out
}

async function countFolderSpaceFiles(
  folderPath: string,
  skipped: SkippedItem[],
  botName: string,
): Promise<{ total: number; markdown: number; rejected: number }> {
  const spaceDir = path.join(folderPath, 'space')
  if (!(await isSafeContainedPath(folderPath, spaceDir))) {
    return { total: 0, markdown: 0, rejected: 0 }
  }
  let total = 0
  let markdown = 0
  let rejected = 0
  const walk = async (dir: string, prefix: string): Promise<void> => {
    if (total >= MAX_SPACE_FILES) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (total >= MAX_SPACE_FILES) break
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = path.join(dir, entry.name)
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
      if (!(await isSafeContainedPath(folderPath, full))) {
        rejected += 1
        skipped.push({
          source: 'orca',
          category: 'symlink-escape',
          label: `${botName}/space/${rel}`,
          reason: 'Symlink escapes bot folder',
          path: full,
        })
        continue
      }
      const info = await stat(full).catch(() => null)
      if (!info) continue
      if (info.isDirectory()) {
        await walk(full, rel)
      } else if (info.isFile() && info.size <= MAX_SPACE_FILE_BYTES) {
        total += 1
        if (entry.name.toLowerCase().endsWith('.md')) markdown += 1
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
  const listTarget = (folder: string): Promise<Dirent[]> =>
    readdir(path.join(targetFolder, folder), { withFileTypes: true }).catch(() => [])
  const files = await readBotPackage({
    topFolders: async () =>
      (await listTarget('')).filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    filesIn: async (folder) =>
      (await listTarget(folder)).filter((entry) => !entry.isDirectory()).map((entry) => entry.name),
    read: (folder, name) => readSafeTextFile(targetFolder, path.join(targetFolder, folder, name)),
  })
  const folderPath = path.join(targetFolder, files.folder)
  const { role: roleFileText, soul: soulFileText, botJson: botJsonText } = files
  const roleText = roleFileText ?? soulFileText
  const roleSource: MigrationBotRoleSource =
    roleFileText !== null ? 'ROLE.md' : soulFileText !== null ? 'SOUL.md' : 'none'

  if (roleText === null && botJsonText === null) {
    throw new Error('Folder does not contain kettu-migration.json, ROLE.md, SOUL.md, or bot.json')
  }

  const meta = parseBotMetaJson(botJsonText)
  const fallbackName = path.basename(folderPath) || 'Imported Bot'
  const name = meta.name ?? fallbackName
  const handle = meta.handle ?? slugifyBotHandle(name)
  const memories: MigratedBotMemory[] = []

  if (files.memory !== null) {
    memories.push({
      filename: 'MEMORY.md',
      content: files.memory.slice(0, MIGRATION_MAX_TEXT_CHARS),
    })
  }

  const memoryDir = path.join(folderPath, 'memory')
  if (await isSafeContainedPath(folderPath, memoryDir)) {
    const entries = await readdir(memoryDir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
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
      if (!(await isSafeContainedPath(folderPath, fullPath))) {
        rejected += 1
        skipped.push({
          source: 'orca',
          category: 'symlink-escape',
          label: `${name}/${entry.name}`,
          reason: 'Symlink escapes bot folder',
          path: fullPath,
        })
        continue
      }
      if (!entry.name.toLowerCase().endsWith('.md')) continue
      const content = await readSafeTextFile(folderPath, fullPath)
      if (content === null || isGeneratedMemoryIndex(entry.name, content)) continue
      if (content.trim().length > 0) {
        memories.push({
          filename: `memory/${entry.name}`,
          content: content.slice(0, MIGRATION_MAX_TEXT_CHARS),
        })
      }
    }
  }

  const discoveredSkills = await listFolderSkillRefs(folderPath)
  const mergedSkills = Array.from(new Set([...meta.skillRefs, ...discoveredSkills]))
  const spaceStats = await countFolderSpaceFiles(folderPath, skipped, name)
  rejected += spaceStats.rejected

  const bot: MigratedBot = {
    id: `offline-bot-${handle}`,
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

  const plan: MigrationPlanV1 = sanitizeMigrationPlanSecrets({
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
  })

  return { plan, sourceLabel: name, botSource: { botId: bot.id, path: folderPath } }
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
  const { entries, folders, read } = await openZip(zipPath)
  const archiveSizeBytes = (await stat(zipPath)).size

  let rejected = 0
  let workspaceFileCount = 0
  let workspaceMarkdownCount = 0
  const textEntries = new Map<string, string>()
  const topFolders = folders.flatMap((name) => zipPathParts(name).slice(0, 1))
  /** The files at the archive's root and one folder down, by folder and then name. */
  const packageFiles = new Map<string, Map<string, JSZip.JSZipObject>>()
  const skipped: SkippedItem[] = []

  for (const entry of entries) {
    const rawOriginalName =
      (entry as { unsafeOriginalName?: string }).unsafeOriginalName ?? entry.name
    const cleanOriginal = rawOriginalName.replace(/\\/g, '/').replace(/^\.\//, '')
    const cleanName = entry.name.replace(/\\/g, '/').replace(/^\.\//, '')
    if (isZipSymlink(entry)) {
      rejected += 1
      skipped.push({
        source: 'orca',
        category: 'symlink-escape',
        label: rawOriginalName,
        reason: 'Archive entry is a symbolic link and was rejected',
      })
      continue
    }
    if (!isSafeZipEntryName(cleanOriginal) || !isSafeZipEntryName(cleanName)) {
      rejected += 1
      skipped.push({
        source: 'orca',
        category: 'symlink-escape',
        label: rawOriginalName,
        reason: 'Archive entry contains disallowed path traversal',
      })
      continue
    }
    const parts = zipPathParts(cleanName)
    if (parts.length > 1) topFolders.push(parts[0]!)
    if (isMigrationCredentialPath(cleanName)) {
      skipped.push({
        source: 'orca',
        category: 'credential',
        label: cleanName,
        reason: 'Credential file excluded from archive import',
      })
      continue
    }
    const spaceRel = extractSpaceRelPath(cleanName)
    if (spaceRel !== null) {
      if (isMigrationCredentialPath(spaceRel)) {
        skipped.push({
          source: 'orca',
          category: 'credential',
          label: cleanName,
          reason: 'Credential file excluded from workspace import',
        })
      } else if (workspaceFileCount < MAX_SPACE_FILES) {
        workspaceFileCount += 1
        if (spaceRel.toLowerCase().endsWith('.md')) workspaceMarkdownCount += 1
      }
      continue
    }
    if (parts.length === 1 || parts.length === 2) {
      const folder = parts.length === 2 ? parts[0]! : ''
      const inFolder = packageFiles.get(folder) ?? new Map<string, JSZip.JSZipObject>()
      packageFiles.set(folder, inFolder.set(parts.at(-1)!, entry))
    }
    const lower = cleanName.toLowerCase()
    const interesting =
      lower === 'kettu-migration.json' ||
      lower.endsWith('/kettu-migration.json') ||
      (lower.includes('memory/') && lower.endsWith('.md'))
    if (!interesting) continue

    textEntries.set(cleanName, (await read(entry)).toString('utf8'))
  }

  // Case 1: Archive contains a standard `kettu-migration.json` plan.
  for (const [name, content] of textEntries) {
    if (name === 'kettu-migration.json' || name.endsWith('/kettu-migration.json')) {
      let parsed: unknown
      try {
        parsed = JSON.parse(content)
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
  }

  // Case 2: Kettu Bot export `.zip` (`bot.json`, `ROLE.md`/`SOUL.md`, `memory/*.md`, `space/*`).
  const files = await readBotPackage({
    topFolders: async () => topFolders,
    filesIn: async (folder) => [...(packageFiles.get(folder)?.keys() ?? [])],
    read: async (folder, name) => {
      const entry = packageFiles.get(folder)?.get(name)
      return entry ? (await read(entry)).toString('utf8') : null
    },
  })
  const { role: roleFileText, soul: soulFileText, botJson: botJsonText } = files
  const roleText = roleFileText ?? soulFileText
  const roleSource: MigrationBotRoleSource =
    roleFileText !== null ? 'ROLE.md' : soulFileText !== null ? 'SOUL.md' : 'none'
  if (botJsonText === null && roleText === null) {
    throw new Error('Archive does not contain kettu-migration.json, bot.json, ROLE.md, or SOUL.md')
  }

  const meta = parseBotMetaJson(botJsonText)
  const fallbackName = path.basename(zipPath, path.extname(zipPath)) || 'Imported Bot'
  const name = meta.name ?? fallbackName
  const handle = meta.handle ?? slugifyBotHandle(name)

  const memories: MigratedBotMemory[] = []
  if (files.memory !== null) {
    memories.push({
      filename: 'MEMORY.md',
      content: files.memory.slice(0, MIGRATION_MAX_TEXT_CHARS),
    })
  }
  const memoryFolder = path.posix.join(files.folder, 'memory').toLowerCase()
  for (const [entryName, content] of textEntries) {
    const lower = entryName.toLowerCase()
    const base = path.posix.basename(entryName)
    if (!(lower.startsWith('memory/') || lower.includes('/memory/')) || !lower.endsWith('.md')) {
      continue
    }
    if (content.trim().length === 0 || isGeneratedMemoryIndex(base, content)) continue
    // Another folder's MEMORY.md is not this Bot's.
    if (
      isMemoryIndexFile(base) &&
      zipPathParts(entryName).slice(0, -1).join('/').toLowerCase() !== memoryFolder
    ) {
      continue
    }
    memories.push({
      filename: `memory/${base}`,
      content: content.slice(0, MIGRATION_MAX_TEXT_CHARS),
    })
  }

  const bot: MigratedBot = {
    id: `offline-zip-${handle}`,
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

  const plan = sanitizeMigrationPlanSecrets({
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
  })

  return {
    plan,
    sourceLabel: path.basename(zipPath),
    botSource: { botId: bot.id, path: zipPath },
  }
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
  const skipOversized = (rel: string, reason: string): void => {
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
    const { entries, read } = await openZip(resolved)
    for (const entry of entries) {
      if (files.length >= MAX_SPACE_FILES) break
      const rawOriginalName =
        (entry as { unsafeOriginalName?: string }).unsafeOriginalName ?? entry.name
      if (isZipSymlink(entry)) {
        skipped.push({
          source: 'orca',
          category: 'symlink-escape',
          label: rawOriginalName,
          reason: 'Symlink entry skipped while extracting workspace files',
        })
        continue
      }
      const cleanOriginal = rawOriginalName.replace(/\\/g, '/').replace(/^\.\//, '')
      const cleanName = entry.name.replace(/\\/g, '/').replace(/^\.\//, '')
      if (!isSafeZipEntryName(cleanOriginal) || !isSafeZipEntryName(cleanName)) {
        skipped.push({
          source: 'orca',
          category: 'symlink-escape',
          label: rawOriginalName,
          reason: 'Traversal entry skipped while extracting workspace files',
        })
        continue
      }
      const rel = extractSpaceRelPath(cleanName)
      if (!rel) continue
      if (isMigrationCredentialPath(rel)) {
        skipped.push({
          source: 'orca',
          category: 'credential',
          label: `${botName}/space/${rel}`,
          reason: 'Credential file excluded from workspace import',
        })
        continue
      }
      let data: Buffer
      try {
        data = await read(entry)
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
    const spaceDir = path.join(resolved, 'space')
    if (!(await isSafeContainedPath(resolved, spaceDir))) return { files: [], skipped: [] }
    let spaceFull = false
    const walk = async (dir: string, prefix: string): Promise<void> => {
      if (spaceFull || files.length >= MAX_SPACE_FILES) return
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (spaceFull || files.length >= MAX_SPACE_FILES) break
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name
        const full = path.join(dir, entry.name)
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
        if (!(await isSafeContainedPath(resolved, full))) {
          skipped.push({
            source: 'orca',
            category: 'symlink-escape',
            label: `${botName}/space/${rel}`,
            reason: 'Symlink escapes bot folder',
            path: full,
          })
          continue
        }
        const entryStat = await stat(full).catch(() => null)
        if (!entryStat) continue
        if (entryStat.isDirectory()) {
          await walk(full, rel)
        } else if (entryStat.isFile()) {
          if (entryStat.size > MAX_SPACE_FILE_BYTES) {
            skipOversized(rel, fileTooLarge())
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
