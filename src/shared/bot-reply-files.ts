// The files a Bot's reply carries to a channel, as the reply's card and line in the thread show
// them.

/** An image a chat app shows in place, or any other file. */
export type ChannelFileKind = 'image' | 'file'

/**
 * Why a file does not go with its reply: the channel's plugin sends no files, the file is gone or
 * can no longer be read, or it is not the one the owner was shown.
 */
export type BotReplyFileProblem = 'unsupported' | 'missing' | 'changed'

export interface BotReplyFile {
  name: string
  /** In bytes. */
  size: number
  kind: ChannelFileKind
  /** Set when it does not go, or did not. */
  problem?: BotReplyFileProblem
}

const PROBLEMS: ReadonlySet<unknown> = new Set<BotReplyFileProblem>([
  'unsupported',
  'missing',
  'changed',
])

export function isChannelFileKind(value: unknown): value is ChannelFileKind {
  return value === 'image' || value === 'file'
}

export function isBotReplyFileProblem(value: unknown): value is BotReplyFileProblem {
  return PROBLEMS.has(value)
}

export function isBotReplyFile(value: unknown): value is BotReplyFile {
  if (typeof value !== 'object' || value === null) return false
  const { name, size, kind, problem } = value as Record<string, unknown>
  return (
    typeof name === 'string' &&
    typeof size === 'number' &&
    isChannelFileKind(kind) &&
    (problem === undefined || isBotReplyFileProblem(problem))
  )
}
