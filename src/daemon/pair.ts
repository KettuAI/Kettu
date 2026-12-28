// `kettu pair`: unified pairing command in the terminal. Shows a QR code and a copyable link (with
// browser links when available), and an 8-character code when asked to, while also listening for live
// same-account discovery requests so a phone tapping Connect under the account can be approved in
// the same terminal.

import type { DirectStatus } from '@shared/host-control'
import { platformName } from '@shared/platform'
import { normalizeDeviceName } from '@shared/remote/device'
import type { DiscoveryEnd, DiscoveryRequestEvent } from '@shared/remote/discovery'
import {
  browserPairingLink,
  hostedPairingLink,
  ownRelayPairingLink,
  parsePairingLink,
  type PairingDevice,
  type PairingEnd,
  type PairingPayload,
  type PairingState,
} from '@shared/remote/pairing'
import type { ControlClient } from './control'
import { pairSshUser } from './paths'
import { terminalQr } from './qr'
import { canConfirm, type ConfirmTerminal } from './questions'

export { terminalQr }

export interface PairTerminal extends ConfirmTerminal {
  write(text: string): void
  /**
   * Asks a question with `initial` already typed, for the owner to edit; null once input ends or
   * `signal` aborts.
   */
  ask(question: string, initial?: string, signal?: AbortSignal): Promise<string | null>
}

const ENDS: Record<PairingEnd, string> = {
  expired: 'The code expired: no device used it within 5 minutes. Run kettu pair for a new one.',
  attempts:
    'A device used a wrong code 5 times, so the code is void. Show the next one only to your own device.',
  rejected: 'You rejected the device, so the code is void.',
  closed: 'The code was closed.',
  replaced: 'Another pairing code replaced this one.',
  stopped: 'Remote access stopped, and the code with it.',
}

const DISCOVERY_ENDS: Record<Exclude<DiscoveryEnd, 'added'>, string> = {
  rejected: 'turned down',
  cancelled: 'cancelled on the device',
  expired: 'expired',
  stopped: 'remote access stopped',
}

/** Where a browser on the owner's own computer reaches this one through an SSH forward. */
export interface SshForward {
  /** The direct port, forwarded to the same port on the owner's computer. */
  port: number
  /** Where this computer reaches its own port: `localhost`, or an address it listens on. */
  host: string
  /** What the owner types after `ssh`, such as lin@192.168.1.8. */
  target: string
}

export interface PairOptions {
  now?: () => number
  ssh?: SshForward | null
  /** The owner's own relay when it serves the web client, which a browser pairs on. */
  ownRelayWeb?: string | null
  /** Whether the cleartext LAN HTTP web client is enabled on the direct port. */
  directWeb?: boolean
  /** Omit the terminal QR code (`kettu pair --link` or `--no-qr`). */
  noQr?: boolean
  /** 仅对本次一次性配对生效：跳过终端交互确认与命名询问，使用设备默认名称自动添加（`kettu pair -y` / `--yes`）。 */
  yes?: boolean
  /** Warning shown before pairing instructions when no relay is configured or signed in. */
  relayWarning?: string | null
  /** Also subscribe to live same-account discovery requests so Connect taps can be approved here. */
  watchDiscovery?: boolean
  /** Whether this computer is currently reachable through the Kettu account discovery list. */
  discoverable?: boolean
  /** Say that `--code` makes an 8-character code, when this run was not asked for one. */
  shortCodeOffered?: boolean
  /**
   * Mints an 8-character short code, which hands the pairing link to the account service; given
   * only when the owner asked for one.
   */
  createShortCode?: (link: string, expiresAt: number) => Promise<string | null>
  /** Best-effort helper to revoke the minted 8-character short code when pairing ends. */
  revokeShortCode?: (code: string) => Promise<void>
}

const KINDS: Record<string, string> = {
  ios: 'iOS app',
  android: 'Android app',
  harmonyos: 'HarmonyOS app',
  desktop: 'Desktop app',
  web: 'Web',
}

const REVOKE_WAIT_MS = 1_500

