// Files plugins download with `network.download`: only the granted addresses are reached, a body
// past 10 MB is refused, and the handle a download gives works once, for the plugin that made it,
// until it expires.

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pluginCallWaitMs } from '@shared/plugin-host'
import {
  PLUGIN_FILE_MAX_BYTES,
  PLUGIN_FILE_TTL_MS,
  PLUGIN_FILES_HELD_BYTES,
  PLUGIN_FILES_HELD_MAX,
  PluginFiles,
} from './files'
import { createPluginApi, type PluginApiDeps } from './functions'
import {
  createCustomBinaryTransport,
  networkDownload,
  type BinaryHttpRequest,
  type BinaryHttpTransport,
} from './network'

const A = 'p0123456789ab'
const B = 'pba9876543210'
const TG = ['network:api.telegram.org', 'bots.bridge']

function bytes(size: number, fill = 7): Uint8Array {
  return new Uint8Array(size).fill(fill)
}

function okTransport(body: Uint8Array = bytes(3)) {
  const sent: BinaryHttpRequest[] = []
  const transport: BinaryHttpTransport = vi.fn(async (request) => {
    sent.push(request)
    return { status: 200, headers: { 'content-type': 'image/jpeg' }, body: Buffer.from(body) }
  })
  return { transport, sent }
}

describe('the files a plugin holds', () => {
  it('hands a file back once, and only to the plugin that downloaded it', () => {
    const files = new PluginFiles()
    const { handle, size } = files.put(A, bytes(4))
    expect(size).toBe(4)
    expect(handle).toMatch(/^pf_[A-Za-z0-9_-]{32}$/)

    // Another plugin neither gets it nor uses it up.
    expect(files.has(B, handle)).toBe(false)
    expect(files.take(B, handle)).toBeNull()
    expect(files.take(A, handle)).toEqual(bytes(4))
    expect(files.take(A, handle)).toBeNull()
    expect(files.take(A, 'pf_not-a-handle')).toBeNull()
    expect(files.take(A, 42)).toBeNull()
    files.dispose()
  })

  it('lets a handle expire', () => {
    let now = 1_000
    const files = new PluginFiles({ now: () => now })
    const { handle } = files.put(A, bytes(1))
    now += PLUGIN_FILE_TTL_MS - 1
    expect(files.has(A, handle)).toBe(true)
    now += 1
    expect(files.take(A, handle)).toBeNull()
    files.dispose()
  })

  it('drops an expired file from memory on its own', () => {
    vi.useFakeTimers()
    try {
      const files = new PluginFiles()
      for (let i = 0; i < PLUGIN_FILES_HELD_MAX; i++) files.put(A, bytes(1))
      expect(() => files.assertRoom(A)).toThrow(/at most 10/)
      vi.advanceTimersByTime(PLUGIN_FILE_TTL_MS)
      expect(() => files.assertRoom(A)).not.toThrow()
    } finally {
      vi.useRealTimers()
    }
  })

  it('caps how many files and bytes one plugin holds, apart from other plugins', () => {
    const files = new PluginFiles()
    for (let i = 0; i < PLUGIN_FILES_HELD_MAX; i++) files.put(A, bytes(1))
    expect(() => files.put(A, bytes(1))).toThrow(/at most 10 downloaded files/)
    expect(() => files.put(B, bytes(1))).not.toThrow()
    files.clear(A)

    const big = PLUGIN_FILE_MAX_BYTES
    const fit = Math.floor(PLUGIN_FILES_HELD_BYTES / big)
    for (let i = 0; i < fit; i++) files.put(A, bytes(big))
    expect(() => files.put(A, bytes(big))).toThrow(/at most 64 MB/)
    expect(() => files.put(A, bytes(0))).toThrow(/1 byte to 10 MB/)
    expect(() => files.put(B, bytes(big + 1))).toThrow(/1 byte to 10 MB/)
    files.dispose()
  })

  it('lets go of what a plugin holds when it is cleared', () => {
    const files = new PluginFiles()
    const a = files.put(A, bytes(1))
    const b = files.put(B, bytes(1))
    files.clear(A)
    expect(files.take(A, a.handle)).toBeNull()
    expect(files.take(B, b.handle)).toEqual(bytes(1))
  })

  it('swaps the handles of a message for their bytes, or takes none when one fails', () => {
    const files = new PluginFiles()
    const one = files.put(A, bytes(2, 1))
    const two = files.put(A, bytes(2, 2))
    const foreign = files.put(B, bytes(2, 3))

    expect(() =>
      files.claimFiles(A, {
        text: 'hi',
        files: [
          { name: 'a.jpg', handle: one.handle },
          { name: 'b.jpg', handle: foreign.handle },
        ],
      }),
    ).toThrow(/unknown, already used or expired/)
    // Nothing was taken by the failed call, the other plugin's file included.
    expect(files.has(A, one.handle)).toBe(true)
    expect(files.has(B, foreign.handle)).toBe(true)

    const claimed = files.claimFiles(A, {
      text: 'hi',
      files: [
        { name: 'a.jpg', handle: one.handle },
        { name: 'note.txt', base64: 'aGk=' },
        { name: 'b.jpg', handle: two.handle },
      ],
    })
    expect(claimed).toEqual({
      text: 'hi',
      files: [
        { name: 'a.jpg', bytes: bytes(2, 1) },
        { name: 'note.txt', base64: 'aGk=' },
        { name: 'b.jpg', bytes: bytes(2, 2) },
      ],
    })
    expect(() => files.claimFiles(A, { files: [{ name: 'a.jpg', handle: one.handle }] })).toThrow(
      /already used/,
    )
    expect(files.claimFiles(A, { text: 'no files' })).toEqual({ text: 'no files' })
    files.dispose()
  })

  it('rejects duplicate handles in one claimFiles call atomically without taking any file', () => {
    const files = new PluginFiles()
    const one = files.put(A, bytes(2, 1))
    const two = files.put(A, bytes(2, 2))

    expect(() =>
      files.claimFiles(A, {
        text: 'dup',
        files: [
          { name: 'a.jpg', handle: one.handle },
          { name: 'b.jpg', handle: two.handle },
          { name: 'c.jpg', handle: one.handle },
        ],
      }),
    ).toThrow(/unknown, already used or expired/)

    // Neither handle was consumed by the rejected call, so a valid retry succeeds.
    expect(files.has(A, one.handle)).toBe(true)
    expect(files.has(A, two.handle)).toBe(true)
    expect(
      files.claimFiles(A, {
        text: 'ok',
        files: [
          { name: 'a.jpg', handle: one.handle },
          { name: 'b.jpg', handle: two.handle },
        ],
      }),
    ).toEqual({
      text: 'ok',
      files: [
        { name: 'a.jpg', bytes: bytes(2, 1) },
        { name: 'b.jpg', bytes: bytes(2, 2) },
      ],
    })
    files.dispose()
  })
})

