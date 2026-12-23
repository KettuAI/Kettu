// `kettu requests --watch`: interactive live approval watcher for same-account discovery requests.

import { normalizeDeviceName } from '@shared/remote/device'
import type { DiscoveryEnd, DiscoveryRequestEvent } from '@shared/remote/discovery'
import { callControl, ControlError, type ControlClient } from './control'
import { deviceLine, type PairTerminal } from './pair'
import { canConfirm } from './questions'
import { requestReport } from './report'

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
 * Watches live same-account pairing requests until `signal` aborts. Without a person at a terminal
 * it only shows them. Resolves to 0 if at least one device was added, or 130 when stopped before
 * adding any device.
 */
export function watchRequests(
  client: ControlClient,
  terminal: Pick<PairTerminal, 'write' | 'ask' | 'stdinIsTTY' | 'stdoutIsTTY'>,
  signal: AbortSignal,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const answerable = canConfirm(terminal)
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
      if (!answerable) {
        terminal.write(
          'To answer it, run `kettu requests --watch` yourself in a terminal on this computer.\n',
        )
        return
      }
      prompting = true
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

    const handleEvent = (
      event: DiscoveryRequestEvent,
      alreadyAdded = false,
      addedName?: string,
    ): void => {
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
        const name = addedName ?? event.request.device.name
        approved.set(event.requestId, name)
        terminal.write(`Already approved ${name}; waiting for it to confirm the code…\n`)
        return
      }
      if (seen.has(event.requestId) || prompting || event.request.approved) return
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
          handleEvent(pending.event, pending.added, pending.addedName)
        } else {
          terminal.write(
            'Waiting for pairing requests from devices on your Kettu account… Press Ctrl-C to stop.\n',
          )
        }
      })
      .catch(fail)
  })
}

export type RequestCommand =
  { kind: 'requests' } | { kind: 'requests-add'; name: string | null } | { kind: 'requests-reject' }

/**
 * Runs one-shot `kettu requests`, `kettu requests add [<name>]`, or `kettu requests reject`.
 * When the owner already approved the pending request, re-running `requests add <name>` updates
 * the device name before the device confirms the verification code.
 */
export async function runRequestCommand(
  socket: string,
  command: RequestCommand,
  write: (text: string) => void,
  now: () => number = Date.now,
): Promise<number> {
  const pending = await callControl(socket, 'requests.get', undefined)
  const request = pending?.event.request
  if (command.kind === 'requests' || !pending || request?.state !== 'confirm') {
    write(requestReport(pending, now()))
    return command.kind === 'requests' ? 0 : 1
  }
  const add = command.kind === 'requests-add'
  if (pending.added && (!add || command.name === null)) {
    write(requestReport(pending, now()))
    return 1
  }
  const name = add
    ? command.name !== null
      ? normalizeDeviceName(command.name)
      : request.device.name
    : ''
  if (name === null) {
    throw new ControlError('invalid_params', 'The name must not be empty')
  }
  const answer = await callControl(socket, 'requests.answer', {
    requestId: pending.event.requestId,
    add,
    name,
  })
  if (answer === 'gone') {
    throw new ControlError('not_found', 'The request was already answered, or it ended.')
  }
  write(
    add
      ? pending.added
        ? `Updated name to ${name}; waiting for ${request.device.name} to confirm the code.\n`
        : request.deviceConfirmed
          ? `Adding ${name}.\n`
          : `${name} is added once its user confirms the code.\n`
      : `Turned down ${request.device.name}.\n`,
  )
  return 0
}
