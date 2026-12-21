// Offline standard migration folder (`kettu-migration.json`), Bot export (`.zip`),
// and `ROLE.md` / `SOUL.md` folder reader with strict path-traversal, symlink-escape,
// zip-bomb, and secret-scanning protection.
// Designed for reuse by Settings › Import & Migration (#3451) and Unified Import Bot (#6809).

import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import JSZip from 'jszip'
import { slugifyBotHandle } from '@shared/bots'
import {
  MIGRATION_MAX_TEXT_CHARS,
  MIGRATION_SCHEMA_VERSION,
  validateMigrationPlanV1,
  type MigratedBot,
  type MigratedBotMemory,
  type MigratedBotRoutine,
  type MigrationPlanV1,
  type SkippedItem,
} from '@shared/migration-contract'
import { isMigrationCredentialPath, sanitizeMigrationPlanSecrets } from './secret-scan'

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024
const MAX_BOT_FILE_BYTES = 512 * 1024
const MAX_ZIP_FILE_BYTES = 32 * 1024 * 1024
const MAX_ZIP_ENTRIES = 500
const MAX_ZIP_UNCOMPRESSED_BYTES = 16 * 1024 * 1024
const MAX_ZIP_ENTRY_BYTES = 2 * 1024 * 1024

export interface OfflineImportInspectResult {
  plan: MigrationPlanV1
  sourceLabel: string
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
    return { name, handle, description, skillRefs, routines }
  } catch {
    return { skillRefs: [], routines: [] }
  }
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
  return { plan: sanitized, sourceLabel: label }
}

async function inspectBotFolder(folderPath: string): Promise<OfflineImportInspectResult> {
  const skipped: SkippedItem[] = []
  const roleText =
    (await readSafeTextFile(folderPath, path.join(folderPath, 'ROLE.md'))) ??
    (await readSafeTextFile(folderPath, path.join(folderPath, 'SOUL.md')))
  const botJsonText = await readSafeTextFile(folderPath, path.join(folderPath, 'bot.json'))

  if (roleText === null && botJsonText === null) {
    throw new Error('Folder does not contain kettu-migration.json, ROLE.md, SOUL.md, or bot.json')
  }

  const meta = parseBotMetaJson(botJsonText)
  const fallbackName = path.basename(folderPath) || 'Imported Bot'
  const name = meta.name ?? fallbackName
  const handle = meta.handle ?? slugifyBotHandle(name)
  const memories: MigratedBotMemory[] = []

  const rootMemory = await readSafeTextFile(folderPath, path.join(folderPath, 'MEMORY.md'))
  if (rootMemory !== null && rootMemory.trim().length > 0) {
    memories.push({ filename: 'MEMORY.md', content: rootMemory.slice(0, MIGRATION_MAX_TEXT_CHARS) })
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
      if (content !== null && content.trim().length > 0) {
        memories.push({
          filename: `memory/${entry.name}`,
          content: content.slice(0, MIGRATION_MAX_TEXT_CHARS),
        })
      }
    }
  }

  const bot: MigratedBot = {
    id: `offline-bot-${handle}`,
    source: 'orca',
    name,
    handle,
    ...(meta.description ? { description: meta.description } : {}),
    roleMarkdown: (roleText ?? '').slice(0, MIGRATION_MAX_TEXT_CHARS),
    memories,
    skillRefs: meta.skillRefs,
    routines: meta.routines,
    sourcePath: folderPath,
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

  return { plan, sourceLabel: name }
}

function isSafeZipEntryName(entryName: string): boolean {
  const normalized = entryName.replace(/\\/g, '/')
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false
  const segments = normalized.split('/')
  return !segments.some((seg) => seg === '..')
}

