import { ATTACHMENT_BYTES, ATTACHMENT_LIMIT, PROMPT_BYTES, promptShare } from '@shared/attachments'
import type { HostBridgeAnswer, HostBridgeCall } from '@shared/host-dispatch'
import type { Platform } from '@shared/platform'
import type { Attachment, UserContent } from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import { attachmentMimeType, type Attachments, toArrayBuffer } from '../attachments'
import { findLocalFile, readLocalFile, type FilePlace } from '../bots/channels/local-files'
import { invalid, notAllowed, SessionToolError } from './errors'
import { text, type Args } from './args'

export async function withAttachments<T>(
  files: SessionToolFiles | undefined,
  caller: Caller,
  args: Args,
  run: (caller: Caller, args: Args, ids?: string[]) => Promise<T>,
): Promise<T> {
  const paths = args.attachments
  if (paths === undefined || (Array.isArray(paths) && !paths.length)) return run(caller, args)
  if (!files) throw notAllowed('Attachments are unavailable.')
  const ids = await files.stage(caller, paths, text(args, 'prompt' in args ? 'prompt' : 'text'))
  try {
    return await run(caller, args, ids)
  } catch (error) {
    await files.store.release(ids)
    throw error
  }
}

export class SessionToolFiles {
  constructor(
    readonly store: Attachments,
    private readonly platform: Platform,
    private readonly place: (id: string) => FilePlace | null,
    private readonly bridge: (call: HostBridgeCall) => Promise<HostBridgeAnswer>,
  ) {}

  // Cancelled and expired work can still be retried until it is replaced or removed.
  async releaseStaged(request: { attachmentIds?: string[] }): Promise<void> {
    const ids = request.attachmentIds
    if (!ids) return
    delete request.attachmentIds
    await this.store.release(ids)
  }

  // Snapshot bytes, never a path that could point elsewhere when a queued message runs.
  async stage(caller: Caller, paths: unknown, text: string): Promise<string[]> {
    if (!Array.isArray(paths) || paths.length > ATTACHMENT_LIMIT) {
      throw invalid(`attachments must be an array of at most ${ATTACHMENT_LIMIT} file paths.`)
    }
    const place = !caller.external && !caller.subagent && this.place(caller.sessionId)
    if (!place) throw notAllowed('Only a session with a working folder can attach files.')
    const ids: string[] = []
    let size = Buffer.byteLength(text)
    try {
      for (const path of paths) {
        if (typeof path !== 'string') throw invalid('Expected a file path.')
        const file = await findLocalFile(path, place, this.platform, ATTACHMENT_BYTES)
        const data = await readLocalFile(file, place, this.platform, ATTACHMENT_BYTES)
        if (!data) throw invalid(`Cannot read "${file.name}".`)
        const mimeType = attachmentMimeType(file.name, file.mimeType)
        const attachment = await this.store.add(
          { name: file.name, mimeType, bytes: toArrayBuffer(data) },
          null,
        )
        ids.push(attachment.id)
        size += promptShare(attachment)
        if (size > PROMPT_BYTES) throw invalid('The prompt with attachments is too large.')
      }
      return ids
    } catch (error) {
      await this.store.release(ids)
      throw invalid(`attachments: ${(error as Error).message}`)
    }
  }

  async message(
    text: string,
    ids: string[],
    hostId?: string | null,
    localCopies?: string[],
  ): Promise<UserContent[]> {
    const content: UserContent[] = [{ type: 'text', text }]
    for (const id of ids) {
      let attachment = this.store.view(id)
      if (hostId) {
        const { name } = attachment
        const { bytes, mimeType } = await this.store.read(id)
        const source = { name, mimeType, dataBase64: Buffer.from(bytes).toString('base64') }
        const reply = await this.bridge({ kind: 'upload_attachment', hostId, source })
        if (!reply.ok) {
          const retry = reply.code === 'offline' || reply.remoteCode === 'timeout'
          throw new SessionToolError(
            retry ? 'unavailable' : 'invalid',
            `Could not upload "${name}": ${reply.message}`,
          )
        }
        attachment = reply.data as Attachment
        if (!attachment?.id) throw invalid(`Missing attachment id for "${name}".`)
      } else if (localCopies) {
        // The session consumes its records on send. Keep the Bot request's originals for retry.
        const source = { name: attachment.name, ...(await this.store.read(id)) }
        attachment = await this.store.add(source, null)
        localCopies.push(attachment.id)
      }
      content.push({ type: 'ref', ref: { kind: 'attachment', attachment } })
    }
    return content
  }
}
