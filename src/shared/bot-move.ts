// Wire types and version gates for moving a Bot's files, avatars and disk read-back verification.

import { hostIsSince } from './project-menu'

/** First Kettu version whose `bots.moveIn` preserves links, permissions, empty dirs and pack avatars. */
export const BOT_MOVE_VERIFIED_SINCE = '0.1.109'

/** Whether a host reporting `version` supports verified Bot moves (dev builds count as supported). */
export function hostSupportsVerifiedBotMove(version: string | null | undefined): boolean {
  return hostIsSince(version, BOT_MOVE_VERIFIED_SINCE)
}

/** One file of a Bot's avatar (main image, expression state, motion rig or rig asset). */
export interface BotMoveAvatarFile {
  fileName: string
  data: string
}

/** One entry read back from disk by the receiving computer to verify a Bot move. */
export interface BotMoveEntryCheck {
  path: string
  kind: 'file' | 'symlink' | 'dir'
  /** Byte size on disk for regular files. */
  size?: number
  /** Whether any POSIX execute bit (`0o111`) is set on disk when `preservesExecutable` is true. */
  executable?: boolean
  /** Raw symlink target read back from disk for symlinks. */
  linkTarget?: string
}

/** Disk read-back returned by `bots.moveIn` so the sender verifies every file before deleting. */
export interface BotMoveVerification {
  workspace: BotMoveEntryCheck[]
  memory: BotMoveEntryCheck[]
  avatars: { fileName: string; size: number }[]
  /** False on platforms such as Windows that do not preserve POSIX execute bits. */
  preservesExecutable: boolean
}
