// `attach_reply_files`, which puts files beside a Bot's reply to its channel, and the paths both it
// and `send_bot_channel_message` take.

import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import type { BotReplyFile } from '@shared/bot-reply-files'
import { CHANNEL_INBOUND_FILE_MAX_BYTES, CHANNEL_INBOUND_MAX_FILES } from './channels/types'
import type { AttachedFiles } from './reply-files'

export const ATTACH_REPLY_FILES = 'attach_reply_files'

const FILE_LIMITS =
  `at most ${CHANNEL_INBOUND_MAX_FILES} per message, ` +
  `${CHANNEL_INBOUND_FILE_MAX_BYTES / 1024 / 1024} MB each`

/** The `files` argument of a tool that sends files. */
export const FILE_PATHS_SCHEMA = {
  type: 'array',
  items: { type: 'string', minLength: 1 },
  description:
    "Paths of files and images on this computer, in this session's folder (relative paths start " +
    `there) or in a folder the Bot is granted: ${FILE_LIMITS}.`,
}

export const ATTACH_REPLY_FILES_TOOL: Tool = {
  name: ATTACH_REPLY_FILES,
  title: 'Attach files to the reply',
  description:
    'Attaches files and images to the reply of this turn, which goes back to the chat app the ' +
    'message came from. Call it before you finish: the files go together with your final reply, ' +
    'or wait with it when the user looks replies over first. Later calls in the same turn add ' +
    'more; an empty list takes back everything attached.',
  inputSchema: {
    type: 'object',
    properties: { paths: FILE_PATHS_SCHEMA },
    required: ['paths'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}

/** The paths of a tool call; null when they are not a list of paths. */
export function parseFilePaths(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const paths = (value as unknown[]).filter(
    (item): item is string => typeof item === 'string' && item.trim() !== '',
  )
  return paths.length === value.length ? paths : null
}

/** What the agent reads after attaching files. */
export function attachedText({ files, sends, waits }: AttachedFiles): string {
  if (files.length === 0) return 'Nothing is attached to the reply now.'
  const names = files.map((file) => file.name).join(', ')
  return [
    `${files.length} of at most ${CHANNEL_INBOUND_MAX_FILES} files attached to the reply: ${names}.`,
    sends
      ? waits
        ? 'They wait with the reply until the user sends it.'
        : 'They go with your final reply.'
      : "The plugin of this channel cannot send files yet: only the reply's text will go, with a " +
        'line saying how many files are missing. Tell the user in your reply where the files are.',
  ].join(' ')
}

/** What the agent reads of the files of a message it sent. */
export function sentFilesText(files: readonly BotReplyFile[]): string[] {
  const names = (list: readonly BotReplyFile[]) => list.map((file) => file.name).join(', ')
  const sent = files.filter((file) => !file.problem)
  const unsupported = files.filter((file) => file.problem === 'unsupported')
  const missing = files.filter((file) => file.problem && file.problem !== 'unsupported')
  return [
    ...(sent.length > 0 ? [`Files sent: ${names(sent)}.`] : []),
    ...(unsupported.length > 0
      ? [
          `Files NOT sent, because the channel's plugin cannot send files yet: ${names(unsupported)}. ` +
            'The message says how many are missing.',
        ]
      : []),
    ...(missing.length > 0 ? [`Files NOT sent, because they are gone: ${names(missing)}.`] : []),
  ]
}
