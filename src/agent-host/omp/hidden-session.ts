// Removes a session Kettu opened on OMP only to read its options. OMP's ACP server has no
// `session/delete`, and it writes the session's `.jsonl` as it opens, so a closed one stays listed.

import { readdir, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { Env } from '../find-command'
import { ompSessionRoots } from './session-restore'

const SESSION_ID = /^[\w-]{8,128}$/
/** A session nobody prompted holds a few lines of settings; a larger file is not one. */
const MAX_UNPROMPTED_BYTES = 256 * 1024

/** Whether the file is the session's own and holds no message of it. */
async function isUnprompted(file: string, sessionId: string): Promise<boolean> {
  const info = await stat(file)
  if (!info.isFile() || info.size > MAX_UNPROMPTED_BYTES) return false
  let own = false
  for (const line of (await readFile(file, 'utf8')).split('\n')) {
    if (!line.trim()) continue
    const entry = JSON.parse(line) as { type?: unknown; id?: unknown } | null
    if (entry?.type === 'message') return false
    if (entry?.type === 'session') own = entry.id === sessionId
  }
  return own
}

/**
 * Deletes the file OMP wrote for a closed session that was never prompted, and the lock it leaves
 * beside it. Only the session's own file goes, and none that holds a message.
 */
export async function removeUnpromptedOmpSession(
  sessionId: string,
  place: { env?: Env; home?: string; platform?: Platform },
): Promise<void> {
  if (!SESSION_ID.test(sessionId)) return
  const { sessionsDirs } = ompSessionRoots(
    place.env ?? process.env,
    place.home ?? os.homedir(),
    place.platform ?? (process.platform as Platform),
  )
  for (const root of sessionsDirs) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    const folders = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    for (const dir of [root, ...folders.map((name) => path.join(root, name))]) {
      const names = await readdir(dir).catch(() => [])
      const name = names.find((one) => one.endsWith(`_${sessionId}.jsonl`))
      if (!name) continue
      const file = path.join(dir, name)
      if (!(await isUnprompted(file, sessionId))) {
        throw new Error('its OMP session file holds more than its options')
      }
      await rm(file, { force: true })
      await rm(path.join(dir, `.${name}.lock.os`), { force: true }).catch(() => {})
      return
    }
  }
}