describe('network.download', () => {
  let server: Server | null = null
  afterEach(async () => {
    server?.closeAllConnections()
    if (server) await new Promise((resolve) => server!.close(resolve))
    server = null
  })

  it('reaches only the domains and origins network.fetch may reach', async () => {
    const files = new PluginFiles()
    const { transport, sent } = okTransport()
    const customSent: string[] = []
    const call = networkDownload(transport, {
      files,
      customOrigins: (id) => (id === A ? ['http://127.0.0.1:8787'] : []),
      customTransport: async (request) => {
        customSent.push(request.url.href)
        return { status: 200, headers: {}, body: Buffer.from('ok') }
      },
    })
    const run = (url: string, permissions: string[] = TG, pluginId = A) =>
      call.run({ pluginId, permissions }, [url])

    for (const url of [
      'https://evil.example.com/file',
      'https://api.telegram.org.evil.net/file',
      'http://api.telegram.org/file',
      'https://api.telegram.org:8443/file',
      'https://user:pw@api.telegram.org/file',
      'http://127.0.0.1:8787/file',
    ]) {
      await expect(run(url)).rejects.toThrow()
    }
    // A configured origin needs network.custom, and is another plugin's origin for nobody else.
    await expect(run('http://127.0.0.1:8787/file', ['network.custom'], B)).rejects.toThrow()
    await expect(run('http://127.0.0.1:9999/file', ['network.custom'])).rejects.toThrow()
    expect(sent).toHaveLength(0)
    expect(customSent).toHaveLength(0)

    await run('https://api.telegram.org/file/bot1:x/photos/a.jpg')
    expect(sent[0]!.url.href).toBe('https://api.telegram.org/file/bot1:x/photos/a.jpg')
    expect(sent[0]!.maxBytes).toBe(PLUGIN_FILE_MAX_BYTES)
    expect(sent[0]!.headers).toEqual({ 'user-agent': 'Kettu', 'accept-encoding': 'identity' })
    await run('http://127.0.0.1:8787/file', ['network.custom'])
    expect(customSent).toEqual(['http://127.0.0.1:8787/file'])
    files.dispose()
  })

  it('is a GET that keeps the body on the host and hands back a handle', async () => {
    const files = new PluginFiles()
    const { transport } = okTransport(bytes(5))
    const call = networkDownload(transport, { files })
    const url = 'https://api.telegram.org/file/bot1:x/a.jpg'
    const ctx = { pluginId: A, permissions: TG }

    await expect(call.run(ctx, [url, { method: 'POST' }])).rejects.toThrow(/GET/)
    await expect(call.run(ctx, [url, { body: 'x' }])).rejects.toThrow(/no body/)
    await expect(call.run(ctx, [url, { headers: { Host: 'x' } }])).rejects.toThrow(/set by Kettu/)
    await expect(call.run(ctx, [url, { timeoutMs: 999 }])).rejects.toThrow(/timeoutMs/)

    const res = (await call.run(ctx, [url, { headers: { Authorization: 'Bearer t' } }])) as {
      status: number
      headers: Record<string, string>
      file: { handle: string; size: number }
      body: string
    }
    expect(res).toMatchObject({ status: 200, headers: { 'content-type': 'image/jpeg' }, body: '' })
    expect(res.file.size).toBe(5)
    expect(files.take(A, res.file.handle)).toEqual(bytes(5))
    files.dispose()
  })

  it('hands back the start of an error body and holds nothing for it', async () => {
    const files = new PluginFiles()
    const call = networkDownload(
      async () => ({ status: 404, headers: {}, body: Buffer.from('x'.repeat(10_000)) }),
      { files },
    )
    const res = (await call.run({ pluginId: A, permissions: TG }, [
      'https://api.telegram.org/file/x',
    ])) as { file: unknown; body: string }
    expect(res.file).toBeNull()
    expect(res.body).toHaveLength(4096)
    files.dispose()
  })

  it('refuses a body past 10 MB, streamed or announced', async () => {
    const files = new PluginFiles()
    let announce = false
    server = createServer((_request, response) => {
      const size = PLUGIN_FILE_MAX_BYTES + 1
      response.on('error', () => {})
      if (announce) response.setHeader('content-length', String(size))
      response.writeHead(200)
      const chunk = Buffer.alloc(1024 * 1024, 1)
      let left = size
      const write = (): void => {
        while (left > 0) {
          const part = left >= chunk.length ? chunk : chunk.subarray(0, left)
          left -= part.length
          if (!response.write(part)) return void response.once('drain', write)
        }
        response.end()
      }
      write()
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const call = networkDownload(okTransport().transport, {
      files,
      customOrigins: () => [origin],
      customTransport: createCustomBinaryTransport(),
    })
    const run = () => call.run({ pluginId: A, permissions: ['network.custom'] }, [`${origin}/big`])

    await expect(run()).rejects.toThrow(/larger than/)
    announce = true
    await expect(run()).rejects.toThrow(/larger than/)
    expect(() => files.assertRoom(A)).not.toThrow()
    files.dispose()
  })

  it('waits as long as the download may take', () => {
    expect(pluginCallWaitMs('network.download', ['https://x'])).toBe(65_000)
    expect(pluginCallWaitMs('network.download', ['https://x', { timeoutMs: 10_000 }])).toBe(30_000)
    expect(pluginCallWaitMs('network.fetch', ['https://x'])).toBe(30_000)
    expect(pluginCallWaitMs('network.fetch', ['https://x', { timeoutMs: 40_000 }])).toBe(45_000)
    expect(pluginCallWaitMs('storage.get', ['k', { timeoutMs: 60_000 }])).toBe(30_000)
    expect(pluginCallWaitMs('process.run', [{ command: 'ls' }])).toBe(75_000)
    expect(pluginCallWaitMs('process.run', [{ timeoutMs: 600_000 }])).toBe(615_000)
    expect(pluginCallWaitMs('process.run', [{ timeoutMs: Infinity }])).toBe(615_000)
    expect(pluginCallWaitMs('git.push', [])).toBe(300_000)
  })
})

describe('files through the plugin API', () => {
  function api(inbound: (pluginId: string, message: unknown) => Promise<unknown>) {
    const files = new PluginFiles()
    const deps = {
      locale: () => 'en',
      colorMode: () => null,
      sessions: {},
      own: {},
      channels: { answer: () => '' },
      files,
      binaryTransport: okTransport(bytes(6, 9)).transport,
      bots: {
        list: () => null,
        inbound,
        channelStatus: () => null,
        credentials: () => ({}),
      },
    } as unknown as PluginApiDeps
    const calls = createPluginApi(deps)
    // As the client calls them, so a call that throws at once is a rejection too.
    const call = async (name: string, pluginId: string, permissions: string[], args: unknown[]) =>
      calls[name]!.run({ pluginId, permissions }, args)
    return { call, files }
  }

  it('lets bots.inbound take a download by its handle, for its plugin alone', async () => {
    const seen: { pluginId: string; message: unknown }[] = []
    const { call, files } = api(async (pluginId, message) => {
      seen.push({ pluginId, message })
      return { accepted: true, action: 'routed' }
    })
    const downloaded = (await call('network.download', A, TG, [
      'https://api.telegram.org/file/bot1:x/a.jpg',
    ])) as { file: { handle: string } }
    const message = {
      channel: 'telegram',
      text: 'look',
      files: [{ name: 'photo.jpg', handle: downloaded.file.handle }],
    }

    await expect(call('bots.inbound', B, ['bots.bridge'], [message])).rejects.toThrow(
      /unknown, already used or expired/,
    )
    expect(seen).toHaveLength(0)

    await call('bots.inbound', A, ['bots.bridge'], [message])
    expect(seen[0]).toEqual({
      pluginId: A,
      message: {
        channel: 'telegram',
        text: 'look',
        files: [{ name: 'photo.jpg', bytes: bytes(6, 9) }],
      },
    })
    await expect(call('bots.inbound', A, ['bots.bridge'], [message])).rejects.toThrow(
      /already used/,
    )
    files.dispose()
  })
})
