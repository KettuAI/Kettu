// The skills a project's own folder brings, for its settings to list: agents find them by
// themselves, so nothing here gives or takes one. It only reads, inside the project's folder.

import type { Dirent } from 'node:fs'
import { open, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { ProjectOwnSkill } from '@shared/project-skill-view'
import { frontmatter } from './marketplace/frontmatter'

/** Where the agents Kettu drives look for a project's skills. */
const SKILL_FOLDERS = [
  '.claude/skills',
  '.agents/skills',
  '.codex/skills',
  '.opencode/skills',
  '.opencode/skill',
  '.kilo/skills',
  '.kilo/skill',
  '.gemini/skills',
  '.agent/skills',
  '.dsh/skills',
  '.deveco/skills',
  '.gitlab/duo/skills',
  '.pi/skills',
] as const

const SKILL_FILE = 'SKILL.md'
const MAX_SKILLS = 200
const MAX_DEPTH = 6
/** The folders read in all, however many a repository holds. */
const MAX_FOLDERS = 1_000
/** What is read of a SKILL.md, whose frontmatter comes first. */
const HEAD_BYTES = 64 * 1024
const NAME_CHARS = 128
const DESCRIPTION_CHARS = 1024

/** One line without control characters or marks that reorder the text around them. */
function line(text: string, max: number): string {
  const clean = text
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
  return [...clean].slice(0, max).join('')
}

async function head(file: string): Promise<string | null> {
  const handle = await open(file, 'r').catch(() => null)
  if (!handle) return null
  try {
    if (!(await handle.stat()).isFile()) return null
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } catch {
    return null
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * The skills under a project's skill folders, each once, at most 200. A link counts only while it
 * leads inside the project, and a project that is the user's home folder brings none, since the
 * same folders there hold the user's own skills.
 */
export async function projectOwnSkills(project: string, home: string): Promise<ProjectOwnSkill[]> {
  const root = path.resolve(project)
  const realRoot = await realpath(root).catch(() => null)
  if (realRoot === null || realRoot === (await realpath(home).catch(() => home))) return []

  /** The real path of a file or folder of the project, null for one that is gone or outside. */
  const inside = async (target: string): Promise<string | null> => {
    const real = await realpath(target).catch(() => null)
    if (real === null) return null
    const relative = path.relative(realRoot, real)
    const outside = relative === '..' || relative.startsWith(`..${path.sep}`)
    return relative === '' || outside || path.isAbsolute(relative) ? null : real
  }

  const out: ProjectOwnSkill[] = []
  const seen = new Set<string>()
  const queue = SKILL_FOLDERS.map((folder) => ({
    folder: path.join(root, ...folder.split('/')),
    depth: 0,
  }))
  for (const { folder, depth } of queue) {
    if (out.length >= MAX_SKILLS || seen.size >= MAX_FOLDERS) break
    const real = await inside(folder)
    if (real === null || seen.has(real)) continue
    seen.add(real)
    const entries = await readdir(folder, { withFileTypes: true }).catch((): Dirent[] => [])
    if (depth > 0 && entries.some((entry) => entry.name === SKILL_FILE)) {
      const file = await inside(path.join(folder, SKILL_FILE))
      const text = file && (await head(file))
      if (text === null) continue
      const fields = frontmatter(text)
      out.push({
        name: line(fields.name ?? '', NAME_CHARS) || line(path.basename(folder), NAME_CHARS),
        description: line(fields.description ?? '', DESCRIPTION_CHARS),
        folder: path.relative(root, folder).split(path.sep).join('/'),
        path: folder,
      })
      continue
    }
    if (depth >= MAX_DEPTH) continue
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      queue.push({ folder: path.join(folder, entry.name), depth: depth + 1 })
    }
  }
  return out.sort((a, b) => a.folder.localeCompare(b.folder))
}
