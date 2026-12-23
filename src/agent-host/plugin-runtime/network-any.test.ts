// `network:*`: any public address, and nothing on this computer or a private network, whichever way
// a request would get there; and bodies in parts.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, LookupFunction } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginFiles } from './files'
import { createHttpOpener } from './http-open'
import { PluginLives } from './lives'
import { networkFetch, publicLookup, type HttpRequest, type HttpResponse } from './network'
import { openCalls } from './network-open'
import { PluginStreams } from './streams'

const PLUGIN = 'p0123456789ab'
const ANY = ['network:*']

/** How this computer, private networks and a cloud's metadata can be written in an address. */
const CLOSED_HOSTS = [
  '127.0.0.1',
  '2130706433',
  '0x7f.1',
  '0.0.0.0',
  'localhost',
  'app.localhost',
  '10.0.0.1',
  '172.16.0.1',
  '192.168.1.1',
  '100.64.0.1',
  '169.254.169.254',
  'metadata.google.internal',
  'printer.local',
  '[::1]',
  '[::]',
  '[fd00::1]',
  '[fe80::1]',
  '[::ffff:127.0.0.1]',
  '[::ffff:a9fe:a9fe]',
  '[64:ff9b::10.0.0.1]',
]

const CLOSED_ADDRESSES = [
  '127.0.0.1',
  '10.1.2.3',
  '172.31.0.1',
  '192.168.0.10',
  '169.254.169.254',
  '100.100.100.200',
  '0.0.0.0',
  '::1',
  '::',
  'fd12:3456::1',
  'fe80::1',
  '::ffff:127.0.0.1',
  '::ffff:10.0.0.1',
  '64:ff9b::a00:1',
]

describe('a plugin that may reach any address', () => {
  function answering(answers: Record<string, Partial<HttpResponse>>) {
    const sent: HttpRequest[] = []
    const transport = vi.fn(async (request: HttpRequest) => {
      sent.push(request)
      return { status: 200, headers: {}, body: 'ok', ...answers[request.url.href] }
    })
    const run = (
      url: string,
      init: unknown = {},
      permissions: string[] = ANY,
      customOrigins: string[] = [],
    ) =>
      networkFetch(transport, {
        customOrigins: () => customOrigins,
        customTransport: transport,
      }).run({ pluginId: PLUGIN, permissions }, [url, init]) as Promise<
        HttpResponse & { url?: string }
      >
    return { run, sent }
  }
  const to = (location: string, status = 302) => ({ status, headers: { location } })

  it('reaches no address on this computer or a private network, however it is written', async () => {
    const { run, sent } = answering({})
    await run('http://example.com:8080/')
    for (const host of CLOSED_HOSTS) {
      await expect(run(`http://${host}/`), host).rejects.toThrow('private network')
    }
    expect(sent).toHaveLength(1)
  })

  it('follows a redirect only to an address it could have asked for itself', async () => {
    for (const host of CLOSED_HOSTS) {
      const { run, sent } = answering({ 'https://example.com/': to(`http://${host}/secret`) })
      await expect(run('https://example.com/'), host).rejects.toThrow('redirects elsewhere')
      expect(sent).toHaveLength(1)
    }
    const { run, sent } = answering({
      'https://example.com/': to('/next'),
      'https://example.com/next': to('http://127.0.0.1:4000/typed'),
    })
    const typed = ['http://127.0.0.1:4000']
    await expect(run('https://example.com/', {}, ANY, typed)).rejects.toThrow('private network')
    const permissions = [...ANY, 'network.custom']
    expect(await run('https://example.com/', {}, permissions, typed)).toMatchObject({
      body: 'ok',
      url: 'http://127.0.0.1:4000/typed',
    })
    expect(sent.at(-1)!.url.href).toBe('http://127.0.0.1:4000/typed')
  })

  it('follows none with a permission for one domain, even where it could', async () => {
    const { run, sent } = answering({ 'https://example.com/': to('https://example.com/next') })
    const permissions = ['network:example.com']
    expect(await run('https://example.com/', {}, permissions)).toMatchObject({ status: 302 })
    expect(sent).toHaveLength(1)
    await run('https://example.com/', { redirect: 'follow' }, permissions)
    expect(sent).toHaveLength(3)
  })

  it('takes a sign-in to no other origin, and a body only where the redirect says so', async () => {
    const { run, sent } = answering({
      'https://example.com/a': to('https://example.com/b', 307),
      'https://example.com/b': to('https://other.example.org/c', 303),
    })
    await run('https://example.com/a', {
      method: 'POST',
      headers: { Authorization: 'Bearer secret', 'X-Trace': '1' },
      body: 'hello',
    })
    expect(sent.map(({ method, body }) => [method, body])).toEqual([
      ['POST', 'hello'],
      ['POST', 'hello'],
      ['GET', null],
    ])
    expect(sent.map(({ headers }) => headers.authorization)).toEqual([
      'Bearer secret',
      'Bearer secret',
      undefined,
    ])
    expect(sent[2]!.headers['x-trace']).toBe('1')
  })

  it('gives up on addresses that send it round in circles', async () => {
    const { run, sent } = answering({ 'https://example.com/': to('https://example.com/') })
    await expect(run('https://example.com/')).rejects.toThrow('more than 10 times')
    expect(sent).toHaveLength(11)
  })
})

