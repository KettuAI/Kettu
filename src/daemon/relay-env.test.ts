import { describe, expect, it, vi } from 'vitest'
import { RELAY_LINK_ENV, RELAY_LINKS_ENV, type OwnRelayCheck } from '@shared/remote/own-relay'
import { MAX_SAVED_OWN_RELAYS } from '@shared/remote/relay'
import type { OwnRelayConfig } from '@shared/settings'
import { addOwnRelay, updateOwnRelay, useOwnRelay } from '../main/own-relay'
import { startDaemonRelayEnv } from './relay-env'

const makeKey = (suffix: number): string => `krk_${String(suffix).padStart(43, 'a')}`
const makeUrl = (index: number): string => `https://relay-${index}.example.test`
const makeLink = (index: number): string => `${makeUrl(index)}#key=${makeKey(index)}`

describe('startDaemonRelayEnv', () => {
  it('caps KETTU_RELAY_LINKS at MAX_SAVED_OWN_RELAYS and logs without exposing URLs or keys', async () => {
    const total = MAX_SAVED_OWN_RELAYS + 3
    const links = Array.from({ length: total }, (_, i) => makeLink(i + 1))
    const addedUrls: string[] = []
    const logs: string[] = []
    const controller = new AbortController()

    const task = startDaemonRelayEnv({
      env: { [RELAY_LINKS_ENV]: links.join(',') },
      signal: controller.signal,
      isStopping: () => false,
      getOwnRelays: () => [],
      getAccessKey: () => null,
      useOwn: async () => ({ ok: false, problem: 'unreachable' }),
      addOwn: async (input) => {
        addedUrls.push(input.url)
        return { ok: true, url: input.url, pin: null, version: '1.0.0' }
      },
      updateOwn: async () => ({ ok: false, problem: 'unreachable' }),
      log: {
        info: (msg) => logs.push(msg),
        warn: (msg) => logs.push(msg),
        error: (msg) => logs.push(msg),
      },
    })

    expect(task).not.toBeNull()
    await task

    expect(addedUrls).toHaveLength(MAX_SAVED_OWN_RELAYS)
    expect(addedUrls).toEqual(
      Array.from({ length: MAX_SAVED_OWN_RELAYS }, (_, i) => makeUrl(i + 1)),
    )
    expect(logs.some((line) => line.includes(`${total} relays`))).toBe(true)
    const combinedLogs = logs.join('\n')
    for (let i = 1; i <= total; i++) {
      expect(combinedLogs).not.toContain(makeUrl(i))
      expect(combinedLogs).not.toContain(makeKey(i))
    }
  })

  it('stops processing further entries once aborted mid-list and skips error logging after stop', async () => {
    const controller = new AbortController()
    let stopping = false
    const seenUrls: string[] = []
    const logs: string[] = []

    const task = startDaemonRelayEnv({
      env: { [RELAY_LINKS_ENV]: `${makeLink(1)}\n${makeLink(2)}\n${makeLink(3)}` },
      signal: controller.signal,
      isStopping: () => stopping,
      getOwnRelays: () => [],
      getAccessKey: () => null,
      useOwn: async () => ({ ok: false, problem: 'unreachable' }),
      addOwn: async (input, signal) => {
        seenUrls.push(input.url)
        stopping = true
        controller.abort()
        expect(signal.aborted).toBe(true)
        return { ok: false, problem: 'unreachable' }
      },
      updateOwn: async () => ({ ok: false, problem: 'unreachable' }),
      log: {
        info: (msg) => logs.push(msg),
        warn: (msg) => logs.push(msg),
        error: (msg) => logs.push(msg),
      },
    })

    await task
    expect(seenUrls).toEqual([makeUrl(1)])
    expect(logs).toEqual([])
  })

  it('never writes settings or access keys when signal aborts as check resolves ok', async () => {
    const controller = new AbortController()
    const savedKeys = new Map<string, string>()
    const relays: OwnRelayConfig[] = []
    const changed = vi.fn()

    const checkThatAborts = async (opts: {
      url: string
      pin: string | null
    }): Promise<OwnRelayCheck> => {
      controller.abort()
      return { ok: true, url: opts.url, pin: opts.pin, version: '1.0.0' }
    }

    const useResult = await useOwnRelay(
      { url: makeUrl(1), key: makeKey(1), pin: null },
      {
        key: () => null,
        saveKey: async (key) => {
          savedKeys.set('default', key)
        },
        current: () => null,
        apply: (own) => {
          relays.push({ id: 'default', name: null, url: own.url, pin: own.pin, enabled: true })
        },
        changed,
        check: checkThatAborts,
        signal: controller.signal,
      },
    )
    expect(useResult).toEqual({ ok: false, problem: 'unreachable' })
    expect(savedKeys.size).toBe(0)
    expect(relays).toEqual([])
    expect(changed).not.toHaveBeenCalled()

    const addController = new AbortController()
    const addResult = await addOwnRelay(
      { url: makeUrl(2), key: makeKey(2), pin: null },
      {
        list: () => relays,
        keyOf: (id) => savedKeys.get(id) ?? null,
        saveKeyFor: async (id, key) => {
          savedKeys.set(id, key)
        },
        deleteKeyFor: async (id) => {
          savedKeys.delete(id)
        },
        add: (entry) => {
          const added = { id: 'own-2', ...entry }
          relays.push(added)
          return added
        },
        update: (patch) => ({
          id: patch.id,
          name: patch.name ?? null,
          url: patch.url ?? makeUrl(2),
          pin: patch.pin ?? null,
          enabled: patch.enabled ?? true,
        }),
        remove: () => null,
        changed,
        check: async (opts) => {
          addController.abort()
          return { ok: true, url: opts.url, pin: opts.pin, version: '1.0.0' }
        },
        signal: addController.signal,
      },
    )
    expect(addResult).toEqual({ ok: false, problem: 'unreachable' })
    expect(savedKeys.size).toBe(0)
    expect(relays).toEqual([])
    expect(changed).not.toHaveBeenCalled()

    const existing: OwnRelayConfig = {
      id: 'own-3',
      name: null,
      url: makeUrl(3),
      pin: null,
      enabled: false,
    }
    const updateController = new AbortController()
    const updateSpy = vi.fn(() => existing)
    const updateResult = await updateOwnRelay(
      { id: 'own-3', url: makeUrl(3), key: makeKey(3), pin: null, enabled: true },
      {
        list: () => [existing],
        keyOf: () => null,
        saveKeyFor: async (id, key) => {
          savedKeys.set(id, key)
        },
        deleteKeyFor: async (id) => {
          savedKeys.delete(id)
        },
        add: () => existing,
        update: updateSpy,
        remove: () => null,
        changed,
        check: async (opts) => {
          updateController.abort()
          return { ok: true, url: opts.url, pin: opts.pin, version: '1.0.0' }
        },
        signal: updateController.signal,
      },
    )
    expect(updateResult).toEqual({ ok: false, problem: 'unreachable' })
    expect(savedKeys.size).toBe(0)
    expect(updateSpy).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
  })

  it('catches unexpected errors from single KETTU_RELAY_LINK without leaking URL or key', async () => {
    const logs: string[] = []
    const task = startDaemonRelayEnv({
      env: { [RELAY_LINK_ENV]: makeLink(9) },
      signal: new AbortController().signal,
      isStopping: () => false,
      getOwnRelays: () => [],
      getAccessKey: () => null,
      useOwn: async () => {
        throw new TypeError(`failed for ${makeLink(9)}`)
      },
      addOwn: async () => ({ ok: false, problem: 'unreachable' }),
      updateOwn: async () => ({ ok: false, problem: 'unreachable' }),
      log: {
        info: (msg) => logs.push(msg),
        warn: (msg) => logs.push(msg),
        error: (msg) => logs.push(msg),
      },
    })

    await expect(task).resolves.toBeUndefined()
    expect(logs).toEqual([`Could not apply ${RELAY_LINK_ENV}: TypeError`])
    expect(logs.join('\n')).not.toContain(makeUrl(9))
    expect(logs.join('\n')).not.toContain(makeKey(9))
  })
})
