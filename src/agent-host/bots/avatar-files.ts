import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import type { BotAvatar } from '@shared/bots'

/**
 * The name an avatar file is kept under. It changes with the content, so a device that keeps the
 * images it read by their names reads a new one.
 */
export function avatarFileName(stem: string, ext: string, bytes: Uint8Array): string {
  return `${stem}.${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}.${ext}`
}

/** The files in a Bot's folder that its avatar is drawn from. */
export function avatarFiles(avatar: BotAvatar): string[] {
  if (avatar.kind === 'image') return [avatar.file]
  if (avatar.kind !== 'pack') return []
  return [
    avatar.file,
    ...Object.values(avatar.stateFiles ?? {}).filter((file) => typeof file === 'string'),
    ...(avatar.rigFile ? [avatar.rigFile] : []),
    ...(avatar.rigAssets ?? []),
  ]
}

/** Removes the files of the avatar a Bot had `before` that the one it has now does not use. */
export async function removeOldAvatar(
  dir: string,
  before: BotAvatar,
  now: BotAvatar,
): Promise<void> {
  const used = new Set(avatarFiles(now))
  for (const file of new Set(avatarFiles(before))) {
    if (used.has(file) || !/^avatar[a-z0-9._-]*$/i.test(file)) continue
    await rm(path.join(dir, file), { force: true }).catch(() => {})
  }
}
