// `skipped-update.json`: the Kettu version skipped on the daemon's computer, kept across restarts.

import path from 'node:path'
import { normalizeReleaseVersion } from '@shared/updates'
import { readJsonFile, writeFileAtomic } from '../main/json-file'
import { isUnread, noteUnreadUntilReadable } from '../main/unread-files'

function skippedUpdatePath(data: string): string {
  return path.join(data, 'skipped-update.json')
}

/** The skipped version, or null when there is none or the file is not one of ours. */
export async function readSkippedUpdate(data: string): Promise<string | null> {
  const read = await readJsonFile(skippedUpdatePath(data))
  if (read.kind === 'failed') noteUnreadUntilReadable(skippedUpdatePath(data))
  if (read.kind !== 'ok' || typeof read.value !== 'object' || read.value === null) return null
  return normalizeReleaseVersion((read.value as { skipped?: unknown }).skipped)
}

let writing: Promise<void> = Promise.resolve()

/** Writes one after the other, so the last choice is the one kept. */
export function writeSkippedUpdate(data: string, skipped: string | null): Promise<void> {
  const text = `${JSON.stringify({ version: 1, skipped })}\n`
  const run = writing.then(async () => {
    if (!isUnread(skippedUpdatePath(data))) {
      await writeFileAtomic(skippedUpdatePath(data), text, 0o600)
    }
  })
  writing = run.catch(() => undefined)
  return run
}
