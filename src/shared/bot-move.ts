// Wire types for moving a Bot's files, avatars and disk read-back verification between hosts.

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
  /** Whether any POSIX execute bit (`0o111`) is set on disk for regular files. */
  executable?: boolean
  /** Raw symlink target read back from disk for symlinks. */
  linkTarget?: string
}

/** Disk read-back returned by `bots.moveIn` so the sender verifies every file before deleting. */
export interface BotMoveVerification {
  workspace: BotMoveEntryCheck[]
  memory: BotMoveEntryCheck[]
  avatars: { fileName: string; size: number }[]
}
