// Retry under a turn whose reply was empty: its message goes once more as it was. The host sends it
// from the thread, since a client cannot name the attachments of a message that already went.

import { emptyReplyRetry } from '@shared/empty-reply'
import type { FromDevice, UserContent } from '@shared/thread'
import { notFound } from '../errors'
import type { Sends } from '../sends'
import { canSend } from './agent-tasks'
import type { Live } from './live'
import { busyError } from './notices'
import { asWritten } from './plugin-messages'

export interface EmptyRetryHost {
  readonly sends: Sends
  revive(sessionId: string): Promise<Live>
  queue(
    sessionId: string,
    content: UserContent[],
    portId?: string,
    device?: FromDevice,
    language?: string,
  ): Promise<unknown>
}

export interface EmptyRetryParams {
  sessionId: string
  /** The `turn_end` entry of the empty reply. */
  entryId: string
  language?: string
  requestId?: string
}

export class EmptyRetry {
  /** The sessions whose message is on its way, which their status does not say yet. */
  private readonly sending = new Set<string>()

  constructor(private readonly host: EmptyRetryHost) {}

  /** Never waits behind another turn: the reply is no longer the latest then. */
  async retry(params: EmptyRetryParams, portId?: string, device?: FromDevice): Promise<void> {
    const { sessionId, entryId, language, requestId } = params
    await this.host.sends.onceVoid(sessionId, requestId, async () => {
      if (this.sending.has(sessionId)) throw busyError('running')
      this.sending.add(sessionId)
      try {
        const { thread } = await this.host.revive(sessionId)
        const { status } = thread.session
        if (!canSend(status)) throw busyError(status)
        const prompt = emptyReplyRetry(thread, entryId)
        if (!prompt) throw notFound('The latest turn did not end with this empty reply')
        // Plugins that changed it get the user's own words again, as they did the first time.
        const content = prompt.rewritten
          ? asWritten(prompt.content, prompt.rewritten)
          : prompt.content
        await this.host.queue(sessionId, content, portId, device, language)
      } finally {
        this.sending.delete(sessionId)
      }
    })
  }
}
