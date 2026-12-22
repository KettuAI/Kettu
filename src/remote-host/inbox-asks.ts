// The inbox offers that wait for the user, asked in the desktop app's windows through main.

import { randomUUID } from 'node:crypto'
import type { RemoteHostToMain } from '@shared/host-control'
import type { PairedDevice } from '@shared/remote/device'
import type { InboxOffer } from '@shared/remote/inbox'

export class InboxAsks {
  private readonly waiting = new Map<string, (receive: boolean) => void>()

  constructor(private readonly send: (message: RemoteHostToMain) => void) {}

  /** Asks the user about `offer`; an abort of `signal` withdraws the question, as a no. */
  confirm(offer: InboxOffer, device: PairedDevice, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false)
    const askId = randomUUID()
    return new Promise((resolve) => {
      const withdraw = (): void => {
        this.waiting.delete(askId)
        this.send({ type: 'remote-host:inbox-ask-closed', askId })
        resolve(false)
      }
      this.waiting.set(askId, (receive) => {
        this.waiting.delete(askId)
        signal.removeEventListener('abort', withdraw)
        resolve(receive)
      })
      signal.addEventListener('abort', withdraw, { once: true })
      this.send({
        type: 'remote-host:inbox-ask',
        ask: {
          askId,
          filename: offer.filename,
          sizeBytes: offer.sizeBytes,
          deviceName: device.name || device.id,
        },
      })
    })
  }

  /** The user's answer; one that comes after the question was withdrawn does nothing. */
  answer(askId: string, receive: boolean): void {
    this.waiting.get(askId)?.(receive)
  }
}
