// A Gemini CLI process on a model provider runs with a home of Kettu's own (GEMINI_CLI_HOME). Its
// settings select gateway auth, and whatever Gemini CLI saves to them stays there: it saves its
// user settings with any auth override merged in, which would leave the user's own Gemini CLI on a
// gateway with no endpoint or key. Every other entry links to the user's own, so the extensions,
// memory, MCP servers, trust and chats are the user's.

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

// The sign-in files stay out: signing out or switching auth clears them, which a link would pass on.
const KEPT_OUT = new Set(['oauth_creds.json', 'google_accounts.json'])

type Json = Record<string, unknown>

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code
}

async function userSettings(file: string): Promise<Json> {
  try {
    const parsed: unknown = parseJsonc(await readFile(file, 'utf8'), [], {
      allowTrailingComma: true,
    })
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function withProviderSettings(settings: Json, model?: string): Json {
  const security = isRecord(settings.security) ? settings.security : {}
  const auth = isRecord(security.auth) ? security.auth : {}
  const next: Json = {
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

type SymlinkFn = (
  target: string,
  linkPath: string,
  type?: 'dir' | 'file' | 'junction',
) => Promise<void>

export interface GeminiProviderHomeOptions {
  platform?: NodeJS.Platform
  createSymlink?: SymlinkFn
}

const ALWAYS_REFRESH_COPIED_FILES = new Set(['trustedFolders.json'])

async function link(
  from: string,
  to: string,
  platform: NodeJS.Platform,
  createSymlink: SymlinkFn,
): Promise<void> {
  const fromInfo = await stat(from)
  const isDir = fromInfo.isDirectory()
  try {
    const existing = await lstat(to)
    if (!existing.isSymbolicLink()) {
      // On Windows without symlink permission we fall back to copying files; keep copied files
      // synchronized on subsequent starts when the user's file changed (especially trustedFolders.json).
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
  const platform = options?.platform ?? process.platform
  const createSymlink = options?.createSymlink ?? symlink
  const own = path.join(userHome, GEMINI_DIR)
  const copy = path.join(root, GEMINI_DIR)
  await mkdir(copy, { recursive: true, mode: 0o700 })

  const settings = withProviderSettings(await userSettings(path.join(own, 'settings.json')), model)
  await writeAtomic(path.join(copy, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`)

  const names = (await entries(own)).filter(
    (name) => !KEPT_OUT.has(name) && !name.startsWith('settings.json'),
  )
  await Promise.all(
    names.map((name) => link(path.join(own, name), path.join(copy, name), platform, createSymlink)),
  )

  // Links to what the user has since removed go too.
  const linked = new Set(names)
  for (const name of await entries(copy)) {
    if (linked.has(name) || name.startsWith('settings.json')) continue
    const target = path.join(copy, name)
    try {
      if ((await lstat(target)).isSymbolicLink()) await unlink(target)
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error
    }
  }
  return root
}
