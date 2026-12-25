// How a message of an external account becomes an entry of the thread. The entry's id comes from
// the message's own, so one read twice is never shown twice.

import { isDeepStrictEqual } from 'node:util'
import type { ExternalProvider } from '@shared/external-bots'
import type {
  ContentRef,
  EntryChanges,
  FromSession,
  ThreadEntry,
  UserContent,
} from '@shared/thread'
import { t } from '../i18n'
import type { ExternalClient, ExternalFile, ExternalMessage } from './types'

const INLINE_FILE = 12 * 1024 * 1024

export const entryIdOf = (messageId: string): string => `x:${messageId}`

/** A file of a message: its bytes for what the thread shows itself, else its name or address. */
export async function externalFile(
  client: ExternalClient,
  file: ExternalFile,
  read: boolean,
): Promise<ContentRef> {
  const { name, mimeType, source } = file
  const image = mimeType.startsWith('image/')
  const audio = mimeType.startsWith('audio/')
  const video = mimeType.startsWith('video/')
  if (read && source && client.file && (image || audio || video)) {
    const data = await client.file(source).catch(() => null)
    if (data && data.length <= INLINE_FILE) {
      const bytes = data.toString('base64')
      if (image) return { kind: 'image', mimeType, data: bytes }
      const kind = audio ? 'audio' : 'video'
      return { kind, mimeType, data: bytes, size: data.length, name }
    }
  }
  if (source && URL.parse(source)?.protocol === 'https:') return { kind: 'link', uri: source, name }
  return { kind: 'unsupported', label: name }
}

export async function externalEntry(
  client: ExternalClient,
  provider: ExternalProvider,
  message: ExternalMessage,
  options: {
    now: number
    proactive: boolean
    readFiles: boolean
    /** The user's message was sent from here, for the job `from` tells of. */
    sent?: { from: FromSession | null }
  },
): Promise<ThreadEntry> {
  const id = entryIdOf(message.id)
  const at = message.at ?? options.now
  if (message.kind === 'thought') {
    return { kind: 'thought', id, markdown: message.text, streaming: false }
  }
  if (message.kind === 'error') {
    return { kind: 'notice', id, severity: 'error', title: message.text }
  }
  if (message.kind === 'step') {
    return {
      kind: 'tool',
      id,
      title: message.title,
      toolKind: 'other',
      status: message.status,
      content: message.detail ? [{ type: 'markdown', markdown: message.detail }] : [],
      locations: [],
      permission: null,
      permissionResult: null,
    }
  }
  if (message.kind === 'subtask') {
    return {
      kind: 'tool',
      id,
      toolKind: 'other',
      locations: [],
      permission: null,
      permissionResult: null,
      ...subtaskFields(message),
    }
  }
  const files = await Promise.all(
    message.files.map((file) => externalFile(client, file, options.readFiles)),
  )
  if (message.kind === 'user') {
    const content: UserContent[] = [
      ...files.map((ref): UserContent => ({ type: 'ref', ref })),
      ...(message.text.trim() ? [{ type: 'text' as const, text: message.text }] : []),
    ]
    const { sent } = options
    if (!sent) return { kind: 'user', id, content, at, external: { provider } }
    return { kind: 'user', id, content, at, ...(sent.from ? { from: sent.from } : {}) }
  }
  return {
    kind: 'agent',
    id,
    markdown: message.text,
    attachments: files,
    streaming: message.streaming,
    at,
    ...(options.proactive ? { proactive: true as const } : {}),
  }
}

/** The title and content are for clients that do not draw a subtask as one. */
function subtaskFields({ title, status, subtask }: ExternalMessage & { kind: 'subtask' }) {
  const markdown = subtask.steps.map((step) => step.text).join('\n\n')
  return {
    title: t(`bot.external.subtask.${status}`, { title }),
    status,
    content: markdown ? [{ type: 'markdown' as const, markdown }] : [],
    subtask,
  }
}

/** What changed in a message the thread already shows; null when nothing did. */
export function externalChanges(entry: ThreadEntry, message: ExternalMessage): EntryChanges | null {
  if (entry.kind === 'agent' && message.kind === 'agent') {
    if (entry.markdown === message.text && entry.streaming === message.streaming) return null
    return { markdown: message.text, streaming: message.streaming }
  }
  if (entry.kind === 'thought' && message.kind === 'thought') {
    return entry.markdown === message.text ? null : { markdown: message.text }
  }
  if (entry.kind === 'tool' && message.kind === 'step') {
    if (entry.status === message.status && entry.title === message.title) return null
    return { status: message.status, title: message.title }
  }
  if (entry.kind === 'tool' && message.kind === 'subtask') {
    const same =
      isDeepStrictEqual(entry.subtask, message.subtask) && entry.status === message.status
    return same ? null : subtaskFields(message)
  }
  return null
}
