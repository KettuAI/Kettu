// Where an offline Bot package keeps the files that define the Bot. A `.zip` and a folder are read
// by this one rule, so both give the same Bot.

import { isGeneratedMemoryIndex, MEMORY_INDEX_FILE } from '../memory/entry-file'

/** What a `.zip` or a folder shows of itself. A folder is named from the package's root, `''`. */
export interface BotPackageSource {
  /** The folders at the package's root. */
  topFolders(): Promise<string[]>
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
}

/** Folders of a Bot itself, so one alone at the root is no folder around a Bot. */
const BOT_FOLDERS: ReadonlySet<string> = new Set(['memory', 'space'])

/** The folder around the whole package, not counting the one macOS adds to its archives. */
function outerFolder(topFolders: string[]): string | null {
  const folders = new Set(topFolders.filter((name) => name.toLowerCase() !== '__macosx'))
  const [only] = folders
  if (only === undefined || folders.size > 1 || BOT_FOLDERS.has(only.toLowerCase())) return null
  return only
}

async function readFolder(source: BotPackageSource, folder: string): Promise<BotPackageFiles> {
  const names = (await source.filesIn(folder)).sort()
  const read = async (file: string): Promise<string | null> => {
    const name = names.includes(file)
      ? file
      : names.find((candidate) => candidate.toLowerCase() === file.toLowerCase())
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

/**
 * Reads bot.json, ROLE.md, SOUL.md and MEMORY.md from the package's root or, when the root defines
 * no Bot, from its only outer folder. Files of these names anywhere deeper belong to something else.
 */
export async function readBotPackage(source: BotPackageSource): Promise<BotPackageFiles> {
  const root = await readFolder(source, '')
  if (root.botJson !== null || root.role !== null || root.soul !== null) return root
  const outer = outerFolder(await source.topFolders())
  if (outer === null) return root
  const inner = await readFolder(source, outer)
  return { ...inner, memory: root.memory ?? inner.memory }
}
