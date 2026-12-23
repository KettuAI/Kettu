// Host-side storage for installed Bot avatar packs under `<userDataPath>/avatar-packs/<id>/`.
// Every pack passes Tier 1 static validation (avatars.json format 1, <= 5 MiB / 150 files,
// square PNG/WebP or sanitized SVG) before anything is written to disk.

import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  AVATAR_PACK_MANIFEST,
  AVATAR_PACK_MAX_BYTES,
  AVATAR_PACK_MAX_FILES,
  AVATAR_PACK_STATES,
  normalizeAvatarAssetPath,
  validateAvatarPackFiles,
  type AvatarPackAvatar,
  type AvatarPackFileEntry,
  type AvatarPackImageMime,
  type AvatarPackProblem,
  type AvatarPackSource,
  type AvatarPackState,
  type InstalledAvatarPack,
  type PackAvatarAssetPayload,
  type PackAvatarBundle,
} from '@shared/avatar-packs'
import { collectAvatarRigAssets, type AvatarRig } from '@shared/avatar-rig'
import { recoverFolders, removeFolder, replaceFolder } from '../replace-folder'

const SOURCE_META_FILE = '.kettu-source.json'
const STAGING_PREFIX = '.staging-'
const OS_JUNK = new Set(['.ds_store', 'thumbs.db'])
const MAX_FOLDER_DEPTH = 8
const PACK_ID_SAFE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/

const MIME_BY_EXT: Record<string, AvatarPackImageMime> = {
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
}

interface StoredSourceMeta {
  source: AvatarPackSource
  installedAt: number
}

export type AvatarPackInstallOutcome =
  { ok: true; pack: InstalledAvatarPack } | { ok: false; problems: AvatarPackProblem[] }

export interface ReadPackAvatarResult {
  packId: string
  avatar: AvatarPackAvatar
  files: Partial<Record<AvatarPackState, { mime: AvatarPackImageMime; bytes: Uint8Array }>>
  rig?: AvatarRig
  rigAssetFiles?: Record<string, { mime: AvatarPackImageMime; bytes: Uint8Array }>
}

async function readFolderFiles(rootDir: string): Promise<AvatarPackFileEntry[]> {
  const out: AvatarPackFileEntry[] = []
  let totalBytes = 0

  const walk = async (absDir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > MAX_FOLDER_DEPTH) throw new Error('Avatar pack folder nesting is too deep.')
    const entries = await readdir(absDir)
    for (const name of entries) {
      if (name === '.git' || name === SOURCE_META_FILE || OS_JUNK.has(name.toLowerCase())) continue
      const abs = path.join(absDir, name)
      const st = await lstat(abs)
      if (st.isSymbolicLink()) {
        throw new Error(`Symbolic links are not allowed in avatar packs (${name}).`)
      }
      const rel = relPrefix ? `${relPrefix}/${name}` : name
      if (st.isDirectory()) {
        await walk(abs, rel, depth + 1)
      } else if (st.isFile()) {
        if (out.length >= AVATAR_PACK_MAX_FILES) {
          throw new Error(`Avatar pack exceeds the ${AVATAR_PACK_MAX_FILES} file limit.`)
        }
        if (totalBytes + st.size > AVATAR_PACK_MAX_BYTES) {
          throw new Error(
            `Avatar pack exceeds the ${AVATAR_PACK_MAX_BYTES / (1024 * 1024)} MiB limit.`,
          )
        }
        const bytes = new Uint8Array(await readFile(abs))
        totalBytes += bytes.byteLength
        out.push({ path: rel, bytes })
      }
    }
  }

  await walk(rootDir, '', 0)
  return out
}

function toDataUrl(mime: AvatarPackImageMime, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
}

/** Manages installed Bot avatar packs on the host data directory. */
export class AvatarPackStore {
  readonly rootDir: string

  constructor(userDataPath: string) {
    this.rootDir = path.join(userDataPath, 'avatar-packs')
  }

  packDir(packId: string): string {
    if (!PACK_ID_SAFE.test(packId)) throw new Error(`Invalid avatar pack id: ${packId}`)
    return path.join(this.rootDir, packId)
  }