async function inspectZipArchive(zipPath: string): Promise<OfflineImportInspectResult> {
  const fileStat = await stat(zipPath)
  if (!fileStat.isFile() || fileStat.size > MAX_ZIP_FILE_BYTES) {
    throw new Error('Archive exceeds maximum allowed size (32 MB)')
  }
  const bytes = await readFile(zipPath)
  const zip = await JSZip.loadAsync(bytes)
  const entries = Object.values(zip.files).filter((entry) => !entry.dir)
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(`Archive contains more than ${MAX_ZIP_ENTRIES} entries`)
  }

  let totalBytes = 0
  const textEntries = new Map<string, string>()
  const skipped: SkippedItem[] = []

  for (const entry of entries) {
    const rawOriginalName =
      (entry as { unsafeOriginalName?: string }).unsafeOriginalName ?? entry.name
    const cleanOriginal = rawOriginalName.replace(/\\/g, '/').replace(/^\.\//, '')
    const cleanName = entry.name.replace(/\\/g, '/').replace(/^\.\//, '')
    if (!isSafeZipEntryName(cleanOriginal) || !isSafeZipEntryName(cleanName)) {
      skipped.push({
        source: 'orca',
        category: 'symlink-escape',
        label: rawOriginalName,
        reason: 'Archive entry contains disallowed path traversal',
      })
      continue
    }
    if (isMigrationCredentialPath(cleanName)) {
      skipped.push({
        source: 'orca',
        category: 'credential',
        label: cleanName,
        reason: 'Credential file excluded from archive import',
      })
      continue
    }
    const lower = cleanName.toLowerCase()
    const interesting =
      lower === 'kettu-migration.json' ||
      lower.endsWith('/kettu-migration.json') ||
      lower === 'bot.json' ||
      lower.endsWith('/bot.json') ||
      lower === 'role.md' ||
      lower.endsWith('/role.md') ||
      lower === 'soul.md' ||
      lower.endsWith('/soul.md') ||
      lower === 'memory.md' ||
      lower.endsWith('/memory.md') ||
      ((lower.includes('memory/') || lower.startsWith('memory/')) && lower.endsWith('.md'))
    if (!interesting) continue

    const buf = await entry.async('uint8array')
    if (buf.byteLength > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(`Archive entry "${cleanName}" exceeds maximum size`)
    }
    totalBytes += buf.byteLength
    if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error('Archive uncompressed size exceeds maximum limit (16 MB)')
    }
    textEntries.set(cleanName, Buffer.from(buf).toString('utf8'))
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
      return { plan: merged, sourceLabel: path.basename(zipPath) }
    }
  }

  // Case 2: Kettu Bot export `.zip` (`bot.json`, `ROLE.md`/`SOUL.md`, `memory/*.md`).
  const findFirst = (suffix: string): string | null => {
    const lowerSuffix = suffix.toLowerCase()
    for (const [name, content] of textEntries) {
      const lower = name.toLowerCase()
      if (lower === lowerSuffix || lower.endsWith(`/${lowerSuffix}`)) return content
    }
    return null
  }

  const botJsonText = findFirst('bot.json')
  const roleText = findFirst('ROLE.md') ?? findFirst('SOUL.md')
  if (botJsonText === null && roleText === null) {
    throw new Error('Archive does not contain kettu-migration.json, bot.json, ROLE.md, or SOUL.md')
  }

  const meta = parseBotMetaJson(botJsonText)
  const fallbackName = path.basename(zipPath, path.extname(zipPath)) || 'Imported Bot'
  const name = meta.name ?? fallbackName
  const handle = meta.handle ?? slugifyBotHandle(name)

  const memories: MigratedBotMemory[] = []
  const rootMemory = findFirst('MEMORY.md')
  if (rootMemory && rootMemory.trim().length > 0) {
    memories.push({ filename: 'MEMORY.md', content: rootMemory.slice(0, MIGRATION_MAX_TEXT_CHARS) })
  }
  for (const [entryName, content] of textEntries) {
    const lower = entryName.toLowerCase()
    if ((lower.startsWith('memory/') || lower.includes('/memory/')) && lower.endsWith('.md')) {
      if (content.trim().length > 0) {
        memories.push({
          filename: `memory/${path.basename(entryName)}`,
          content: content.slice(0, MIGRATION_MAX_TEXT_CHARS),
        })
      }
    }
  }

  const bot: MigratedBot = {
    id: `offline-zip-${handle}`,
    source: 'orca',
    name,
    handle,
    ...(meta.description ? { description: meta.description } : {}),
    roleMarkdown: (roleText ?? '').slice(0, MIGRATION_MAX_TEXT_CHARS),
    memories,
    skillRefs: meta.skillRefs,
    routines: meta.routines,
    sourcePath: zipPath,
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

  return { plan, sourceLabel: path.basename(zipPath) }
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
