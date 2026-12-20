import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent } from '@shared/agent-host'
import type { DeclaredArtifact } from './calls'
import { ArtifactConsents, type ConsentDeps } from './consent'
import { DESKTOP_CLIENT } from './dispatcher'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const ARTIFACT: DeclaredArtifact = {
  id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
  project: '/tmp/project',
  title: 'Sample Artifact',
  head: 1,
  deleted: false,
  capabilities: ['sample', 'files'],
  runtime: 1,
}

interface SentEvent {
  portIds: string[]
  event: HostEvent
}

function createHarness(options?: {
  watchers?: () => string[]
  isDevice?: (portId: string) => boolean
  agentName?: (project: string) => Promise<string | null>
  send?: (portIds: readonly string[], event: HostEvent) => void
}) {
  const sent: SentEvent[] = []
  const broadcasts: HostEvent[] = []
  const grants: Array<{ id: string; capability: string; at: number }> = []
  let watchedPorts = ['win-1']

  const agentName = vi.fn(options?.agentName ?? (async () => 'Claude'))
  const send = vi.fn((portIds: readonly string[], event: HostEvent) => {
    options?.send?.(portIds, event)
    sent.push({ portIds: [...portIds], event })
  })
  const broadcast = vi.fn((event: HostEvent) => {
    broadcasts.push(event)
  })
  const runtime = vi.fn(async (name: string, params: unknown) => {
    if (name === 'consentGrant') {
      grants.push(params as { id: string; capability: string; at: number })
      return null
    }
    if (name === 'consentOf') return []
    if (name === 'consents') return []
    if (name === 'consentRevoke') return { changed: false }
    throw new Error(`unexpected runtime call: ${name}`)
  }) as unknown as ConsentDeps['store']['runtime']

  const consents = new ArtifactConsents({
    store: {
      runtime,
      watchers: (id) => (id === ARTIFACT.id ? (options?.watchers?.() ?? watchedPorts) : []),
    },
    isDevice: options?.isDevice ?? ((portId) => portId.startsWith('dev-')),
    send,
    broadcast,
    agentName,
    now: () => 1_700_000_000_000,
  })

  const askedEvents = () =>
    sent.filter(
      (
        entry,
      ): entry is SentEvent & { event: Extract<HostEvent, { type: 'artifacts.consentAsked' }> } =>
        entry.event.type === 'artifacts.consentAsked',
    )

  const settledEvents = () =>
    sent.filter(
      (
        entry,
      ): entry is SentEvent & { event: Extract<HostEvent, { type: 'artifacts.consentSettled' }> } =>
        entry.event.type === 'artifacts.consentSettled',
    )

  return {
    consents,
    sent,
    broadcasts,
    grants,
    agentName,
    send,
    askedEvents,
    settledEvents,
    setWatchers: (ports: string[]) => {
      watchedPorts = ports
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('ArtifactConsents', () => {
  it('coalesces concurrent sample asks while agentName is resolving and leaves no dangling pending request', async () => {
    const lookup = deferred<string | null>()
    const harness = createHarness({ agentName: () => lookup.promise })

    const first = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    const second = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    const third = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)

    expect(harness.agentName).toHaveBeenCalledTimes(1)
    expect(harness.askedEvents()).toHaveLength(0)

    lookup.resolve('Claude')
    await flushMicrotasks()

    const asked = harness.askedEvents()
    expect(asked).toHaveLength(1)
    expect(asked[0]!.portIds).toEqual(['win-1'])
    expect(asked[0]!.event.ask).toMatchObject({
      artifactId: ARTIFACT.id,
      capability: 'sample',
      agent: 'Claude',
    })

    const requestId = asked[0]!.event.ask.requestId
    await harness.consents.answer(requestId, true, 'win-1')

    await expect(Promise.all([first, second, third])).resolves.toEqual([
      'allowed',
      'allowed',
      'allowed',
    ])
    expect(harness.grants).toHaveLength(1)
    expect(harness.settledEvents()).toHaveLength(1)
    expect(harness.settledEvents()[0]!.event).toMatchObject({
      requestId,
      artifactId: ARTIFACT.id,
      reload: false,
    })

    // No dangling pending request should remain after the single prompt is answered.
    await expect(harness.consents.answer(requestId, true, 'win-1')).rejects.toMatchObject({
      code: 'not_found',
    })
    harness.consents.unwatched(ARTIFACT.id)
    expect(harness.settledEvents()).toHaveLength(1)
  })

  it('denies all concurrent sample callers on refusal and caches denial until unwatched', async () => {
    const lookup = deferred<string | null>()
    const harness = createHarness({ agentName: () => lookup.promise })

    const first = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    const second = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)

    lookup.resolve('Codex')
    await flushMicrotasks()

    expect(harness.askedEvents()).toHaveLength(1)
    const requestId = harness.askedEvents()[0]!.event.ask.requestId
    await harness.consents.answer(requestId, false, 'win-1')

    await expect(Promise.all([first, second])).resolves.toEqual(['denied', 'denied'])
    expect(harness.settledEvents()).toHaveLength(1)

    // Subsequent ask is immediately denied without querying agentName again.
    await expect(harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)).resolves.toBe(
      'denied',
    )
    expect(harness.agentName).toHaveBeenCalledTimes(1)
    expect(harness.askedEvents()).toHaveLength(1)
  })

  it('keeps concurrent asks isolated per client and capability', async () => {
    const desktopLookup = deferred<string | null>()
    const deviceLookup = deferred<string | null>()
    let calls = 0
    const harness = createHarness({
      watchers: () => ['win-1', 'dev-1'],
      agentName: () => (++calls === 1 ? desktopLookup.promise : deviceLookup.promise),
    })

    const desktopSample = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    const deviceSample = harness.consents.ask(ARTIFACT, 'sample', 'dev-1', 9_000)
    const desktopFiles = harness.consents.ask(ARTIFACT, 'files', DESKTOP_CLIENT, 9_000)

    expect(harness.agentName).toHaveBeenCalledTimes(2)
    expect(harness.askedEvents()).toHaveLength(1)
    expect(harness.askedEvents()[0]!.event.ask.capability).toBe('files')

    desktopLookup.resolve('Claude')
    deviceLookup.resolve('Claude')
    await flushMicrotasks()

    expect(harness.askedEvents()).toHaveLength(3)
    const [filesAsk, desktopSampleAsk, deviceSampleAsk] = harness.askedEvents()
    expect(desktopSampleAsk!.portIds).toEqual(['win-1'])
    expect(deviceSampleAsk!.portIds).toEqual(['dev-1'])

    await harness.consents.answer(filesAsk!.event.ask.requestId, true, 'win-1')
    await harness.consents.answer(desktopSampleAsk!.event.ask.requestId, true, 'win-1')
    await harness.consents.answer(deviceSampleAsk!.event.ask.requestId, false, 'dev-1')

    await expect(Promise.all([desktopFiles, desktopSample, deviceSample])).resolves.toEqual([
      'allowed',
      'allowed',
      'denied',
    ])
  })

  it('cleans up pending state when agentName rejects so callers fail cleanly and retries succeed', async () => {
    const failedLookup = deferred<string | null>()
    const retryLookup = deferred<string | null>()
    let calls = 0
    const harness = createHarness({
      agentName: () => (++calls === 1 ? failedLookup.promise : retryLookup.promise),
    })

    const first = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    const second = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)

    failedLookup.reject(new Error('agent lookup failed'))

    await expect(first).rejects.toThrow('agent lookup failed')
    await expect(second).rejects.toThrow('agent lookup failed')
    expect(harness.askedEvents()).toHaveLength(0)
    expect(harness.settledEvents()).toHaveLength(0)

    // Retry must not be blocked by a leaked pending entry or cached denial.
    const retry = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    retryLookup.resolve('Claude')
    await flushMicrotasks()

    expect(harness.askedEvents()).toHaveLength(1)
    await harness.consents.answer(harness.askedEvents()[0]!.event.ask.requestId, true, 'win-1')
    await expect(retry).resolves.toBe('allowed')
  })

  it('cleans up pending state if agentName rejects after all waiters timed out', async () => {
    vi.useFakeTimers()
    const failedLookup = deferred<string | null>()
    const retryLookup = deferred<string | null>()
    let calls = 0
    const harness = createHarness({
      agentName: () => (++calls === 1 ? failedLookup.promise : retryLookup.promise),
    })

    const first = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 500)
    await vi.advanceTimersByTimeAsync(500)
    await expect(first).resolves.toBe('waiting')

    failedLookup.reject(new Error('late failure'))
    await flushMicrotasks()
    expect(harness.askedEvents()).toHaveLength(0)
    expect(harness.settledEvents()).toHaveLength(0)

    const retry = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    retryLookup.resolve('Claude')
    await flushMicrotasks()

    expect(harness.askedEvents()).toHaveLength(1)
    await harness.consents.answer(harness.askedEvents()[0]!.event.ask.requestId, true, 'win-1')
    await expect(retry).resolves.toBe('allowed')
  })

  it('cancels pending sample asks on unwatched before agentName resolves and ignores stale completion', async () => {
    const staleLookup = deferred<string | null>()
    const freshLookup = deferred<string | null>()
    let calls = 0
    const harness = createHarness({
      agentName: () => (++calls === 1 ? staleLookup.promise : freshLookup.promise),
    })

    const first = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    const second = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)

    harness.consents.unwatched(ARTIFACT.id)
    await expect(Promise.all([first, second])).resolves.toEqual(['denied', 'denied'])
    expect(harness.askedEvents()).toHaveLength(0)
    expect(harness.settledEvents()).toHaveLength(0)

    // Re-opening before the stale lookup settles creates an independent request.
    const reopened = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)

    staleLookup.resolve('StaleAgent')
    await flushMicrotasks()
    expect(harness.askedEvents()).toHaveLength(0)

    freshLookup.resolve('FreshAgent')
    await flushMicrotasks()
    expect(harness.askedEvents()).toHaveLength(1)
    expect(harness.askedEvents()[0]!.event.ask.agent).toBe('FreshAgent')

    await harness.consents.answer(harness.askedEvents()[0]!.event.ask.requestId, true, 'win-1')
    await expect(reopened).resolves.toBe('allowed')
  })

  it('cancels pending sample ask when the last watching port closes during agentName lookup', async () => {
    const lookup = deferred<string | null>()
    const harness = createHarness({ agentName: () => lookup.promise })

    const first = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    const second = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)

    harness.consents.portClosed('win-1')
    await expect(Promise.all([first, second])).resolves.toEqual(['denied', 'denied'])
    expect(harness.askedEvents()).toHaveLength(0)
    expect(harness.settledEvents()).toHaveLength(0)

    lookup.resolve('Claude')
    await flushMicrotasks()
    expect(harness.askedEvents()).toHaveLength(0)
    expect(harness.settledEvents()).toHaveLength(0)
  })

  it('drops a closed port before emitting consentAsked when another port remains open', async () => {
    const lookup = deferred<string | null>()
    const harness = createHarness({ agentName: () => lookup.promise })
    harness.setWatchers(['win-1', 'win-2'])

    const first = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    const second = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)

    harness.consents.portClosed('win-1')
    lookup.resolve('Claude')
    await flushMicrotasks()

    expect(harness.askedEvents()).toHaveLength(1)
    expect(harness.askedEvents()[0]!.portIds).toEqual(['win-2'])

    const requestId = harness.askedEvents()[0]!.event.ask.requestId
    await expect(harness.consents.answer(requestId, true, 'win-1')).rejects.toMatchObject({
      code: 'not_found',
    })
    await harness.consents.answer(requestId, true, 'win-2')
    await expect(Promise.all([first, second])).resolves.toEqual(['allowed', 'allowed'])
  })

  it('denies cleanly when the client stops watching during agentName lookup while another client watches', async () => {
    const lookup = deferred<string | null>()
    const harness = createHarness({ agentName: () => lookup.promise })
    harness.setWatchers(['win-1', 'dev-1'])

    const first = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    const second = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)

    // Desktop stops watching while a paired device remains, so unwatched() does not fire.
    harness.setWatchers(['dev-1'])
    lookup.resolve('Claude')

    await expect(Promise.all([first, second])).resolves.toEqual(['denied', 'denied'])
    expect(harness.askedEvents()).toHaveLength(0)
    expect(harness.settledEvents()).toHaveLength(0)
  })

  it('requests page reload when user allows after waiter already timed out during agentName lookup', async () => {
    vi.useFakeTimers()
    const lookup = deferred<string | null>()
    const harness = createHarness({ agentName: () => lookup.promise })

    const ask = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 500)
    await vi.advanceTimersByTimeAsync(500)
    await expect(ask).resolves.toBe('waiting')

    lookup.resolve('Claude')
    await flushMicrotasks()

    expect(harness.askedEvents()).toHaveLength(1)
    const requestId = harness.askedEvents()[0]!.event.ask.requestId
    await harness.consents.answer(requestId, true, 'win-1')

    expect(harness.settledEvents()).toHaveLength(1)
    expect(harness.settledEvents()[0]!.event).toMatchObject({
      requestId,
      artifactId: ARTIFACT.id,
      reload: true,
    })
  })

  it('cleans up pending state if sending consentAsked throws synchronously', async () => {
    let shouldThrow = true
    const harness = createHarness({
      send: () => {
        if (shouldThrow) {
          shouldThrow = false
          throw new Error('send failed')
        }
      },
    })

    await expect(harness.consents.ask(ARTIFACT, 'files', DESKTOP_CLIENT, 9_000)).rejects.toThrow(
      'send failed',
    )

    // A subsequent ask must create a fresh prompt rather than joining a broken pending entry.
    const retry = harness.consents.ask(ARTIFACT, 'files', DESKTOP_CLIENT, 9_000)
    expect(harness.askedEvents()).toHaveLength(1)
    await harness.consents.answer(harness.askedEvents()[0]!.event.ask.requestId, true, 'win-1')
    await expect(retry).resolves.toBe('allowed')
  })

  it('cleans up pending state if sending consentAsked throws after async agentName lookup', async () => {
    const firstLookup = deferred<string | null>()
    const retryLookup = deferred<string | null>()
    let lookupCalls = 0
    let shouldThrow = true
    const harness = createHarness({
      agentName: () => (++lookupCalls === 1 ? firstLookup.promise : retryLookup.promise),
      send: () => {
        if (shouldThrow) {
          shouldThrow = false
          throw new Error('sample send failed')
        }
      },
    })

    const first = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    const second = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    firstLookup.resolve('Claude')

    await expect(first).rejects.toThrow('sample send failed')
    await expect(second).rejects.toThrow('sample send failed')
    expect(harness.askedEvents()).toHaveLength(0)

    const retry = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    retryLookup.resolve('Claude')
    await flushMicrotasks()

    expect(harness.askedEvents()).toHaveLength(1)
    await harness.consents.answer(harness.askedEvents()[0]!.event.ask.requestId, true, 'win-1')
    await expect(retry).resolves.toBe('allowed')
  })

  it('ignores a late agentName rejection after unwatched without disturbing a reopened ask', async () => {
    const staleLookup = deferred<string | null>()
    const freshLookup = deferred<string | null>()
    let calls = 0
    const harness = createHarness({
      agentName: () => (++calls === 1 ? staleLookup.promise : freshLookup.promise),
    })

    const initial = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    harness.consents.unwatched(ARTIFACT.id)
    await expect(initial).resolves.toBe('denied')

    const reopened = harness.consents.ask(ARTIFACT, 'sample', DESKTOP_CLIENT, 9_000)
    staleLookup.reject(new Error('stale failure'))
    await flushMicrotasks()

    freshLookup.resolve('Claude')
    await flushMicrotasks()

    expect(harness.askedEvents()).toHaveLength(1)
    await harness.consents.answer(harness.askedEvents()[0]!.event.ask.requestId, true, 'win-1')
    await expect(reopened).resolves.toBe('allowed')
  })
})
