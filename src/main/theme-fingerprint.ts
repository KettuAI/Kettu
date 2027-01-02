// What says that a theme's files are still the same without opening them: their names, and what the
// file system knows of each.

import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { lstat } from 'node:fs/promises'

/** Files can carry a time from before they were put where they are, so both times count. */
function lastChange(info: BigIntStats): bigint {
  return info.ctimeNs > info.mtimeNs ? info.ctimeNs : info.mtimeNs
}

/** Without the device, whose number may be another after a restart; with the last change at its end. */
export function fileFingerprint(info: BigIntStats): string {
  return `f:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${lastChange(info)}`
}

/** The fingerprint of a folder, told its folders and files in one order; ends as a file's does. */
export class FolderFingerprint {
  private readonly hash = createHash('sha256')
  private changed = 0n

  folder(relative: string): void {
    this.hash.update(`d:${relative}\0`)
  }

  file(relative: string, info: BigIntStats): void {
    this.hash.update(`f:${relative}:${fileFingerprint(info)}\0`)
    const changed = lastChange(info)
    if (changed > this.changed) this.changed = changed
  }

  /** Once, when all of it was told. */
  finish(): string {
    return `p:${this.hash.digest('hex')}:${this.changed}`
  }
}

/** When the last of a fingerprint's files changed, in ms. */
export function fingerprintTime(fingerprint: string): number {
  return Number(fingerprint.slice(fingerprint.lastIndexOf(':') + 1)) / 1_000_000
}

/** A file's fingerprint: `missing` when nothing is there, null for what is no file or cannot be asked. */
export async function statFingerprint(
  path: string,
  missing: string | null = null,
): Promise<string | null> {
  try {
    const info = await lstat(path, { bigint: true })
    if (info.isSymbolicLink() || !info.isFile()) return null
    return fileFingerprint(info)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? missing : null
  }
}