  /** Lists all valid installed avatar packs along with preloaded `idle` preview data URLs. */
  async list(): Promise<InstalledAvatarPack[]> {
    await recoverFolders(this.rootDir)
    let entries: string[]
    try {
      entries = await readdir(this.rootDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const packs: InstalledAvatarPack[] = []
    for (const entry of entries) {
      if (entry.startsWith(STAGING_PREFIX) || !PACK_ID_SAFE.test(entry)) continue
      const dir = path.join(this.rootDir, entry)
      const st = await lstat(dir).catch(() => null)
      if (!st?.isDirectory()) continue
      const pack = await this.readInstalledPack(entry, dir).catch(() => null)
      if (pack) packs.push(pack)
    }
    return packs.sort((a, b) => b.installedAt - a.installedAt || a.name.localeCompare(b.name))
  }

  /** Installs or updates an avatar pack from a local folder after full static validation. */
  async installFromFolder(folderPath: string): Promise<AvatarPackInstallOutcome> {
    let files: AvatarPackFileEntry[]
    try {
      files = await readFolderFiles(folderPath)
    } catch (error) {
      return {
        ok: false,
        problems: [{ path: AVATAR_PACK_MANIFEST, message: (error as Error).message }],
      }
    }
    return this.installFromFiles(files, { kind: 'local', path: folderPath })
  }

  /**
   * Validates and atomically writes an avatar pack from in-memory file entries (used by
   * Marketplace downloads, GitHub snapshots, and local installs).
   */
  async installFromFiles(
    files: readonly AvatarPackFileEntry[],
    source: AvatarPackSource,
    options: { expectedVersion?: string; expectedSha256ByPath?: Record<string, string> } = {},
  ): Promise<AvatarPackInstallOutcome> {
    if (options.expectedSha256ByPath) {
      const hashProblems: AvatarPackProblem[] = []
      for (const file of files) {
        const expected = options.expectedSha256ByPath[file.path]
        if (!expected) continue
        const actual = createHash('sha256').update(file.bytes).digest('hex')
        if (actual !== expected) {
          hashProblems.push({ path: file.path, message: 'Downloaded file checksum mismatch.' })
        }
      }
      if (hashProblems.length > 0) return { ok: false, problems: hashProblems }
    }

    const validated = validateAvatarPackFiles(files, {
      expectedVersion: options.expectedVersion,
    })
    if (!validated.ok) return { ok: false, problems: validated.problems }

    const packId = validated.manifest.id
    const targetDir = this.packDir(packId)
    await mkdir(this.rootDir, { recursive: true })
    const stagingDir = path.join(this.rootDir, `${STAGING_PREFIX}${packId}-${randomUUID()}`)
    const now = Date.now()

    try {
      await mkdir(stagingDir, { recursive: true })
      for (const file of files) {
        const clean = file.path.replace(/\\/g, '/')
        const abs = path.join(stagingDir, clean)
        await mkdir(path.dirname(abs), { recursive: true })
        await writeFile(abs, file.bytes)
      }
      const meta: StoredSourceMeta = { source, installedAt: now }
      await writeFile(path.join(stagingDir, SOURCE_META_FILE), `${JSON.stringify(meta, null, 2)}\n`)
      await replaceFolder(stagingDir, targetDir)
    } catch (error) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
      throw error
    }

    const previews: Record<string, string> = {}
    const fileMap = new Map(files.map((f) => [f.path.replace(/\\/g, '/'), f.bytes]))
    for (const av of validated.manifest.avatars) {
      const idleBytes = fileMap.get(av.states.idle)
      const mime = validated.mimeByPath[av.states.idle]
      if (idleBytes && mime) previews[av.id] = toDataUrl(mime, idleBytes)
    }

    return {
      ok: true,
      pack: {
        id: packId,
        name: validated.manifest.name,
        description: validated.manifest.description,
        ...(validated.manifest.locales ? { locales: validated.manifest.locales } : {}),
        version: validated.manifest.version,
        ...(validated.manifest.license ? { license: validated.manifest.license } : {}),
        source,
        avatars: validated.manifest.avatars,
        states: validated.states,
        modes: validated.modes,
        installedAt: now,
        previews,
      },
    }
  }

  /** Removes an installed pack directory without touching any Bot's copied avatar files. */
  async remove(packId: string): Promise<void> {
    await removeFolder(this.packDir(packId))
  }

  /** Reads a single image asset from an installed pack as a data URL. */
  async readAssetDataUrl(packId: string, relPath: string): Promise<string | null> {
    const norm = normalizeAvatarAssetPath(relPath)
    if (!norm) return null
    const ext = path.extname(norm).toLowerCase()
    const mime = MIME_BY_EXT[ext]
    if (!mime) return null
    try {
      const bytes = new Uint8Array(await readFile(path.join(this.packDir(packId), norm)))
      if (bytes.byteLength === 0) return null
      return toDataUrl(mime, bytes)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  /** Reads all expression state bytes for a character so BotManager can copy them into a Bot folder. */
  async readAvatarStateFiles(
    packId: string,
    avatarId: string,
  ): Promise<ReadPackAvatarResult | null> {
    const dir = this.packDir(packId)
    await recoverFolders(this.rootDir)
    const pack = await this.readInstalledPack(packId, dir).catch(() => null)
    if (!pack) return null
    const avatar = pack.avatars.find((a) => a.id === avatarId)
    if (!avatar) return null

    const files: Partial<
      Record<AvatarPackState, { mime: AvatarPackImageMime; bytes: Uint8Array }>
    > = {}
    for (const st of AVATAR_PACK_STATES) {
      const rel = avatar.states[st]
      if (!rel) continue
      const norm = normalizeAvatarAssetPath(rel)
      if (!norm) continue
      const ext = path.extname(norm).toLowerCase()
      const mime = MIME_BY_EXT[ext]
      if (!mime) continue
      const bytes = new Uint8Array(await readFile(path.join(dir, norm)))
      files[st] = { mime, bytes }
    }
    if (!files.idle) return null
    let rigAssetFiles: Record<string, { mime: AvatarPackImageMime; bytes: Uint8Array }> | undefined
    if (avatar.rig) {
      const refs = collectAvatarRigAssets(avatar.rig)
      if (refs.length > 0) {
        rigAssetFiles = {}
        for (const rel of refs) {
          const norm = normalizeAvatarAssetPath(rel)
          if (!norm) continue
          const ext = path.extname(norm).toLowerCase()
          const mime = MIME_BY_EXT[ext]
          if (!mime) continue
          const bytes = new Uint8Array(await readFile(path.join(dir, norm)))
          rigAssetFiles[norm] = { mime, bytes }
        }
      }
    }
    return {
      packId: pack.id,
      avatar,
      files,
      ...(avatar.rig ? { rig: avatar.rig } : {}),
      ...(rigAssetFiles ? { rigAssetFiles } : {}),
    }
  }

  /** Reads a character from an installed pack as a self-contained base64 wire bundle. */
  async readAvatarBundle(packId: string, avatarId: string): Promise<PackAvatarBundle | null> {
    const loaded = await this.readAvatarStateFiles(packId, avatarId)
    if (!loaded || !loaded.files.idle) return null
    const encode = (entry: {
      mime: AvatarPackImageMime
      bytes: Uint8Array
    }): PackAvatarAssetPayload => ({
      mime: entry.mime,
      dataBase64: Buffer.from(entry.bytes).toString('base64'),
    })
    const files: PackAvatarBundle['files'] = { idle: encode(loaded.files.idle) }
    for (const st of AVATAR_PACK_STATES) {
      if (st === 'idle') continue
      const entry = loaded.files[st]
      if (entry) files[st] = encode(entry)
    }
    let rigAssetFiles: Record<string, PackAvatarAssetPayload> | undefined
    if (loaded.rigAssetFiles && Object.keys(loaded.rigAssetFiles).length > 0) {
      rigAssetFiles = {}
      for (const [rel, entry] of Object.entries(loaded.rigAssetFiles)) {
        rigAssetFiles[rel] = encode(entry)
      }
    }
    return {
      mode: loaded.avatar.mode,
      ...(loaded.avatar.defaultPalette ? { defaultPalette: loaded.avatar.defaultPalette } : {}),
      files,
      ...(loaded.rig ? { rig: loaded.rig } : {}),
      ...(rigAssetFiles ? { rigAssetFiles } : {}),
    }
  }

  private async readInstalledPack(
    packId: string,
    dir: string,
  ): Promise<InstalledAvatarPack | null> {
    const files = await readFolderFiles(dir)
    const validated = validateAvatarPackFiles(files)
    if (!validated.ok) return null
    let meta: StoredSourceMeta = { source: { kind: 'local' }, installedAt: 0 }
    try {
      const raw = JSON.parse(
        await readFile(path.join(dir, SOURCE_META_FILE), 'utf8'),
      ) as Partial<StoredSourceMeta>
      if (raw && typeof raw === 'object' && raw.source) {
        meta = {
          source: raw.source,
          installedAt: typeof raw.installedAt === 'number' ? raw.installedAt : 0,
        }
      }
    } catch {
      // Missing source file defaults to local.
    }

    const fileMap = new Map(files.map((f) => [f.path.replace(/\\/g, '/'), f.bytes]))
    const previews: Record<string, string> = {}
    for (const av of validated.manifest.avatars) {
      const idleBytes = fileMap.get(av.states.idle)
      const mime = validated.mimeByPath[av.states.idle]
      if (idleBytes && mime) previews[av.id] = toDataUrl(mime, idleBytes)
    }

    return {
      id: packId,
      name: validated.manifest.name,
      description: validated.manifest.description,
      ...(validated.manifest.locales ? { locales: validated.manifest.locales } : {}),
      version: validated.manifest.version,
      ...(validated.manifest.license ? { license: validated.manifest.license } : {}),
      source: meta.source,
      avatars: validated.manifest.avatars,
      states: validated.states,
      modes: validated.modes,
      installedAt: meta.installedAt,
      previews,
    }
  }
}
