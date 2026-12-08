import { describe, expect, it } from 'vitest'
import {
  isLocalEndpoints,
  isLoopbackHost,
  isLoopbackUrl,
  maskKeyLast4,
  modelProtocols,
  providerProtocols,
} from './providers'

describe('provider shared helpers', () => {
  it('identifies loopback hosts and URLs as local gateways', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('127.0.1.5')).toBe(true)
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('sub.localhost')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    expect(isLoopbackHost('[::1]')).toBe(true)
    expect(isLoopbackHost('api.deepseek.com')).toBe(false)
    expect(isLoopbackHost('192.168.1.10')).toBe(false)

    expect(isLoopbackUrl('http://127.0.0.1:4000/v1')).toBe(true)
    expect(isLoopbackUrl('http://localhost:3425')).toBe(true)
    expect(isLoopbackUrl('http://[::1]:8080/v1')).toBe(true)
    expect(isLoopbackUrl('https://api.deepseek.com/v1')).toBe(false)
    expect(isLoopbackUrl('ftp://127.0.0.1/v1')).toBe(false)
    expect(isLoopbackUrl('not-a-url')).toBe(false)

    expect(
      isLocalEndpoints({
        anthropic: 'http://127.0.0.1:4000',
        chat: 'http://localhost:4000/v1',
      }),
    ).toBe(true)
    expect(
      isLocalEndpoints({
        anthropic: 'http://127.0.0.1:4000',
        chat: 'https://api.example.com/v1',
      }),
    ).toBe(false)
    expect(isLocalEndpoints({})).toBe(false)
  })

  it('derives provider and model protocols from configured endpoints', () => {
    const provider = {
      endpoints: {
        anthropic: 'https://api.deepseek.com/anthropic',
        chat: 'https://api.deepseek.com/v1',
      },
    }
    expect(providerProtocols(provider)).toEqual(['anthropic', 'chat'])
    expect(modelProtocols(provider, {})).toEqual(['anthropic', 'chat'])
    expect(modelProtocols(provider, { protocols: ['chat', 'responses'] })).toEqual(['chat'])
  })

  it('masks key last 4 characters only for secrets long enough to avoid leakage', () => {
    expect(maskKeyLast4(null)).toBeNull()
    expect(maskKeyLast4('')).toBeNull()
    expect(maskKeyLast4('short')).toBeNull()
    expect(maskKeyLast4('1234567')).toBeNull()
    expect(maskKeyLast4('sk-12345678907f3a')).toBe('7f3a')
  })
})
