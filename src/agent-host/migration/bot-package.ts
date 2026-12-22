// Where an offline Bot package keeps the files that define the Bot. A `.zip` and a folder are read
// by this one rule, so both give the same Bot.

import { t } from '../i18n'
import { isGeneratedMemoryIndex, MEMORY_INDEX_FILE } from '../memory/entry-file'

/** What a `.zip` or a folder shows of itself. A folder is named from the package's root, `''`. */
export interface BotPackageSource {
  /** The names of the folders directly in `folder`. */
  foldersIn(folder: string): Promise<string[]>
  /** The names of the files directly in `folder`. */
  filesIn(folder: string): Promise<string[]>
  /** A file's text, or null when it may not be read. */
  read(folder: string, name: string): Promise<string | null>
}

export interface BotPackageFiles {
  /** The folder the Bot is in: `''` for the package's root, or its only outer folder. */
  folder: string
  botJson: string | null
  role: string | null
  /** Read only without a ROLE.md. */
  soul: string | null
  /** The MEMORY.md someone wrote, never the index Kettu generates. */
  memory: string | null
  /** The Bot's own `memory/` and `space/`, named from the package's root as `folder` is. */
  memoryFolder: string | null
  spaceFolder: string | null
}

type BotFiles = Omit<BotPackageFiles, 'memoryFolder' | 'spaceFolder'>

/** The folder macOS adds to its archives. */
const MACOS_FOLDER = '__macosx'

/** Folders of a Bot itself, so one alone at the root is no folder around a Bot. */
const BOT_FOLDERS: ReadonlySet<string> = new Set(['memory', 'space'])

/** The files that define a Bot. */
const BOT_FILES: ReadonlySet<string> = new Set(['bot.json', 'role.md', 'soul.md'])

/** Whether macOS made this file or folder to keep its own data in, which is nothing of the Bot's. */
export function isMacosExtra(name: string, isFolder: boolean): boolean {
  return isFolder ? name.toLowerCase() === MACOS_FOLDER : name.startsWith('._')
}

/** The folder around the whole package, not counting the one macOS adds to its archives. */
function outerFolder(topFolders: string[]): string | null {
  const folders = new Set(topFolders.filter((name) => !isMacosExtra(name, true)))
  const [only] = folders
  if (only === undefined || folders.size > 1 || BOT_FOLDERS.has(only.toLowerCase())) return null
  return only
}

/** The entry of this name, or else the first that differs from it only in case. */
function findName(names: string[], wanted: string): string | undefined {
  return names.includes(wanted)
    ? wanted
    : names.sort().find((candidate) => candidate.toLowerCase() === wanted.toLowerCase())
}

async function readFolder(source: BotPackageSource, folder: string): Promise<BotFiles> {
  const names = await source.filesIn(folder)
  const read = async (file: string): Promise<string | null> => {
    const name = findName(names, file)
    return name === undefined ? null : source.read(folder, name)
  }
  const botJson = await read('bot.json')
  const role = await read('ROLE.md')
  const soul = role === null ? await read('SOUL.md') : null
  const memory = await read(MEMORY_INDEX_FILE)
  const written =
    memory !== null &&
    memory.trim().length > 0 &&
    !isGeneratedMemoryIndex(MEMORY_INDEX_FILE, memory)
  return { folder, botJson, role, soul, memory: written ? memory : null }
}

async function withFolders(source: BotPackageSource, files: BotFiles): Promise<BotPackageFiles> {
  const names = await source.foldersIn(files.folder)
  const find = (wanted: string): string | null => {
    const name = findName(names, wanted)
    if (name === undefined) return null
    return files.folder ? `${files.folder}/${name}` : name
  }
  return { ...files, memoryFolder: find('memory'), spaceFolder: find('space') }
}

/** Refuses a package with several Bots, since nothing says which one is meant. */
async function refuseSeveralBots(source: BotPackageSource, topFolders: string[]): Promise<void> {
  const holding: string[] = []
  for (const name of new Set(topFolders)) {
    if (isMacosExtra(name, true) || BOT_FOLDERS.has(name.toLowerCase())) continue
    const files = await source.filesIn(name)
    if (files.some((file) => BOT_FILES.has(file.toLowerCase()))) holding.push(name)
  }
  if (holding.length < 2) return
  throw new Error(t('migration.severalBots', { folders: holding.sort().slice(0, 5).join(', ') }))
}

/**
 * Finds the folder the Bot is in: the package's root or, when the root defines no Bot, its only
 * outer folder. Reads bot.json, ROLE.md, SOUL.md and MEMORY.md there and names its `memory/` and
 * `space/`. Files and folders of these names anywhere deeper belong to something else.
 */
export async function readBotPackage(source: BotPackageSource): Promise<BotPackageFiles> {
  const root = await readFolder(source, '')
  if (root.botJson !== null || root.role !== null || root.soul !== null) {
    return withFolders(source, root)
  }
  const topFolders = await source.foldersIn('')
  const outer = outerFolder(topFolders)
  if (outer === null) {
    await refuseSeveralBots(source, topFolders)
    return withFolders(source, root)
  }
  const inner = await readFolder(source, outer)
  return withFolders(source, { ...inner, memory: root.memory ?? inner.memory })
}
