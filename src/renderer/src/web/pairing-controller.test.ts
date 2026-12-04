import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import enWeb from '@shared/locales/en/web.json'
import type { PairProgress } from '@shared/remote/pair'
import { encodePairing, PAIRING_VERSION, type PairingPayload } from '@shared/remote/pairing'
import type { DiscoveryPairProgress, HostedDiscoveredHost } from './hosted/discovery'
import {
  PairingController,
  pairingLocationKey,
  readPairingLink,
  type PairingFragmentTarget,
  type PairingLocationLike,
  type PairingStateSnapshot,
} from './pairing-controller'
import { PairingView } from './pairing-page'

const i18n = i18next.createInstance()

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: 'en',
    defaultNS: 'web',
    ns: ['web'],
    resources: { en: { web: enWeb } },
    interpolation: { escapeValue: false },
  })
})

const RELAY_ORIGIN = 'https://relay.example.test'

function makePayload(seed: number, hostSeed = 1): PairingPayload {
  return {
    version: PAIRING_VERSION,
    hostKey: new Uint8Array(32).fill(hostSeed),
    secret: new Uint8Array(32).fill(seed),
    addresses: [{ host: '192.168.1.8', port: 47821 }],
    relay: {
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
      urls: [RELAY_ORIGIN],
    },
  }
}

function pairUrl(payload: PairingPayload): string {
  return `${RELAY_ORIGIN}/pair#${encodePairing(payload)}`
}

class FakeBrowserLocation {
  private current: URL
  readonly events = new EventTarget()
  readonly location: PairingLocationLike

  constructor(href: string) {
    this.current = new URL(href)
    const getCurrent = (): URL => this.current
    this.location = {
      get pathname() {
        return getCurrent().pathname
      },
      get hash() {
        return getCurrent().hash
      },
      get href() {
        return getCurrent().href
      },
    }
  }

  get target(): PairingFragmentTarget {
    return {
      addEventListener: (type, listener) => this.events.addEventListener(type, listener),
      removeEventListener: (type, listener) => this.events.removeEventListener(type, listener),
    }
  }

  /** Simulates Chromium/Playwright same-document navigation (updates URL, fires popstate + hashchange). */
  navigate(
    href: string,
    events: readonly ('popstate' | 'hashchange')[] = ['popstate', 'hashchange'],
  ): void {
    this.current = new URL(href)
    for (const type of events) {
      this.events.dispatchEvent(new Event(type))
    }
  }

  /** Mutates URL without dispatching events yet (e.g. change between render and effect mount). */
  setHref(href: string): void {
    this.current = new URL(href)
  }
}

interface DeferredPairCall {
  payload: PairingPayload
  progress: (state: PairProgress) => void
  signal: AbortSignal
  resolve: (ok: boolean) => void
  reject: (error: unknown) => void
}

function makePairHarness() {
  const calls: DeferredPairCall[] = []
  const onPair = vi.fn(
    (payload: PairingPayload, progress: (state: PairProgress) => void, signal: AbortSignal) =>
      new Promise<boolean>((resolve, reject) => {
        calls.push({ payload, progress, signal, resolve, reject })
      }),
  )
  return { calls, onPair }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function renderSnapshot(snapshot: PairingStateSnapshot): string {
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(PairingView, {
        notice: null,
        deviceName: 'Edge · Windows',
        progress: snapshot.progress,
        added: snapshot.added,
        link: snapshot.link,
        invalid: snapshot.invalid,
        linkOpen: snapshot.linkOpen || snapshot.progress?.state === 'failed' || snapshot.invalid,
        discoveryPairing: snapshot.discoveryPairing,
        onLink: () => {},
        onSubmit: () => {},
      }),
    ),
  )
}

describe('readPairingLink and pairingLocationKey', () => {
  it('parses valid /pair fragments and ignores non-/pair paths or empty fragments', () => {
    const payload = makePayload(7)
    const encoded = encodePairing(payload)
    expect(readPairingLink({ pathname: '/pair', href: `${RELAY_ORIGIN}/pair#${encoded}` })).toEqual(
      payload,
    )
    expect(readPairingLink({ pathname: '/pair', href: `${RELAY_ORIGIN}/pair#` })).toBeNull()
    expect(readPairingLink({ pathname: '/pair', href: `${RELAY_ORIGIN}/pair#invalid` })).toBeNull()
    expect(readPairingLink({ pathname: '/', href: `${RELAY_ORIGIN}/#${encoded}` })).toBeNull()
    expect(pairingLocationKey({ pathname: '/pair', hash: `#${encoded}` })).toBe(`/pair#${encoded}`)
  })
})

