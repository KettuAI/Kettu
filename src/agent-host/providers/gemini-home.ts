// A Kettu-managed Gemini CLI home (GEMINI_CLI_HOME) lets Kettu override user-level settings
// without ever mutating the user's real `~/.gemini/settings.json`. Both model-provider runs
// (which select gateway auth) and folder-hold runs (which set `advanced.ignoreLocalEnv: true`
// so Gemini CLI 0.68+ ignores untrusted workspace `.env` files) share this sync helper.

import { randomBytes } from 'node:crypto'
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'

const GEMINI_DIR = '.gemini'

// The sign-in files stay out for provider homes: signing out or switching auth clears them, which a link would pass on.
const PROVIDER_KEPT_OUT = new Set(['oauth_creds.json', 'google_accounts.json'])

const EMPTY_SET: ReadonlySet<string> = new Set()

export type GeminiSettingsJson = Record<string, unknown>

function isRecord(value: unknown): value is GeminiSettingsJson {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code
}

async function userSettings(file: string): Promise<GeminiSettingsJson> {
  try {
    const parsed: unknown = parseJsonc(await readFile(file, 'utf8'), [], {
      allowTrailingComma: true,
    })
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Returns `settings` with `value` set at `keys`, keeping sibling keys intact. */
function withNestedValue(
  settings: GeminiSettingsJson,
  keys: readonly string[],
  value: unknown,
): GeminiSettingsJson {
  const [key, ...rest] = keys
  if (key === undefined) return settings
  const inner = isRecord(settings[key]) ? settings[key] : {}
  return { ...settings, [key]: rest.length === 0 ? value : withNestedValue(inner, rest, value) }
}

function withProviderSettings(
  settings: GeminiSettingsJson,
  model?: string,
  options?: Pick<GeminiProviderHomeOptions, 'ignoreLocalEnv' | 'enforceFolderTrust'>,
): GeminiSettingsJson {
  const security = isRecord(settings.security) ? settings.security : {}
  const auth = isRecord(security.auth) ? security.auth : {}
  let next: GeminiSettingsJson = {
    ...settings,
    security: { ...security, auth: { ...auth, selectedType: 'gateway' } },
  }
  const trimmedModel = model?.trim()
  if (trimmedModel) {
    const currentModel = isRecord(settings.model) ? settings.model : {}
    next.model = { ...currentModel, name: trimmedModel }
  } else if (isRecord(settings.model) && 'name' in settings.model) {
    const rest = { ...settings.model }
    delete rest.name
    if (Object.keys(rest).length > 0) next.model = rest
    else delete next.model
  }
  if (options?.ignoreLocalEnv) {
    next = withNestedValue(next, ['advanced', 'ignoreLocalEnv'], true)
  }
  if (options?.enforceFolderTrust) {
    next = withNestedValue(next, ['security', 'folderTrust', 'enabled'], true)
  }
  return next
}

async function writeAtomic(file: string, text: string): Promise<void> {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temp, text, { mode: 0o600 })
  try {
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

export type SymlinkFn = (
  target: string,
  linkPath: string,
  type?: 'dir' | 'file' | 'junction',
) => Promise<void>

export interface SyncGeminiHomeOptions {
  platform?: NodeJS.Platform
  createSymlink?: SymlinkFn
  /** Entries inside `.gemini/` to omit from linking (in addition to `settings.json*`). */
  excludeGeminiEntries?: ReadonlySet<string>
  /**
   * Optional root-level entries in `userHome` to mirror into `root` (e.g. `.env`, `.agents`) so
   * Gemini CLI running under `GEMINI_CLI_HOME` still sees the user's home `.env` and global skills.
   */
  mirrorRootEntries?: readonly string[]
  /** Produces the isolated copy's `.gemini/settings.json` from the user's settings. */
  transformSettings: (settings: GeminiSettingsJson) => GeminiSettingsJson
}

export interface GeminiProviderHomeOptions {
  platform?: NodeJS.Platform
  createSymlink?: SymlinkFn
  /** Ignore local project `.env` files in untrusted folders (needed for Gemini CLI 0.68+). */
  ignoreLocalEnv?: boolean
  /** Enforce folder trust in user settings so untrusted workspace settings never load. */
  enforceFolderTrust?: boolean
}

const ALWAYS_REFRESH_COPIED_FILES = new Set([
  'trustedFolders.json',
  'oauth_creds.json',
  'google_accounts.json',
  'gemini-credentials.json',
  '.env',
])

async function unlinkIfSymlink(target: string): Promise<void> {
  try {
    if ((await lstat(target)).isSymbolicLink()) await unlink(target)
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
  }
}

async function link(
  from: string,
  to: string,
  platform: NodeJS.Platform,
  createSymlink: SymlinkFn,
): Promise<void> {
  let fromInfo
  try {
    fromInfo = await stat(from)
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ELOOP') {
      await unlinkIfSymlink(to)
      return
    }
    throw error
  }
  const isDir = fromInfo.isDirectory()
  try {
    const existing = await lstat(to)
    if (!existing.isSymbolicLink()) {
      // On Windows without symlink permission we fall back to copying files; keep copied files
      // synchronized on subsequent starts when the user's file changed.
      if (
        platform === 'win32' &&
        !isDir &&
        existing.isFile() &&
        (ALWAYS_REFRESH_COPIED_FILES.has(path.basename(from)) ||
          fromInfo.mtimeMs > existing.mtimeMs)
      ) {
        await copyFile(from, to)
      }
      // Something Gemini CLI made here before the user had one is its own; it is left alone.
      return
    }
    if ((await readlink(to)) === from) return
    await unlink(to)
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
  }
  try {
    await createSymlink(from, to, platform === 'win32' ? (isDir ? 'junction' : 'file') : undefined)
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return
    // Windows lets only some users link a file; a copy still carries it for this start.
    if (platform === 'win32' && !isDir && errorCode(error) === 'EPERM') {
      await copyFile(from, to)
      return
    }
    throw error
  }
}

async function entries(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return []
    throw error
  }
}

async function mirrorRootEntry(
  userHome: string,
  root: string,
  name: string,
  platform: NodeJS.Platform,
  createSymlink: SymlinkFn,
): Promise<void> {
  const from = path.join(userHome, name)
  const to = path.join(root, name)
  let exists = false
  try {
    await stat(from)
    exists = true
  } catch (error) {
    const code = errorCode(error)
    if (code !== 'ENOENT' && code !== 'ELOOP') throw error
  }
  if (exists) {
    await link(from, to, platform, createSymlink)
    return
  }
  if (name === '.env') {
    // `.env` at the home root is only ever created by our mirror; remove stale copies too.
    await rm(to, { force: true })
    return
  }
  await unlinkIfSymlink(to)
}

/**
 * Prepares an isolated Gemini CLI home directory at `root` mirrored from `userHome`, writing a
 * transformed copy of `.gemini/settings.json` while never modifying `userHome`.
 */
export async function syncGeminiHome(
  root: string,
  userHome: string,
  options: SyncGeminiHomeOptions,
): Promise<string> {
  const platform = options.platform ?? process.platform
  const createSymlink = options.createSymlink ?? symlink
  const resolvedRoot = path.resolve(root)
  const resolvedUserHome = path.resolve(userHome)
  const sameHome =
    platform === 'win32'
      ? resolvedRoot.toLowerCase() === resolvedUserHome.toLowerCase()
      : resolvedRoot === resolvedUserHome
  if (sameHome) {
    throw new Error('Isolated Gemini CLI home must not match the user home directory')
  }

  const own = path.join(userHome, GEMINI_DIR)
  const copy = path.join(root, GEMINI_DIR)
  await mkdir(copy, { recursive: true, mode: 0o700 })

  const settings = options.transformSettings(await userSettings(path.join(own, 'settings.json')))
  await writeAtomic(path.join(copy, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`)

  const excluded = options.excludeGeminiEntries ?? EMPTY_SET
  const names = (await entries(own)).filter(
    (name) => !excluded.has(name) && !name.startsWith('settings.json'),
  )
  await Promise.all(
    names.map((name) => link(path.join(own, name), path.join(copy, name), platform, createSymlink)),
  )

  // Links to what the user has since removed go too.
  const linked = new Set(names)
  for (const name of await entries(copy)) {
    if (linked.has(name) || name.startsWith('settings.json')) continue
    await unlinkIfSymlink(path.join(copy, name))
  }

  if (options.mirrorRootEntries && options.mirrorRootEntries.length > 0) {
    await Promise.all(
      options.mirrorRootEntries.map((name) =>
        mirrorRootEntry(userHome, root, name, platform, createSymlink),
      ),
    )
  }

  return root
}

/**
 * Makes Kettu's home for Gemini CLI on a model provider in `root` from the user's Gemini home
 * `userHome`, and returns it for GEMINI_CLI_HOME. Run before each start: it follows the user's
 * folder as it is then. When `model` is given, pins `model.name` to it so user settings never
 * override the model selected in Kettu.
 */
export async function geminiProviderHome(
  root: string,
  userHome: string,
  model?: string,
  options?: GeminiProviderHomeOptions,
): Promise<string> {
  return syncGeminiHome(root, userHome, {
    platform: options?.platform,
    createSymlink: options?.createSymlink,
    excludeGeminiEntries: PROVIDER_KEPT_OUT,
    mirrorRootEntries: options?.ignoreLocalEnv ? ['.env', '.agents'] : undefined,
    transformSettings: (settings) => withProviderSettings(settings, model, options),
  })
}
