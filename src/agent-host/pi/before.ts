// Pre-write file snapshot helpers for Pi's `write` tool so turn undo can distinguish newly
// created files from existing files whose prior content is unknown, binary, or over the limit.

import { lstat, readFile } from 'node:fs/promises'

/** Maximum size read for a Pi `write` call's before-snapshot. */
export const BEFORE_BYTES = 1024 * 1024

/**
 * Snapshot state before a Pi `write`:
 * - `string`: confirmed existing UTF-8 text file;
 * - `null`: confirmed absent (`ENOENT`);
 * - `undefined`: unknown (too large, binary, non-UTF-8, symlink/non-file, or unreadable).
 */
export type Before = string | null | undefined

const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export async function readBefore(file: string): Promise<Before> {
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.size > BEFORE_BYTES) return undefined
    const bytes = await readFile(file)
    if (bytes.length > BEFORE_BYTES || bytes.includes(0)) return undefined
    return utf8Strict.decode(bytes)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined
  }
}

/** Snapshot carried forward for a subsequent `write` call to the same file after a `write`. */
export function writtenBefore(content: unknown): Before {
  return typeof content === 'string' &&
    !content.includes('\0') &&
    Buffer.byteLength(content, 'utf8') <= BEFORE_BYTES
    ? content
    : undefined
}
