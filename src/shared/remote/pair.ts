// Pairing a device with a host, directly or through the relay, with the code from a link or a
// scan: the IKpsk1 handshake with the code's secret, then the owner's answer on the host. A
// pairing the owner accepts leaves its connection open, for the link to take as its first.

import { HandshakeDropped } from './device-channel'
import type { KeyPair } from './noise'
import { pairingCode, type PairingPayload } from './pairing'
import type { Hello, Welcome } from './protocol'
import { awaitWelcome, hello, openChannel, type Dial, type Later, type Opened } from './link'

export type PairFailure =
  | 'void'
  | 'rejected'
  | 'unreachable'
  | 'update_client'
  | 'update_host'
  /** The hosted client's: the code has no relay, the host's account is another, or it is away. */
  | 'relay_off'
  | 'wrong_account'
  | 'host_offline'
  /** The hosted client's: the code goes through a relay the computer's owner runs. */
  | 'own_relay'
  /** A relay's own page: the code does not go through this relay. */
  | 'other_relay'
  /** The host is signed in to another Kettu account than the one the hello named. */
  | 'other_account'

export type PairProgress =
  | { state: 'connecting' }
  /** The secret checked out; the owner is asked on the host. `code` is the 6-digit verification code. */
  | { state: 'waiting'; code?: string }
  | { state: 'failed'; reason: PairFailure }

export interface Paired {
  opened: Opened
  welcome: Welcome
  later: Later[]
}

export interface PairOptions {
  dial: Dial
  payload: PairingPayload
  key: KeyPair
  client: Hello['client']
  device: NonNullable<Hello['device']>
  /** The Kettu account the device is signed in to, which the host checks; none when absent. */
  account?: string | null
  /** Why a failed dial failed, when the dial can say; else it counts as unreachable. */
  dialFailure?(error: unknown): PairFailure | null
  /** Cancels an in-flight pairing attempt and closes its channel without reporting failure. */
  signal?: AbortSignal
}

/** Pairs, telling `progress` how it goes; resolves with the welcomed connection, or null. */
export async function pair(
  options: PairOptions,
  progress: (state: PairProgress) => void,
): Promise<Paired | null> {
  const { signal } = options
  if (signal?.aborted) return null
  progress({ state: 'connecting' })
  let opened: Opened
  try {
    opened = await openChannel(options.dial, {
      hostKey: options.payload.hostKey,
      key: options.key,
      psk: options.payload.secret,
      hello: hello(options.client, options.device, options.account),
      ...(signal ? { signal } : {}),
    })
  } catch (error) {
    if (signal?.aborted) return null
    // The host drops a handshake whose code it does not hold: expired, used, or another host's.
    progress({
      state: 'failed',
      reason:
        error instanceof HandshakeDropped
          ? 'void'
          : (options.dialFailure?.(error) ?? 'unreachable'),
    })
    return null
  }
  if (signal?.aborted) {
    opened.channel.close()
    return null
  }
  const code = await pairingCode(opened.channel.handshakeHash)
  if (signal?.aborted) {
    opened.channel.close()
    return null
  }
  progress({ state: 'waiting', code })
  const onAbort = (): void => opened.channel.close()
  signal?.addEventListener('abort', onAbort, { once: true })
  let answer: Awaited<ReturnType<typeof awaitWelcome>>
  try {
    answer = await awaitWelcome(opened, null)
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
  if (signal?.aborted) {
    opened.channel.close()
    return null
  }
  if ('welcome' in answer) return { opened, welcome: answer.welcome, later: answer.later }
  const reason = answer.closing
  progress({
    state: 'failed',
    reason:
      reason === 'rejected' ||
      reason === 'update_client' ||
      reason === 'update_host' ||
      reason === 'other_account'
        ? reason
        : 'void',
  })
  return null
}
