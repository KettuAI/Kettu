import { afterEach, expect, it, vi } from 'vitest'
import { randomId } from './random-id'

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

afterEach(() => vi.unstubAllGlobals())

it('takes the UUID of the platform where it has one', () => {
  const uuid = '00000000-0000-4000-8000-000000000000'
  vi.stubGlobal('crypto', { randomUUID: () => uuid })
  expect(randomId()).toBe(uuid)
})

it('makes version 4 UUIDs from random bytes on a page over plain http', () => {
  const { crypto } = globalThis
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) })
  const made = Array.from({ length: 200 }, randomId)
  for (const id of made) expect(id).toMatch(V4)
  expect(new Set(made).size).toBe(made.length)
})

it('sets the version and variant whatever the bytes are', () => {
  const filled = (byte: number) => ({ getRandomValues: (bytes: Uint8Array) => bytes.fill(byte) })
  vi.stubGlobal('crypto', filled(0xff))
  expect(randomId()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff')
  vi.stubGlobal('crypto', filled(0))
  expect(randomId()).toBe('00000000-0000-4000-8000-000000000000')
})
