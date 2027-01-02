import { ATTACHMENT_BYTES, ATTACHMENT_LIMIT, PROMPT_BYTES, promptShare } from '@shared/attachments'
import type { HostBridgeAnswer, HostBridgeCall } from '@shared/host-dispatch'
import type { Platform } from '@shared/platform'
import type { Attachment, UserContent } from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import { HostError } from '../errors'
import { attachmentMimeType, type Attachments, toArrayBuffer } from '../attachments'
import { findLocalFile, readLocalFile, type FilePlace } from '../bots/channels/local-files'
import { invalid, notAllowed, SessionToolError, skipRemoteCleanup } from './errors'
import { text, type Args } from './args'
import type { SessionToolsDeps } from './types'

export interface PendingAttachments {
  ids(): Promise<string[]>
  message(hostId?: string | null): Promise<UserContent[]>
  adopt(): void
}

export async function withAttachments<T>(
  deps: SessionToolsDeps,
  caller: Caller,
  args: Args,
  field: 'prompt' | 'text',
  run: (caller: Caller, args: Args, batch?: PendingAttachments) => Promise<T>,
): Promise<T> {
  if (deps.looksOnly?.(caller.sessionId))
    throw notAllowed('A read-only side chat cannot dispatch or send messages.')
  const paths = args.attachments
  if (paths == null || (Array.isArray(paths) && !paths.length)) return run(caller, args)
  if (!Array.isArray(paths) || paths.length > ATTACHMENT_LIMIT) {
    throw invalid(`attachments must be an array of at most ${ATTACHMENT_LIMIT} file paths.`)
  }
  if (paths.some((path) => typeof path !== 'string' || !path.trim() || path.includes('\0'))) {
    throw invalid('Expected a file path.')
  }
  const files = deps.toolFiles
  if (!files) throw notAllowed('Attachments are unavailable.')
  if (caller.external || caller.subagent) throw notAllowed('Only a session can attach files.')
  const body = text(args, field)
  // Defer reading until the target and the caller's authority have been checked.
  let staged: string[] | undefined
  const ids = async () => (staged ??= await files.stage(caller, paths, body))
  let remote: string | null = null
  const uploaded: string[] = []
  let prepared = false
  let adopted = false
  try {
    return await run(caller, args, {
      ids,
      async message(hostId) {
        remote = hostId ?? null
        const content = await files.message(
          body,
          await ids(),
          remote,
          remote ? uploaded : undefined,
        )
        prepared = true
        return content
      },
      adopt() {
        adopted = true
      },
    })
  } catch (error) {
    if (remote && prepared && skipRemoteCleanup(error)) adopted = true
    throw error
  } finally {
    if (staged && (!adopted || remote)) await files.store.release(staged)
    if (!adopted && remote) await files.releaseCopies(uploaded, remote)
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
    if (!ids?.length) return
    delete request.attachmentIds
    await this.store.release(ids)
  }

  async releaseCopies(ids: string[], hostId: string | null): Promise<void> {
    if (!ids.length) return
    if (!hostId) return this.store.release(ids)
    void this.bridge({ kind: 'remove_attachments', hostId, ids }).catch(() => {})
  }

  // Snapshot bytes, never a path that could point elsewhere when a queued message runs.
  async stage(caller: Caller, paths: string[], text: string): Promise<string[]> {
    const place = !caller.external && !caller.subagent && this.place(caller.sessionId)
    if (!place) throw notAllowed('Only a session with a working folder can attach files.')
    const ids: string[] = []
    let size = Buffer.byteLength(text)
    try {
      for (const path of paths) {
        const file = await findLocalFile(path, place, this.platform, ATTACHMENT_BYTES).catch(
          (error: Error) => {
            throw invalid(error.message)
          },
        )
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
      if (error instanceof SessionToolError) throw error
      if (error instanceof HostError && error.code === 'invalid_params') {
        throw invalid(error.message)
      }
      throw new SessionToolError('failed', `attachments: ${(error as Error).message}`)
    }
  }

  async message(
    text: string,
    ids: string[],
    hostId?: string | null,
    copies?: string[],
  ): Promise<UserContent[]> {
    try {
      return await this.prepareMessage(text, ids, hostId, copies)
    } catch (error) {
      if (error instanceof SessionToolError) throw error
      const missing = error instanceof HostError && error.code === 'not_found'
      throw new SessionToolError(
        missing ? 'invalid' : 'failed',
        `attachments: ${(error as Error).message}`,
      )
    }
  }

  private async prepareMessage(
    text: string,
    ids: string[],
    hostId?: string | null,
    copies?: string[],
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
          if (retry && copies) copies.length = 0
          throw new SessionToolError(
            retry ? 'unavailable' : reply.code === 'invalid' ? 'invalid' : 'failed',
            `Could not upload "${name}": ${reply.message}`,
          )
        }
        attachment = reply.data as Attachment
        if (typeof attachment?.id !== 'string' || !attachment.id.trim()) {
          throw new SessionToolError('failed', `Missing attachment id for "${name}".`)
        }
      } else if (copies) {
        // The session consumes its records on send. Keep the Bot request's originals for retry.
        const source = { name: attachment.name, ...(await this.store.read(id)) }
        attachment = await this.store.add(source, null)
      }
      copies?.push(attachment.id)
      content.push({ type: 'ref', ref: { kind: 'attachment', attachment } })
    }
    return content
  }
}
