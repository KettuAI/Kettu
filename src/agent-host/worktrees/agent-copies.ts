// The agent config folders a task folder got as copies, and whether they are still as copied. The
// project's own files may change later, so a copy is compared with what it was, not only with them.

import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

/** More than this was never copied; what holds more has changed. */
export const AGENT_DIR_MAX_BYTES = 10 * 1024 * 1024
export const AGENT_DIR_MAX_FILES = 500

export interface AgentDirCopy {
  /** The copy, inside the task folder. */
  path: string
  /** The project's folder it was made from. */
  source: string
  /** Of the names and contents of its files, as `digestOf` gives it. */
  digest: string
}

/** Sums up the files in a folder, not what its links lead to; null when it cannot be read whole. */
export async function digestOf(folder: string): Promise<string | null> {
  const lines: string[] = []
  let bytes = 0
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name)
      const name = `${prefix}${entry.name}`
      if (entry.isDirectory()) await walk(file, `${name}/`)
      if (!entry.isFile()) continue
      bytes += (await lstat(file)).size
      if (lines.length >= AGENT_DIR_MAX_FILES || bytes > AGENT_DIR_MAX_BYTES) {
        throw new Error('larger than what is copied')
      }
      const hash = createHash('sha256').update(await readFile(file))
      lines.push(`${hash.digest('hex')} ${JSON.stringify(name)}`)
    }
  }
  try {
    await walk(folder, '')
  } catch {
    return null
  }
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex')
}

export async function isAsCopied(copy: AgentDirCopy): Promise<boolean> {
  return (await digestOf(copy.path)) === copy.digest
}

/** The copies a session's record names; what does not read is left out, as if never noted. */
export function agentCopiesOf(value: unknown): { agentCopies?: AgentDirCopy[] } {
  if (!Array.isArray(value)) return {}
  const agentCopies = value.flatMap((item: Partial<AgentDirCopy> | null): AgentDirCopy[] => {
    const { path: copy, source, digest } = item ?? {}
    return typeof copy === 'string' && typeof source === 'string' && typeof digest === 'string'
      ? [{ path: copy, source, digest }]
      : []
  })
  return agentCopies.length > 0 ? { agentCopies } : {}
}
