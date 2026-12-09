// One-shot persistence for pending macOS Full Disk Access requests across a Kettu reopen.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  FILE_ACCESS_REOPEN_FILE,
  FILE_ACCESS_REOPEN_MAX_AGE_MS,
  isFileAccessReopenItem,
  isFreshFileAccessReopen,
  parseFileAccessReopenFile,
  type FileAccessReopenFile,
  type FileAccessReopenItem,
} from '@shared/file-access'
import type { LogFn } from '../storage'

export function fileAccessReopenPath(userDataPath: string): string {
  return path.join(userDataPath, FILE_ACCESS_REOPEN_FILE)
}

/** Atomically saves pending Full Disk Access items so Kettu can continue them after reopening. */
export async function saveFileAccessReopen(
  userDataPath: string,
  items: readonly FileAccessReopenItem[],
  now = Date.now(),
): Promise<boolean> {
  const valid = items.filter(isFileAccessReopenItem)
  if (valid.length === 0) {
    await clearFileAccessReopen(userDataPath)
    return false
  }
  const bySession = new Map<string, FileAccessReopenItem>()
  for (const item of valid) bySession.set(item.sessionId, item)
  const payload: FileAccessReopenFile = {
    version: 1,
    createdAt: now,
    items: [...bySession.values()],
  }
  const target = fileAccessReopenPath(userDataPath)
  const temp = `${target}.tmp-${process.pid}-${randomUUID()}`
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await rename(temp, target)
  return true
}

/** Removes any pending reopen record. */
export async function clearFileAccessReopen(userDataPath: string): Promise<void> {
  await rm(fileAccessReopenPath(userDataPath), { force: true }).catch(() => {})
}

/**
 * Atomically claims and removes `file-access-reopen.json` on startup so each reopen triggers
 * continuation at most once.
 */
export async function consumeFileAccessReopen(
  userDataPath: string,
  options: { now?: number; maxAgeMs?: number; log?: LogFn } = {},
): Promise<FileAccessReopenFile | null> {
  const file = fileAccessReopenPath(userDataPath)
  const claimed = `${file}.consuming-${process.pid}-${randomUUID()}`
  try {
    await rename(file, claimed)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    options.log?.('warn', `Could not claim ${FILE_ACCESS_REOPEN_FILE}: ${(error as Error).message}`)
    await rm(file, { force: true }).catch(() => {})
    return null
  }

  let text: string
  try {
    text = await readFile(claimed, 'utf8')
  } catch (error) {
    options.log?.('warn', `Could not read ${FILE_ACCESS_REOPEN_FILE}: ${(error as Error).message}`)
    return null
  } finally {
    await rm(claimed, { force: true }).catch(() => {})
  }

  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch {
    return null
  }
  const parsed = parseFileAccessReopenFile(raw)
  if (!parsed) return null
  const now = options.now ?? Date.now()
  const maxAgeMs = options.maxAgeMs ?? FILE_ACCESS_REOPEN_MAX_AGE_MS
  if (!isFreshFileAccessReopen(parsed, now, maxAgeMs)) return null
  if (parsed.items.length === 0) return null
  return parsed
}
