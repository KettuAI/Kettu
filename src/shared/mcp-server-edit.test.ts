import { describe, expect, it, vi } from 'vitest'
import type { MarketServer } from './marketplace'
import { applyMarketServerChange, submitMcpServerEndpoint } from './mcp-server-edit'

function makeHttpServer(overrides: Partial<MarketServer> = {}): MarketServer {
  return {
    id: 'manual-http-1',
    name: 'manual-http',
    title: 'Manual HTTP',
    source: 'manual',
    version: '1.0.0',
    spec: {
      type: 'http',
      transport: 'streamable-http',
      url: 'https://old.example.com/mcp',
      headers: [{ name: 'X-Token', value: 'old-token' }],
    },
    agents: 'all',
    on: true,
    ...overrides,
  }
}

describe('applyMarketServerChange', () => {
  it('returns ok with the updated server when persistence succeeds', async () => {
    const server = makeHttpServer()
    const write = vi.fn(async () => {})
    const onFailure = vi.fn()

    const result = await applyMarketServerChange({
      servers: [server],
      id: server.id,
      change: (current) => ({
        ...current,
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: 'https://new.example.com/mcp',
          headers: [{ name: 'X-Token', value: 'new-token' }],
        },
      }),
      write,
      formatError: (error) => (error instanceof Error ? error.message : String(error)),
      onFailure,
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.server.spec).toEqual({
        type: 'http',
        transport: 'streamable-http',
        url: 'https://new.example.com/mcp',
        headers: [{ name: 'X-Token', value: 'new-token' }],
      })
    }
    expect(write).toHaveBeenCalledTimes(1)
    expect(onFailure).not.toHaveBeenCalled()
  })

  it('reports failed without swallowing write errors and notifies onFailure', async () => {
    const server = makeHttpServer()
    const write = vi.fn(async () => {
      throw new Error('host disconnected')
    })
    const onFailure = vi.fn()

    const result = await applyMarketServerChange({
      servers: [server],
      id: server.id,
      change: (current) => ({ ...current, on: false }),
      write,
      formatError: (error) => (error instanceof Error ? error.message : String(error)),
      onFailure,
    })

    expect(result).toEqual({ ok: false, reason: 'failed', error: 'host disconnected' })
    expect(onFailure).toHaveBeenCalledWith(server, 'host disconnected')
  })

  it('reports missing without calling write or onFailure when the server is no longer kept', async () => {
    const write = vi.fn(async () => {})
    const onFailure = vi.fn()

    const result = await applyMarketServerChange({
      servers: [makeHttpServer({ id: 'other' })],
      id: 'manual-http-1',
      change: (current) => ({ ...current, agents: ['claude-code'] }),
      write,
      formatError: (error) => String(error),
      onFailure,
    })

    expect(result).toEqual({ ok: false, reason: 'missing' })
    expect(write).not.toHaveBeenCalled()
    expect(onFailure).not.toHaveBeenCalled()
  })
})

describe('submitMcpServerEndpoint', () => {
  it('skips checkMcp and success toast and records error when editServers fails', async () => {
    const server = makeHttpServer()
    const onCheck = vi.fn()
    const onSaved = vi.fn()
    const errors: (string | null)[] = []

    const ok = await submitMcpServerEndpoint({
      persist: () =>
        applyMarketServerChange({
          servers: [server],
          id: server.id,
          change: (current) => ({
            ...current,
            spec: {
              type: 'http',
              transport: 'streamable-http',
              url: 'https://updated.example.com/mcp',
              headers: [{ name: 'X-Custom', value: 'v2' }],
            },
          }),
          write: async () => {
            throw new Error('target host offline')
          },
          formatError: (error) => (error instanceof Error ? error.message : String(error)),
        }),
      onCheck,
      onSaved,
      onError: (message) => errors.push(message),
      formatFailure: (error) => `Failed: ${error}`,
      missingError: 'Server missing',
    })

    expect(ok).toBe(false)
    expect(onCheck).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()
    expect(errors).toEqual([null, 'Failed: target host offline'])
  })

  it('skips checkMcp and success toast and records missing error when server disappeared', async () => {
    const onCheck = vi.fn()
    const onSaved = vi.fn()
    const errors: (string | null)[] = []

    const ok = await submitMcpServerEndpoint({
      persist: async () => ({ ok: false, reason: 'missing' }),
      onCheck,
      onSaved,
      onError: (message) => errors.push(message),
      formatFailure: (error) => `Failed: ${error}`,
      missingError: 'Server missing',
    })

    expect(ok).toBe(false)
    expect(onCheck).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()
    expect(errors).toEqual([null, 'Server missing'])
  })

  it('triggers checkMcp and success toast and clears error when persistence succeeds', async () => {
    const server = makeHttpServer()
    const onCheck = vi.fn()
    const onSaved = vi.fn()
    const errors: (string | null)[] = []

    const ok = await submitMcpServerEndpoint({
      persist: () =>
        applyMarketServerChange({
          servers: [server],
          id: server.id,
          change: (current) => ({
            ...current,
            spec: {
              type: 'http',
              transport: 'streamable-http',
              url: 'https://updated.example.com/mcp',
              headers: [{ name: 'X-Custom', value: 'v2' }],
            },
          }),
          write: async () => {},
          formatError: (error) => String(error),
        }),
      onCheck,
      onSaved,
      onError: (message) => errors.push(message),
      formatFailure: (error) => `Failed: ${error}`,
      missingError: 'Server missing',
    })

    expect(ok).toBe(true)
    expect(onCheck).toHaveBeenCalledTimes(1)
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(errors).toEqual([null])
  })
})
