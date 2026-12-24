// The `content` capability as a type's viewer uses it: it reads and writes the content of the
// artifact it shows, and nothing else. Only the viewers of artifacts made from a type get it.

import type { ArtifactTypeName } from '../artifact-types'
import type { CapabilityTransport } from './capabilities'

export const CONTENT_CAPABILITY = 'content'

export const CONTENT_OPS = ['read', 'write'] as const
/** `write` with the window that saves; a host from before 0.1.103 has only `write`. */
export const CONTENT_WRITE_AS = 'writeAs'

/** Whether a page's message writes content, which goes through though its frame is going. */
export function isContentWrite(message: { kind?: unknown; cap?: unknown; op?: unknown }): boolean {
  const { kind, cap, op } = message
  return (
    kind === 'call' && cap === CONTENT_CAPABILITY && (op === 'write' || op === CONTENT_WRITE_AS)
  )
}

/** A version's content: its content file's text, with the version's files listed. */
export interface ContentRead {
  type: ArtifactTypeName
  format: number
  version: number
  /** The latest version; only it may be written from. */
  head: number
  entry: string
  text: string
  files: { path: string; size: number }[]
}

/** A picture a write adds: its path under images/ and its bytes in base64. */
export interface ContentFile {
  path: string
  data: string
}

export interface ContentNamespace {
  read(version: number): Promise<ContentRead>
  /**
   * A new version of the user's with the content file's text, from `baseVersion`, the latest;
   * `files` adds new pictures under images/, their bytes in base64, and `client` is the window
   * that saves, as it tells the host of its edits.
   */
  write(
    baseVersion: number,
    text: string,
    files?: readonly ContentFile[],
    client?: string | null,
  ): Promise<{ version: number }>
}

/** The namespace `kettu.use('content')` gives, with the operations the host offers; frozen. */
export function contentNamespace(
  ops: readonly string[],
  transport: CapabilityTransport,
): Readonly<ContentNamespace> | null {
  if (!CONTENT_OPS.every((op) => ops.includes(op))) return null
  return Object.freeze({
    read: (version: number) =>
      transport.call(CONTENT_CAPABILITY, 'read', { version }) as Promise<ContentRead>,
    write: (
      baseVersion: number,
      text: string,
      files?: readonly ContentFile[],
      client?: string | null,
    ) => {
      const named = !!client && ops.includes(CONTENT_WRITE_AS)
      return transport.call(CONTENT_CAPABILITY, named ? CONTENT_WRITE_AS : 'write', {
        baseVersion,
        text,
        ...(files?.length && { files }),
        ...(named && { client }),
      }) as Promise<{ version: number }>
    },
  })
}