/** "4:05" */
function timeLeft(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/**
 * Where on this computer an SSH forward finds the direct port: `localhost` while it is open on
 * every address, else one it is open on, as `ssh -L` takes it.
 */
export function forwardHost({ on }: Extract<DirectStatus, { state: 'listening' }>): string {
  if (!on) return 'localhost'
  const host =
    on.find((address) => address.startsWith('127.') || address === '::1') ??
    on.find((address) => !address.includes(':')) ??
    on[0]
  if (host === undefined) return 'localhost'
  return host.includes(':') ? `[${host}]` : host
}

/**
 * How the owner reaches this computer over SSH: the address their session came in on when the
 * command runs in one, else this computer's name.
 */
export function sshTarget(
  env: Record<string, string | undefined>,
  user: string,
  name: string,
): string {
  // SSH_CONNECTION is "client-ip client-port server-ip server-port".
  const server = env.SSH_CONNECTION?.trim().split(/\s+/)[2]
  return `${user}@${server || name}`
}

/**
 * Builds the SSH forward hint for `kettu pair`, or null when direct web is off, the direct port is
 * not listening, or no username is available (e.g. arbitrary container UID without `/etc/passwd`).
 */
export function pairSshForward(
  env: NodeJS.ProcessEnv,
  status: DirectStatus | null | undefined,
  directWeb: boolean,
  hostName: string,
  readUserInfo?: () => { username: string },
): SshForward | null {
  if (!directWeb || status?.state !== 'listening') return null
  const user = pairSshUser(env, readUserInfo)
  if (!user) return null
  return {
    port: status.port,
    host: forwardHost(status),
    target: sshTarget(env, user, hostName),
  }
}

/**
 * The browser links: the hosted HTTPS web client when an official relay is active, the owner's own
 * relay when it serves the web client, then cleartext LAN HTTP links and the SSH forward only when
 * `directWeb` is explicitly enabled.
 */
export function browserText(
  payload: PairingPayload,
  ssh: SshForward | null,
  ownRelayWeb: string | null = null,
  directWeb = false,
): string {
  const hasOfficial = payload.relay?.urls.some((url) => url !== ownRelayWeb) ?? false
  const hostedLink = hasOfficial ? hostedPairingLink(payload) : null
  const relayLink = ownRelayWeb && payload.relay ? ownRelayPairingLink(payload, ownRelayWeb) : null
  let text = ''
  if (hostedLink) {
    text +=
      'Or open this link in a browser on any network (HTTPS, signed in to your Kettu account):\n\n' +
      `  ${hostedLink}\n\n`
  }
  if (relayLink) {
    text +=
      'Or open this link in a browser on any network; your relay serves the web client:\n\n' +
      `  ${relayLink}\n\n`
  }
  if (directWeb) {
    const links = payload.addresses.flatMap((address) => browserPairingLink(address, payload) ?? [])
    if (links.length > 0) {
      text +=
        'Or open one of these links in a browser on a device on the same network or VPN:\n\n' +
        links.map((link) => `  ${link}\n`).join('') +
        '\n'
    }
    if (ssh) {
      const local = browserPairingLink({ host: 'localhost', port: ssh.port }, payload)
      text +=
        'Over SSH, run this on your own computer, then open the link below in its browser:\n\n' +
        `  ssh -L ${ssh.port}:${ssh.host}:${ssh.port} ${ssh.target}\n  ${local}\n\n`
    }
  } else if (!hostedLink && !relayLink) {
    text +=
      'Browser pairing over cleartext LAN HTTP is off by default. Enable a relay for HTTPS\n' +
      'browser access, or run `kettu direct web on` on a trusted private network or VPN.\n\n'
  }
  return text
}

export function deviceLine(device: PairingDevice): string {
  return [KINDS[device.kind] ?? device.kind, device.model, platformName(device.platform)]
    .filter(Boolean)
    .join(' · ')
}

/** 拼装用于终端展示与自动确认日志的设备识别信息（名称 + 类型/型号/平台）。 */
function formatDeviceLabel(device: PairingDevice, displayName = device.name): string {
  const info = deviceLine(device)
  return info ? `${displayName} (${info})` : displayName
}

/** 将 6 位核对码格式化为 `123 456` 以便在日志或终端中快速核对。 */
function formatVerificationCode(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`
}

function revokeWithCap(
  revokeShortCode: ((code: string) => Promise<void>) | undefined,
  code: string | null,
): Promise<void> {
  if (!revokeShortCode || !code) return Promise.resolve()
  return Promise.race([
    revokeShortCode(code).catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, REVOKE_WAIT_MS)),
  ])
}

/**
 * Opens a code on `client` and talks the owner through it. Resolves with the exit code: 0 once a
 * device is added, 1 when the code ends without one or no person is there to confirm it, 130 when
 * `signal` aborts.
 */
export function pairDevice(
  client: ControlClient,
  terminal: PairTerminal,
  signal: AbortSignal,
  {
    now = Date.now,
    ssh = null,
    ownRelayWeb = null,
    directWeb = false,
    noQr = false,
    yes = false,
    relayWarning = null,
    watchDiscovery = false,
    discoverable = false,
    shortCodeOffered = false,
    createShortCode,
    revokeShortCode,
  }: PairOptions = {},
): Promise<number> {
  // Checked before the code opens, so no pairing is left waiting for an answer.
  if (!yes && !canConfirm(terminal)) {
    client.close()
    terminal.error(
      'Adding a device needs a person to confirm it. Run `kettu pair` yourself in a terminal on this computer, ' +
        'or add the device from the Kettu app in Settings > Remote control > Add device.',
    )
    return Promise.resolve(1)
  }
  return new Promise((resolve, reject) => {
    let codeId: number | null = null
    let ticker: ReturnType<typeof setInterval> | null = null
    let counting = false
    let settled = false
    let shortCode: string | null = null
    let shortCodeAsked = false
    let waitingExpiresAt: number | null = null
    let waitingGeneration = 0
    let waitingShown = false
    let activePrompt: 'none' | 'link' | 'discovery' = 'none'
    let linkPrompt: AbortController | null = null
    let activeDiscoveryId: number | null = null
    let approvedDiscovery: { requestId: number; name: string } | null = null
    const seenDiscovery = new Set<number>()
    const closedDiscovery = new Set<number>()

    const cancelLinkPrompt = (): boolean => {
      const active = linkPrompt
      linkPrompt = null
      if (activePrompt === 'link') activePrompt = 'none'
      if (!active) return false
      active.abort()
      return true
    }

    const askForPrompt = (
      question: string,
      initial: string | undefined,
      promptSignal: AbortSignal,
    ): Promise<string | null> => {
      if (promptSignal.aborted) return Promise.resolve(null)
      return new Promise<string | null>((resolve, reject) => {
        const onAbort = (): void => resolve(null)
        promptSignal.addEventListener('abort', onAbort, { once: true })
        terminal.ask(question, initial, promptSignal).then(
          (value) => {
            promptSignal.removeEventListener('abort', onAbort)
            resolve(value)
          },
          (error: unknown) => {
            promptSignal.removeEventListener('abort', onAbort)
            reject(error)
          },
        )
      })
    }

    const stopCounting = (): void => {
      if (ticker) clearInterval(ticker)
      ticker = null
      if (counting) terminal.write('\r\x1b[2K')
      counting = false
    }

    const startCountdown = (expiresAt: number): void => {
      stopCounting()
      const line = (): string =>
        `Waiting for a device… the code expires in ${timeLeft(expiresAt - now())}.`
      // Only a terminal counts the time left down in place.
      if (!terminal.stdoutIsTTY) {
        terminal.write(`${line()}\n`)
        return
      }
      counting = true
      terminal.write(line())
      ticker = setInterval(() => terminal.write(`\r\x1b[2K${line()}`), 1000)
    }

    const finish = (code: number, line: string): void => {
      if (settled) return
      settled = true
      waitingGeneration++
      cancelLinkPrompt()
      stopCounting()
      terminal.write(`${line}\n`)
      client.close()
      const toRevoke = shortCode
      shortCode = null
      void revokeWithCap(revokeShortCode, toRevoke).finally(() => resolve(code))
    }

    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      waitingGeneration++
      cancelLinkPrompt()
      stopCounting()
      client.close()
      const toRevoke = shortCode
      shortCode = null
      void revokeWithCap(revokeShortCode, toRevoke).finally(() => reject(error))
    }

    const renderWaiting = (
      pairing: Extract<PairingState, { state: 'waiting' }>,
      mintedShortCode: string | null,
    ): void => {
      const payload = parsePairingLink(pairing.link)
      const shortCodeBlock = mintedShortCode
        ? 'Short pairing code (enter in Kettu on iPhone, iPad, Android, HarmonyOS, or Desktop):\n\n' +
          `  ${mintedShortCode}\n\n`
        : ''
      const appBlock = noQr
        ? mintedShortCode
          ? `Or paste this pairing link in Kettu:\n\n  ${pairing.link}\n\n`
          : `Paste this pairing link in Kettu on your phone or another computer (Settings › Remote control › Add computer…):\n\n  ${pairing.link}\n\n`
        : `${terminalQr(pairing.link)}\n\n` +
          shortCodeBlock +
          (mintedShortCode
            ? 'Scan the QR code with Kettu on iPhone, iPad, Android, or HarmonyOS, enter the short code\n' +
              `above, or paste this pairing link:\n\n  ${pairing.link}\n\n`
            : 'Scan it with Kettu on iPhone, iPad, Android, or HarmonyOS. Or paste this link in the app\n' +
              `or another computer's Settings › Remote control › Add computer…:\n\n  ${pairing.link}\n\n`)
      const linkBlock =
        'What follows # in a link is only read on the phone, never sent to the website.\n' +
        (mintedShortCode
          ? 'For the short code, the Kettu account service keeps the link for a while.\n\n'
          : shortCodeAsked
            ? 'No 8-character code could be made; use the link instead.\n\n'
            : shortCodeOffered
              ? 'For an 8-character code to type instead, run kettu pair --code, which hands the link to\n' +
                'the Kettu account service for a while.\n\n'
              : '\n')
      const discoveryBlock =
        watchDiscovery && discoverable
          ? yes
            ? 'If your phone is signed in to the same Kettu account, you can also tap Connect there —\n' +
              'this terminal will automatically approve it because --yes is set.\n\n'
            : 'If your phone is signed in to the same Kettu account, you can also tap Connect there —\n' +
              'this terminal will show the 6-digit code and let you approve it here.\n\n'
          : ''
      const autoApproveBlock = yes
        ? 'Auto-approve is on (--yes): the device that uses this code will be added automatically\n' +
          'with its default name. Share the code only with your own device.\n\n'
        : ''
      terminal.write(
        (relayWarning ? `${relayWarning.trimEnd()}\n\n` : '') +
          (noQr ? shortCodeBlock : '') +
          appBlock +
          linkBlock +
          (payload ? browserText(payload, ssh, ownRelayWeb, directWeb) : '') +
          (payload?.relay
            ? 'It adds one device, which reaches this computer through the relay, or directly on the\n' +
              'same network, the same VPN or at an address of your own.\n\n'
            : 'It adds one device, which must reach this computer directly: on the same network, the\n' +
              'same VPN, or at an address of your own.\n\n') +
          discoveryBlock +
          autoApproveBlock,
      )
      waitingShown = true
      waitingExpiresAt = pairing.expiresAt
      startCountdown(pairing.expiresAt)
    }

    const waiting = (pairing: Extract<PairingState, { state: 'waiting' }>): void => {
      const generation = ++waitingGeneration
      const cancelled = cancelLinkPrompt()
      if (waitingShown) {
        if (cancelled) terminal.write('\nThe device disconnected before it was added.\n')
        waitingExpiresAt = pairing.expiresAt
        if (activePrompt === 'none') startCountdown(pairing.expiresAt)
        return
      }
      if (!createShortCode || shortCodeAsked) {
        if (cancelled) terminal.write('\nThe device disconnected before it was added.\n\n')
        renderWaiting(pairing, shortCode)
        return
      }
      shortCodeAsked = true
      void createShortCode(pairing.link, pairing.expiresAt)
        .catch(() => null)
        .then((minted) => {
          if (settled) {
            if (minted) void revokeShortCode?.(minted).catch(() => undefined)
            return
          }
          shortCode = minted
          if (generation !== waitingGeneration || activePrompt !== 'none' || waitingShown) return
          renderWaiting(pairing, minted)
        })
    }

    const confirm = async (
      device: PairingDevice,
      verificationCode?: string,
      attempt?: string,
    ): Promise<void> => {
      const replaced = cancelLinkPrompt()
      const prompt = new AbortController()
      waitingGeneration++
      activePrompt = 'link'
      linkPrompt = prompt
      stopCounting()
      try {
        const defaultName = normalizeDeviceName(device.name) ?? device.name
        const label = formatDeviceLabel(device, defaultName)
        const formattedCode = verificationCode ? formatVerificationCode(verificationCode) : null
        const answerParams = (add: boolean, name: string) => ({
          codeId: codeId!,
          add,
          name,
          ...(attempt !== undefined ? { attempt } : {}),
        })
        if (replaced) {
          terminal.write('\nThe previous device disconnected; a new device used the code.\n')
        }
        if (yes) {
          // 显式指定 -y / --yes 时跳过终端询问，直接以规范化默认名称确认本次配对并输出审计日志。
          terminal.write(
            `\n${label} used the code.\n` +
              (formattedCode ? `Verification code: ${formattedCode}\n` : '') +
              `Auto-approving ${defaultName} (--yes).\n`,
          )
          if (settled || prompt.signal.aborted) return
          await client.call('pair.answer', answerParams(true, defaultName))
          return
        }
        const codeBlock = formattedCode
          ? `Verification code: ${formattedCode}\n` +
            'Confirm that this code matches the one shown on the device before adding it.\n'
          : ''
        terminal.write(
          `\n${label} used the code.\n` +
            codeBlock +
            'Add it only if it is the device you just scanned with; one that merely saw the code\n' +
            'cannot connect unless you add it here. Rejecting voids the code.\n\n',
        )
        const add = await askForPrompt('Add this device? [y/N] ', undefined, prompt.signal)
        if (settled || prompt.signal.aborted) return
        if (add === null) {
          return finish(1, '\nNo answer; the code is void.')
        }
        if (!/^y(es)?$/i.test(add.trim())) {
          await client.call('pair.answer', answerParams(false, ''))
          return
        }
        const typed = await askForPrompt('Name: ', device.name, prompt.signal)
        if (settled || prompt.signal.aborted) return
        if (typed === null) {
          return finish(1, '\nNo answer; the code is void.')
        }
        const name = normalizeDeviceName(typed) ?? device.name
        await client.call('pair.answer', answerParams(true, name))
      } finally {
        if (linkPrompt === prompt) {
          linkPrompt = null
          if (!settled && activePrompt === 'link') activePrompt = 'none'
        }
      }
    }

    const confirmDiscovery = async (
      requestId: number,
      request: Extract<DiscoveryRequestEvent['request'], { state: 'confirm' }>,
    ): Promise<void> => {
      waitingGeneration++
      activePrompt = 'discovery'
      activeDiscoveryId = requestId
      stopCounting()
      const { device, code, deviceConfirmed } = request
      const defaultName = normalizeDeviceName(device.name) ?? device.name
      const label = formatDeviceLabel(device, defaultName)
      const formattedCode = formatVerificationCode(code)
      try {
        let name: string
        if (yes) {
          // 显式指定 -y / --yes 时跳过终端询问，采用规范化默认名称自动批准同账号发现请求。
          name = defaultName
          terminal.write(
            `\n${label} on your Kettu account asks to be added.\n` +
              `Verification code: ${formattedCode}\n` +
              `Auto-approving ${name} (--yes).\n`,
          )
          if (settled || closedDiscovery.has(requestId)) return
        } else {
          terminal.write(
            `\n${label} on your Kettu account asks to be added.\n` +
              `Verification code: ${formattedCode}\n` +
              (deviceConfirmed
                ? 'Its user already confirmed the code. Check that it matches before adding.\n\n'
                : 'Confirm that this code matches the one shown on the device before adding.\n\n'),
          )
          const add = await terminal.ask('Add this device? [y/N] ')
          if (settled) return
          if (add === null) {
            return finish(1, '\nNo answer; stopped.')
          }
          if (closedDiscovery.has(requestId)) {
            terminal.write('That request ended before it was answered.\n')
            return
          }
          if (!/^y(es)?$/i.test(add.trim())) {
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
            return finish(1, '\nNo answer; stopped.')
          }
          if (closedDiscovery.has(requestId)) {
            terminal.write('That request ended before it was answered.\n')
            return
          }
          name = normalizeDeviceName(typed) ?? device.name
        }
        // 在发送 `requests.answer` 前记录已批准请求，防止对端已确认时 daemon 在 RPC 返回前先推 `closed(added)`。
        approvedDiscovery = { requestId, name }
        const outcome = await client.call('requests.answer', { requestId, add: true, name })
        if (outcome === 'gone') {
          if (approvedDiscovery?.requestId === requestId) approvedDiscovery = null
          terminal.write('The request was already answered or ended.\n')
          return
        }
        if (settled || closedDiscovery.has(requestId)) return
        terminal.write(
          deviceConfirmed
            ? `Adding ${name}…\n`
            : `Approved ${name}. Waiting for ${device.name} to confirm the code…\n`,
        )
      } finally {
        if (activeDiscoveryId === requestId) activeDiscoveryId = null
        if (!settled && activePrompt === 'discovery') {
          activePrompt = 'none'
          if (!approvedDiscovery && waitingExpiresAt !== null) startCountdown(waitingExpiresAt)
        }
      }
    }

    const handleDiscovery = (
      event: DiscoveryRequestEvent,
      alreadyAdded = false,
      addedName?: string,
    ): void => {
      if (settled) return
      if (event.request.state === 'closed') {
        closedDiscovery.add(event.requestId)
        if (approvedDiscovery?.requestId === event.requestId) {
          const name = approvedDiscovery.name
          approvedDiscovery = null
          if (event.request.reason === 'added') {
            finish(0, `Added ${name}; it can connect now.`)
            return
          }
          const reason = DISCOVERY_ENDS[event.request.reason]
          terminal.write(`The account request ended (${reason}).\n`)
          if (waitingExpiresAt !== null && activePrompt === 'none') {
            startCountdown(waitingExpiresAt)
          }
        }
        return
      }
      if (alreadyAdded) {
        seenDiscovery.add(event.requestId)
        approvedDiscovery = {
          requestId: event.requestId,
          name: addedName ?? event.request.device.name,
        }
        return
      }
      if (activePrompt !== 'none' || seenDiscovery.has(event.requestId)) return
      if (event.request.approved) return
      seenDiscovery.add(event.requestId)
      void confirmDiscovery(event.requestId, event.request).catch(fail)
    }

    const show = (pairing: PairingState): void => {
      switch (pairing.state) {
        case 'waiting':
          return waiting(pairing)
        case 'confirm':
          return void confirm(pairing.device, pairing.code, pairing.attempt).catch(fail)
        case 'added':
          return finish(0, `Added ${pairing.device.name}; it can connect now.`)
        case 'void':
          return finish(1, ENDS[pairing.reason])
      }
    }

    signal.addEventListener('abort', () => finish(130, '\nStopped; the code is void.'), {
      once: true,
    })
    client.onClose(() => fail(new Error('The daemon closed the connection')))
    client.onEvent((event) => {
      if (settled) return
      if (event.type === 'discovery') {
        if (watchDiscovery) handleDiscovery(event.event)
        return
      }
      if (event.type !== 'pairing') return
      // The code's events may come before the answer that names it.
      if (codeId !== null && event.codeId !== codeId) return
      codeId ??= event.codeId
      show(event.pairing)
    })
    client.call('pair.open', undefined).then(({ codeId: id }) => (codeId ??= id), fail)
    if (watchDiscovery) {
      client
        .call('requests.subscribe', undefined)
        .then((pending) => {
          if (pending) handleDiscovery(pending.event, pending.added, pending.addedName)
        })
        .catch(() => undefined)
    }
  })
}
