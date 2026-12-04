// `kettu requests --watch`: interactive live approval watcher for same-account discovery requests.

import { normalizeDeviceName } from '@shared/remote/device'
import type { DiscoveryEnd, DiscoveryRequestEvent } from '@shared/remote/discovery'
import type { ControlClient } from './control'
import { deviceLine, type PairTerminal } from './pair'

const CLOSED_REASONS: Record<Exclude<DiscoveryEnd, 'added'>, string> = {
  rejected: 'turned down',
  cancelled: 'cancelled on the device',
  expired: 'expired',
  stopped: 'remote access stopped',
}

function formatVerificationCode(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`
}

/**
 * Watches live same-account pairing requests until `signal` aborts.
 * Resolves to 0 if at least one device was added, or 130 when stopped before adding any device.
 */
export function watchRequests(
  client: ControlClient,
  terminal: Pick<PairTerminal, 'write' | 'ask'>,
  signal: AbortSignal,
): Promise<number> {
  return new Promise((resolve, reject) => {
    let settled = false
    let prompting = false
    let activeId: number | null = null
    let addedCount = 0
    const seen = new Set<number>()
    const closed = new Set<number>()
    const approved = new Map<number, string>()

    const finish = (code: number, line?: string): void => {
      if (settled) return
      settled = true
      if (line) terminal.write(`${line}\n`)
      client.close()
      resolve(code)
    }

    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      client.close()
      reject(error)
    }

    const promptRequest = async (
      requestId: number,
      request: Extract<DiscoveryRequestEvent['request'], { state: 'confirm' }>,
    ): Promise<void> => {
      prompting = true
      activeId = requestId
      const { device, code, deviceConfirmed } = request
      terminal.write(
        `\n${device.name} (${deviceLine(device)}) asks to be added to this computer.\n` +
          `Verification code: ${formatVerificationCode(code)}\n` +
          (deviceConfirmed
            ? 'Its user already confirmed the code. Check that it matches before adding.\n'
            : 'Confirm that this code matches the one shown on the device before adding.\n') +
          (device.known ? 'This device was added before.\n' : '') +
          '\n',
      )
      try {
        const answer = await terminal.ask('Add this device? [y/N] ')
        if (settled) return
        if (answer === null) {
          finish(addedCount > 0 ? 0 : 1, '\nStopped watching.')
          return
        }
        if (closed.has(requestId)) {
          terminal.write('That request ended before it was answered.\n')
          return
        }
        if (!/^y(es)?$/i.test(answer.trim())) {
          const outcome = await client.call('requests.answer', {
            requestId,
            add: false,
            name: '',
          })
          if (outcome === 'gone') {
            terminal.write('The request was already answered or ended.\n')
          } else {
            terminal.write(`Turned down ${device.name}.\n`)
          }
          return
        }
        const typed = await terminal.ask('Name: ', device.name)
        if (settled) return
        if (typed === null) {
          finish(addedCount > 0 ? 0 : 1, '\nStopped watching.')
          return
        }
        if (closed.has(requestId)) {
          terminal.write('That request ended before it was answered.\n')
          return
        }
        const name = normalizeDeviceName(typed) ?? device.name
        // Record before sending `requests.answer` because the daemon may emit `closed` (`added`)
        // before the RPC response resolves when the device already confirmed the code.
        approved.set(requestId, name)
        const outcome = await client.call('requests.answer', { requestId, add: true, name })
        if (outcome === 'gone') {
          approved.delete(requestId)
          terminal.write('The request was already answered or ended.\n')
          return
        }
        if (settled || closed.has(requestId)) return
        terminal.write(
          deviceConfirmed
            ? `Adding ${name}…\n`
            : `Approved ${name}. Waiting for ${device.name} to confirm the code…\n`,
        )
      } finally {
        if (activeId === requestId) activeId = null
        prompting = false
      }
    }

    const handleEvent = (event: DiscoveryRequestEvent, alreadyAdded = false): void => {
      if (settled) return
      if (event.request.state === 'closed') {
        closed.add(event.requestId)
        const approvedName = approved.get(event.requestId)
        approved.delete(event.requestId)
        if (event.request.reason === 'added') {
          addedCount++
          const label = approvedName ?? 'The device'
          const via = event.request.answeredOn ? ` (approved on ${event.request.answeredOn})` : ''
          terminal.write(`Added ${label}; it can connect now.${via}\n`)
        } else if (approvedName || activeId === event.requestId) {
          const reason = CLOSED_REASONS[event.request.reason]
          const via = event.request.answeredOn ? ` on ${event.request.answeredOn}` : ''
          terminal.write(`Request ended (${reason}${via}).\n`)
        }
        return
      }
      if (alreadyAdded) {
        seen.add(event.requestId)
        approved.set(event.requestId, event.request.device.name)
        terminal.write(
          `Already approved ${event.request.device.name}; waiting for it to confirm the code…\n`,
        )
        return
      }
      if (seen.has(event.requestId) || prompting) return
      seen.add(event.requestId)
      void promptRequest(event.requestId, event.request).catch(fail)
    }

    signal.addEventListener(
      'abort',
      () => finish(addedCount > 0 ? 0 : 130, '\nStopped watching.'),
      {
        once: true,
      },
    )
    client.onClose(() => fail(new Error('The daemon closed the connection')))
    client.onEvent((event) => {
      if (event.type === 'discovery') handleEvent(event.event)
    })

    client
      .call('requests.subscribe', undefined)
      .then((pending) => {
        if (settled) return
        if (pending) {
          handleEvent(pending.event, pending.added)
        } else {
          terminal.write(
            'Waiting for pairing requests from devices on your Kettu account… Press Ctrl-C to stop.\n',
          )
        }
      })
      .catch(fail)
  })
}