describe('PairingController same-path fragment navigation', () => {
  it('discards an expired terminal result and starts a fresh challenge on fragment-only navigation', async () => {
    const oldPayload = makePayload(1)
    const newPayload = makePayload(2)
    const browser = new FakeBrowserLocation(pairUrl(oldPayload))
    const { calls, onPair } = makePairHarness()
    const snapshots: PairingStateSnapshot[] = []

    const controller = new PairingController({
      initial: readPairingLink(browser.location),
      initialKey: pairingLocationKey(browser.location),
      onPair,
      onChange: (next) => snapshots.push(next),
      location: browser.location,
      target: browser.target,
    })

    controller.start()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.payload).toEqual(oldPayload)
    expect(controller.snapshot.progress).toEqual({ state: 'connecting' })

    // Old link expires on the host and settles in the terminal void failure state.
    calls[0]!.progress({ state: 'failed', reason: 'void' })
    calls[0]!.resolve(false)
    await flushMicrotasks()

    expect(controller.snapshot.progress).toEqual({ state: 'failed', reason: 'void' })
    expect(controller.snapshot.linkOpen).toBe(true)
    expect(renderSnapshot(controller.snapshot)).toContain('This code no longer works')

    // Same tab navigates to a fresh /pair#NEW link (firing both popstate and hashchange).
    browser.navigate(pairUrl(newPayload))

    // Deduplicated: only one new pairing attempt starts, and the stale error is cleared immediately.
    expect(calls).toHaveLength(2)
    expect(calls[1]!.payload).toEqual(newPayload)
    expect(calls[1]!.signal.aborted).toBe(false)
    expect(controller.snapshot.progress).toEqual({ state: 'connecting' })
    expect(controller.snapshot.linkOpen).toBe(false)
    expect(controller.snapshot.added).toBe(false)

    // Fresh attempt reaches normal host confirmation with a 6-digit code.
    calls[1]!.progress({ state: 'waiting', code: '482913' })
    expect(controller.snapshot.progress).toEqual({ state: 'waiting', code: '482913' })
    const waitingHtml = renderSnapshot(controller.snapshot)
    expect(waitingHtml).toContain('Confirm where the code is shown')
    expect(waitingHtml).toContain('482')
    expect(waitingHtml).toContain('913')
    expect(waitingHtml).not.toContain('This code no longer works')

    // Host approves the fresh challenge.
    calls[1]!.resolve(true)
    await flushMicrotasks()
    expect(controller.snapshot.added).toBe(true)

    controller.dispose()
  })

  it('aborts an in-flight pairing attempt and ignores its late progress or settlement on fragment change', async () => {
    const oldPayload = makePayload(10)
    const newPayload = makePayload(11)
    const browser = new FakeBrowserLocation(pairUrl(oldPayload))
    const { calls, onPair } = makePairHarness()

    const controller = new PairingController({
      initial: readPairingLink(browser.location),
      initialKey: pairingLocationKey(browser.location),
      onPair,
      onChange: () => {},
      location: browser.location,
      target: browser.target,
    })

    controller.start()
    expect(calls).toHaveLength(1)
    calls[0]!.progress({ state: 'waiting', code: '111111' })
    expect(controller.snapshot.progress).toEqual({ state: 'waiting', code: '111111' })

    // Navigate to a fresh fragment while the old challenge is still waiting for host approval.
    browser.navigate(pairUrl(newPayload), ['hashchange'])
    expect(calls).toHaveLength(2)
    expect(calls[0]!.signal.aborted).toBe(true)
    expect(calls[1]!.signal.aborted).toBe(false)
    expect(calls[1]!.payload).toEqual(newPayload)
    expect(controller.snapshot.progress).toEqual({ state: 'connecting' })

    // Even if the superseded attempt emits late failure or resolves late, it cannot clobber #NEW.
    calls[1]!.progress({ state: 'waiting', code: '222222' })
    calls[0]!.progress({ state: 'failed', reason: 'void' })
    calls[0]!.resolve(false)
    await flushMicrotasks()

    expect(controller.snapshot.progress).toEqual({ state: 'waiting', code: '222222' })
    expect(controller.snapshot.added).toBe(false)
    expect(controller.snapshot.linkOpen).toBe(false)

    controller.dispose()
    expect(calls[1]!.signal.aborted).toBe(true)
  })

  it('cancels an active hosted discovery pairing session when navigating to a /pair#NEW link', () => {
    const newPayload = makePayload(21)
    const browser = new FakeBrowserLocation(`${RELAY_ORIGIN}/pair`)
    const { calls, onPair } = makePairHarness()
    const cancel = vi.fn()
    let discoveryProgress!: (state: DiscoveryPairProgress) => void
    const host: HostedDiscoveredHost = {
      relayId: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
      hostKey: new Uint8Array(32).fill(1),
      key: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE',
      name: 'Studio Mac',
      platform: 'darwin',
      relays: [RELAY_ORIGIN],
    }

    const controller = new PairingController({
      initial: null,
      initialKey: pairingLocationKey(browser.location),
      onPair,
      pairDiscovery: (_target, report) => {
        discoveryProgress = report
        return {
          confirm: () => {},
          cancel,
          done: new Promise<boolean>(() => {}),
        }
      },
      onChange: () => {},
      location: browser.location,
      target: browser.target,
    })

    controller.start()
    controller.startDiscovery(host)
    discoveryProgress({ state: 'compare', code: '654321', matched: false })
    expect(controller.snapshot.discoveryPairing?.progress).toEqual({
      state: 'compare',
      code: '654321',
      matched: false,
    })

    browser.navigate(pairUrl(newPayload))
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(controller.snapshot.discoveryPairing).toBeNull()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.payload).toEqual(newPayload)
    expect(controller.snapshot.progress).toEqual({ state: 'connecting' })

    // Late progress from the cancelled discovery session is ignored.
    discoveryProgress({ state: 'failed', reason: 'void' })
    expect(controller.snapshot.discoveryPairing).toBeNull()

    controller.dispose()
  })

  it('resets terminal or active state to idle when navigating to /pair without a valid fragment', async () => {
    const oldPayload = makePayload(30)
    const newPayload = makePayload(31)
    const browser = new FakeBrowserLocation(pairUrl(oldPayload))
    const { calls, onPair } = makePairHarness()
    const onRefreshHosts = vi.fn()

    const controller = new PairingController({
      initial: readPairingLink(browser.location),
      initialKey: pairingLocationKey(browser.location),
      onPair,
      onRefreshHosts,
      onChange: () => {},
      location: browser.location,
      target: browser.target,
    })

    controller.start()
    calls[0]!.progress({ state: 'failed', reason: 'void' })
    calls[0]!.resolve(false)
    await flushMicrotasks()
    expect(onRefreshHosts).toHaveBeenCalledTimes(1)

    // Clearing the fragment resets the expired state cleanly instead of keeping stale failure copy.
    browser.navigate(`${RELAY_ORIGIN}/pair`)
    expect(controller.snapshot.progress).toBeNull()
    expect(controller.snapshot.invalid).toBe(false)
    expect(controller.snapshot.linkOpen).toBe(false)
    expect(onRefreshHosts).toHaveBeenCalledTimes(2)

    // Navigating from idle /pair to /pair#NEW starts the fresh link.
    browser.navigate(pairUrl(newPayload))
    expect(calls).toHaveLength(2)
    expect(calls[1]!.payload).toEqual(newPayload)

    // Navigating to an invalid fragment cancels the active attempt and resets to idle.
    browser.navigate(`${RELAY_ORIGIN}/pair#not-a-valid-code`)
    expect(calls[1]!.signal.aborted).toBe(true)
    expect(controller.snapshot.progress).toBeNull()

    controller.dispose()
  })

  it('picks up a fragment change that occurred between initial render and effect start', () => {
    const oldPayload = makePayload(40)
    const newPayload = makePayload(41)
    const browser = new FakeBrowserLocation(pairUrl(oldPayload))
    const initialKey = pairingLocationKey(browser.location)
    const { calls, onPair } = makePairHarness()

    const controller = new PairingController({
      initial: oldPayload,
      initialKey,
      onPair,
      onChange: () => {},
      location: browser.location,
      target: browser.target,
    })

    // URL changed to #NEW before start() registered listeners.
    browser.setHref(pairUrl(newPayload))
    controller.start()

    expect(calls).toHaveLength(1)
    expect(calls[0]!.payload).toEqual(newPayload)

    controller.dispose()
  })

  it('ignores hash changes on non-/pair paths and stops reacting after dispose', async () => {
    const payload = makePayload(50)
    const browser = new FakeBrowserLocation(`${RELAY_ORIGIN}/`)
    const { calls, onPair } = makePairHarness()

    const controller = new PairingController({
      initial: null,
      initialKey: pairingLocationKey(browser.location),
      onPair,
      onChange: () => {},
      location: browser.location,
      target: browser.target,
    })

    controller.start()
    controller.setLink(pairUrl(payload))
    controller.submitLink()
    expect(calls).toHaveLength(1)
    calls[0]!.progress({ state: 'waiting', code: '333333' })

    // Fragment change on `/` does not disturb pairing state.
    browser.navigate(`${RELAY_ORIGIN}/#section`)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.signal.aborted).toBe(false)
    expect(controller.snapshot.progress).toEqual({ state: 'waiting', code: '333333' })

    controller.dispose()
    expect(calls[0]!.signal.aborted).toBe(true)

    // Further navigation events after dispose are ignored.
    browser.navigate(pairUrl(makePayload(51)))
    expect(calls).toHaveLength(1)
  })

  it('handles repeated fragment navigations including history back/forward across challenges', async () => {
    const first = makePayload(60)
    const second = makePayload(61)
    const third = makePayload(62)
    const browser = new FakeBrowserLocation(pairUrl(first))
    const { calls, onPair } = makePairHarness()

    const controller = new PairingController({
      initial: readPairingLink(browser.location),
      initialKey: pairingLocationKey(browser.location),
      onPair,
      onChange: () => {},
      location: browser.location,
      target: browser.target,
    })

    controller.start()
    calls[0]!.progress({ state: 'failed', reason: 'void' })
    calls[0]!.resolve(false)
    await flushMicrotasks()

    browser.navigate(pairUrl(second))
    expect(calls).toHaveLength(2)
    expect(calls[1]!.payload).toEqual(second)

    // History back to first cancels second and re-evaluates first.
    browser.navigate(pairUrl(first), ['popstate', 'hashchange'])
    expect(calls[1]!.signal.aborted).toBe(true)
    expect(calls).toHaveLength(3)
    expect(calls[2]!.payload).toEqual(first)

    // Forward/new navigation to third starts cleanly.
    browser.navigate(pairUrl(third), ['popstate', 'hashchange'])
    expect(calls[2]!.signal.aborted).toBe(true)
    expect(calls).toHaveLength(4)
    expect(calls[3]!.payload).toEqual(third)

    controller.dispose()
  })

  it('redeems an 8-character short pairing code via redeemShortCode and starts pairing', async () => {
    const payload = makePayload(70)
    const browser = new FakeBrowserLocation(`${RELAY_ORIGIN}/pair`)
    const { calls, onPair } = makePairHarness()
    const redeemedCodes: string[] = []

    const controller = new PairingController({
      initial: null,
      initialKey: pairingLocationKey(browser.location),
      onPair,
      redeemShortCode: async (code) => {
        redeemedCodes.push(code)
        if (code === 'K7M9-P4X2') {
          return { ok: true, link: pairUrl(payload), expiresAt: Date.now() + 60_000 }
        }
        return { ok: false, reason: 'not_found' }
      },
      onChange: () => {},
      location: browser.location,
      target: browser.target,
    })

    controller.start()
    controller.setLink('k7m9 p4x2')
    controller.submitLink()
    await flushMicrotasks()

    expect(redeemedCodes).toEqual(['K7M9-P4X2'])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.payload).toEqual(payload)

    // Unknown or expired short code reports void cleanly.
    controller.setLink('R8N3-W5Q9')
    controller.submitLink()
    await flushMicrotasks()

    expect(redeemedCodes).toEqual(['K7M9-P4X2', 'R8N3-W5Q9'])
    expect(controller.snapshot.progress).toEqual({ state: 'failed', reason: 'void' })
    expect(controller.snapshot.linkOpen).toBe(true)

    controller.dispose()
  })
})

describe('web entrypoints wire live pairing location reading and abort signals', () => {
  const webDir = fileURLToPath(new URL('.', import.meta.url))

  it('wires readPairingLink and AbortSignal cancellation across Direct, Relay, and Hosted', () => {
    for (const file of ['main.tsx', 'relay/start.tsx', 'hosted/start.tsx']) {
      const source = readFileSync(`${webDir}${file}`, 'utf8')
      expect(source, file).toContain('readPairingLink(location)')
      expect(source, file).toContain('signal?: AbortSignal')
      expect(source, file).toContain('signal?.aborted')
    }
  })
})