describe('bodies in parts', () => {
  const servers: Server[] = []
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections()
      server.close()
    }
  })

  /** A server under public names, whose own lookup is the real one but for what `names` says. */
  async function setup(
    answer: (request: IncomingMessage, response: ServerResponse) => void,
    names: Record<string, () => string> = {},
  ) {
    const hits: string[] = []
    const server = createServer((request, response) => {
      hits.push(`${request.method} http://${request.headers.host}${request.url}`)
      answer(request, response)
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const checked = publicLookup((hostname, _, callback) => {
      const address = names[hostname]!()
      callback(null, [{ address, family: address.includes(':') ? 6 : 4 }])
    })
    // The one name that stands for a server on the internet.
    const lookup: LookupFunction = (hostname, options, callback) =>
      hostname !== 'public.example.com'
        ? checked(hostname, options, callback)
        : options.all
          ? callback(null, [{ address: '127.0.0.1', family: 4 }])
          : callback(null, '127.0.0.1', 4)
    const streams = new PluginStreams()
    const lives = new PluginLives()
    const files = new PluginFiles()
    const open = createHttpOpener({ allowHttp: true, lookup })
    const calls = { ...streams.calls(), ...openCalls(() => ({ open, streams, lives, files })) }
    const call = <T>(name: string, ...args: unknown[]): Promise<T> =>
      calls[name]!.run({ pluginId: PLUGIN, permissions: ANY }, args) as Promise<T>
    return {
      base: `http://public.example.com:${port}`,
      port,
      hits,
      call,
      calls,
      streams,
      lives,
      files,
    }
  }

  it('reaches no name that resolves to a private address, also after a redirect', async () => {
    let address = ''
    const { base, port, hits, call } = await setup(
      (_, response) => {
        response.writeHead(302, { location: `http://rebound.example.com:${port}/inside` })
        response.end()
      },
      { 'rebound.example.com': () => address },
    )
    for (address of CLOSED_ADDRESSES) {
      const direct = call('network.open', `http://rebound.example.com:${port}/`)
      await expect(direct, address).rejects.toThrow('private network')
      await expect(call('network.open', base), address).rejects.toThrow('private network')
    }
    expect(new Set(hits)).toEqual(new Set([`GET ${base}/`]))
  })

  it('reads an answer as it comes, text by whole characters, and to its end', async () => {
    const fox = Buffer.from('🦊')
    let end = (): void => {}
    const { base, call } = await setup((_, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(Buffer.concat([Buffer.from('data: '), fox.subarray(0, 2)]))
      end = () => response.end(Buffer.concat([fox.subarray(2), Buffer.from('\n\n')]))
    })
    const { handle, status, url } = await call<Record<string, string>>('network.open', base)
    expect([status, url]).toEqual([200, `${base}/`])
    expect(await call('network.read', handle)).toEqual({ data: 'data: ', done: false })
    end()
    let text = ''
    for (let done = false; !done;) {
      const part = await call<{ data: string; done: boolean }>('network.read', handle)
      text += part.data
      done = part.done
    }
    expect(text).toBe('🦊\n\n')
    await expect(call('network.read', handle)).rejects.toThrow('has ended')
  })

  it('writes a request in parts, and sends a downloaded file without showing it', async () => {
    const got: string[] = []
    const { base, call, files } = await setup((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => (body += chunk))
      request.on('end', () => {
        got.push(body)
        response.end(`${body.length}`)
      })
    })
    const started = await call<{ handle: string }>('network.start', base, { size: 6 })
    await call('network.write', started.handle, 'one')
    await expect(call('network.finish', started.handle)).rejects.toThrow('3 of the 6 bytes')
    await expect(call('network.write', started.handle, 'too long')).rejects.toThrow('goes past')
    await call('network.write', started.handle, Buffer.from('two').toString('base64'), {
      encoding: 'base64',
    })
    expect(await call('network.finish', started.handle)).toMatchObject({ status: 200 })
    expect(await call('network.read', started.handle)).toEqual({ data: '6', done: true })

    const { handle } = files.put(PLUGIN, new Uint8Array(Buffer.from('a file')))
    await call('network.open', base, { method: 'PUT', body: { handle } })
    expect(got).toEqual(['onetwo', 'a file'])
    const again = call('network.open', base, { method: 'PUT', body: { handle } })
    await expect(again).rejects.toThrow('already used')
  })

  it('belongs to the plugin that opened it, and ends with it', async () => {
    const closed = Promise.withResolvers<void>()
    const { base, call, calls, streams, lives } = await setup((request, response) => {
      response.write('first')
      request.on('close', () => closed.resolve())
    })
    const { handle } = await call<{ handle: string }>('network.open', base)
    const other = { pluginId: 'p00000000000a', permissions: ANY }
    await expect(calls['network.read']!.run(other, [handle])).rejects.toThrow('unknown')
    await calls['network.close']!.run(other, [handle])
    expect(await call('network.read', handle)).toEqual({ data: 'first', done: false })
    lives.end(PLUGIN)
    streams.end(PLUGIN)
    await closed.promise
    await expect(call('network.read', handle)).rejects.toThrow('has ended')
  })
})
