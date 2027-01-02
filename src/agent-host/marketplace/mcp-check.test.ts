import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { MarketServer } from '@shared/marketplace'
import type { Platform } from '@shared/platform'
import { checkMcp } from './mcp-check'

const dirs: string[] = []
const servers: http.Server[] = []
afterEach(async () => {
  await Promise.all([
    ...dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    ...servers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.closeAllConnections()
          srv.close(() => resolve())
        }),
    ),
  ])
})

// Answers each request with the next page, its tools given as the JSON the server writes.
const SERVER = `
const pages = JSON.parse(process.argv[2])
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  const at = Number(params?.cursor ?? 0)
  const next = at + 1 < pages.length ? ',"nextCursor":"' + (at + 1) + '"' : ''
  const result = method === 'initialize'
    ? JSON.stringify({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } })
    : '{"tools":' + pages[at] + next + '}'
  process.stdout.write('{"jsonrpc":"2.0","id":' + JSON.stringify(id) + ',"result":' + result + '}\\n')
})
`

async function check(pages: string[]) {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-mcp-check-'))
  dirs.push(dir)
  const file = path.join(dir, 'server.cjs')
  await writeFile(file, SERVER)
  const server: MarketServer = {
    id: 'manual:s',
    name: 's',
    title: 's',
    source: 'manual',
    version: null,
    spec: {
      type: 'stdio',
      command: process.execPath,
      args: [file, JSON.stringify(pages)],
      env: [],
    },
    agents: 'all',
    on: true,
  }
  let listed: readonly unknown[] | null = null
  const result = await checkMcp(server, new Map(), {
    env: process.env,
    home: dir,
    platform: process.platform as Platform,
    listed: (tools) => (listed = tools),
  })
  return { result, listed: JSON.stringify(listed) }
}

describe('checkMcp', () => {
  it('hands on the tools of every page as the server wrote them', async () => {
    const first =
      '{"name":"a","inputSchema":{"type":"object","properties":{"__proto__":{"type":"string"}}}}'
    const second = '{"name":"b","inputSchema":{"type":"object"}}'
    const { result, listed } = await check([`[${first}]`, `[${second}]`])
    expect(result).toMatchObject({ state: 'connected', tools: 2 })
    expect(listed).toBe(`[${first},${second}]`)
  })

  it('takes nothing from a server whose tools are not what the protocol says', async () => {
    const { result, listed } = await check(['[{"name":"a"}]'])
    expect(result).toMatchObject({ state: 'error' })
    expect(listed).toBe('null')
  })

  it('stops on a repeated cursor, keeps already-read tools deduplicated, and logs the server name only', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-mcp-check-loop-'))
    dirs.push(dir)
    const file = path.join(dir, 'loop.cjs')
    await writeFile(
      file,
      `
let calls = 0
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'loop', version: '1' } } }) + '\\n')
    return
  }
  calls++
  const cursor = params?.cursor
  const result = cursor === undefined
    ? { tools: [{ name: 'a', inputSchema: { type: 'object' } }], nextCursor: 'c1' }
    : cursor === 'c1' && calls < 10
      ? { tools: [{ name: 'a', inputSchema: { type: 'object' } }, { name: 'b', inputSchema: { type: 'object' } }], nextCursor: 'c1' }
      : { tools: [] }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
})
`,
    )
    const server: MarketServer = {
      id: 'manual:loopy',
      name: 'loopy-server',
      title: 'Loopy',
      source: 'manual',
      version: null,
      spec: {
        type: 'stdio',
        command: process.execPath,
        args: [file, '--secret-arg=super-secret-token'],
        env: [],
      },
      agents: 'all',
      on: true,
    }
    const logs: string[] = []
    let listed: readonly unknown[] | null = null
    const result = await checkMcp(server, new Map(), {
      env: process.env,
      home: dir,
      platform: process.platform as Platform,
      listed: (tools) => (listed = tools),
      log: (_level, message) => logs.push(message),
    })
    expect(result).toMatchObject({ state: 'connected', tools: 2 })
    expect((listed as Array<{ name: string }> | null)?.map((t) => t.name)).toEqual(['a', 'b'])
    expect(logs.some((msg) => msg.includes('loopy-server'))).toBe(true)
    expect(logs.every((msg) => !msg.includes('super-secret-token') && !msg.includes(file))).toBe(
      true,
    )
  })

  it('stops on empty pages with a nextCursor and keeps tools already collected', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-mcp-check-empty-'))
    dirs.push(dir)
    const file = path.join(dir, 'empty.cjs')
    await writeFile(
      file,
      `
let calls = 0
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'empty', version: '1' } } }) + '\\n')
    return
  }
  calls++
  const result = calls === 1
    ? { tools: [{ name: 'first', inputSchema: { type: 'object' } }], nextCursor: 'p2' }
    : { tools: [], nextCursor: 'p' + (calls + 1) }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
})
`,
    )
    const server: MarketServer = {
      id: 'manual:empty',
      name: 'empty-check-server',
      title: 'Empty',
      source: 'manual',
      version: null,
      spec: {
        type: 'stdio',
        command: process.execPath,
        args: [file],
        env: [],
      },
      agents: 'all',
      on: true,
    }
    const logs: string[] = []
    let listed: readonly unknown[] | null = null
    const result = await checkMcp(server, new Map(), {
      env: process.env,
      home: dir,
      platform: process.platform as Platform,
      listed: (tools) => (listed = tools),
      log: (_level, message) => logs.push(message),
    })
    expect(result).toMatchObject({ state: 'connected', tools: 1 })
    expect((listed as Array<{ name: string }> | null)?.map((t) => t.name)).toEqual(['first'])
    expect(logs.some((msg) => msg.includes('empty-check-server'))).toBe(true)
  })

  async function startHttp(
    handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
  ): Promise<string> {
    const srv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      handler(req, res, Buffer.concat(chunks).toString('utf8'))
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    servers.push(srv)
    return `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`
  }

  function httpServer(
    url: string,
    overrides: {
      id?: string
      name?: string
      source?: MarketServer['source']
      transport?: 'streamable-http' | 'sse'
      headers?: Extract<MarketServer['spec'], { type: 'http' }>['headers']
    } = {},
  ): MarketServer {
    return {
      id: overrides.id ?? 'manual:http-test',
      name: overrides.name ?? 'http-test',
      title: 'HTTP Test',
      source: overrides.source ?? 'manual',
      version: null,
      spec: {
        type: 'http',
        transport: overrides.transport ?? 'streamable-http',
        url,
        headers: overrides.headers ?? [],
      },
      agents: 'all',
      on: true,
    }
  }

  it('accepts JSON Schema 2020-12 boolean property sub-schemas while keeping raw tools and rejecting invalid ones', async () => {
    const rawTool =
      '{"name":"verge_pipeline_get","inputSchema":{"type":"object","properties":{"flag":false,"__proto__":true}},"outputSchema":{"type":"object","properties":{"pipeline":true,"blocked":false}}}'
    const url = await startHttp((req, res, body) => {
      if (req.headers.authorization !== 'Bearer tok-valid') return void res.writeHead(401).end()
      if (req.method !== 'POST') return void res.writeHead(405, { Allow: 'POST' }).end()
      const msg = JSON.parse(body) as { id?: number; method: string }
      if (msg.id === undefined) return void res.writeHead(202).end()
      const payload =
        msg.method === 'initialize'
          ? '{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"verge","version":"0.2.0"}}'
          : `{"tools":[${rawTool}]}`
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(`{"jsonrpc":"2.0","id":${JSON.stringify(msg.id)},"result":${payload}}`)
    })
    let listed: readonly unknown[] | null = null
    const logs: string[] = []
    const ok = await checkMcp(httpServer(url), new Map(), {
      env: process.env,
      home: tmpdir(),
      platform: process.platform as Platform,
      bearer: 'tok-valid',
      log: (_level, message) => logs.push(message),
      listed: (tools) => (listed = tools),
    })
    expect(ok).toMatchObject({ state: 'connected', tools: 1 })
    expect(JSON.stringify(listed)).toBe(`[${rawTool}]`)
    expect(({} as Record<string, unknown>).pipeline).toBeUndefined()

    const badUrl = await startHttp((req, res, body) => {
      if (req.method !== 'POST') return void res.writeHead(405).end()
      const msg = JSON.parse(body) as { id?: number; method: string }
      if (msg.id === undefined) return void res.writeHead(202).end()
      const payload =
        msg.method === 'initialize'
          ? '{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"bad","version":"1"}}'
          : '{"tools":[{"name":"bad","inputSchema":{"type":"object","properties":{"n":123}}}]}'
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(`{"jsonrpc":"2.0","id":${JSON.stringify(msg.id)},"result":${payload}}`)
    })
    let badListed: readonly unknown[] | null = null
    const badLogs: string[] = []
    const bad = await checkMcp(httpServer(badUrl), new Map(), {
      env: process.env,
      home: tmpdir(),
      platform: process.platform as Platform,
      log: (_level, message) => badLogs.push(message),
      listed: (tools) => (badListed = tools),
    })
    expect(bad).toMatchObject({ state: 'error', reason: 'cannot-connect' })
    expect(bad.state === 'error' && bad.detail).toBeTruthy()
    expect(badListed).toBeNull()
    expect(badLogs.some((msg) => msg.includes('http-test'))).toBe(true)
  })

  it('isolates background Streamable HTTP GET responses from POST error classification', async () => {
    let getHandled: (() => void) | undefined
    const getDone = new Promise<void>((resolve) => {
      getHandled = resolve
    })
    const url404 = await startHttp((req, res, body) => {
      if (req.method === 'GET') {
        res.writeHead(404).end('no sse')
        getHandled?.()
        return
      }
      const msg = JSON.parse(body) as { id?: number; method: string }
      if (msg.id === undefined) return void res.writeHead(202).end()
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 's', version: '1' },
            },
          }),
        )
        return
      }
      void getDone.then(() => {
        req.socket.destroy()
      })
    })
    const res404 = await checkMcp(httpServer(url404), new Map(), {
      env: process.env,
      home: tmpdir(),
      platform: process.platform as Platform,
    })
    expect(res404).toMatchObject({ state: 'error', reason: 'cannot-connect' })

    let postStarted: (() => void) | undefined
    const postReady = new Promise<void>((resolve) => {
      postStarted = resolve
    })
    const url500 = await startHttp((req, res, body) => {
      if (req.method === 'GET') {
        void postReady.then(() => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(': ok\n\n')
        })
        return
      }
      const msg = JSON.parse(body) as { id?: number; method: string }
      if (msg.id === undefined) return void res.writeHead(202).end()
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 's', version: '1' },
            },
          }),
        )
        return
      }
      res.writeHead(500)
      res.flushHeaders()
      postStarted?.()
      setTimeout(() => {
        res.end('boom')
      }, 30)
    })
    const res500 = await checkMcp(httpServer(url500), new Map(), {
      env: process.env,
      home: tmpdir(),
      platform: process.platform as Platform,
    })
    expect(res500).toStrictEqual({ state: 'error', reason: 'http', status: 500 })

    let bgRedirectedHit = false
    let bgRedirectDone: (() => void) | undefined
    const bgRedirectReady = new Promise<void>((resolve) => {
      bgRedirectDone = resolve
    })
    const urlBgRedirect = await startHttp((req, res, body) => {
      if (req.url === '/docs') {
        bgRedirectedHit = true
        res.writeHead(200).end('docs')
        return
      }
      if (req.method === 'GET') {
        res.writeHead(307, { Location: '/docs' }).end()
        bgRedirectDone?.()
        return
      }
      const msg = JSON.parse(body) as { id?: number; method: string }
      if (msg.id === undefined) return void res.writeHead(202).end()
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 's', version: '1' },
            },
          }),
        )
        return
      }
      void bgRedirectReady.then(() => {
        res.writeHead(401).end('expired')
      })
    })
    const resBgRedirect = await checkMcp(httpServer(urlBgRedirect), new Map(), {
      env: process.env,
      home: tmpdir(),
      platform: process.platform as Platform,
    })
    expect(resBgRedirect).toStrictEqual({ state: 'needs-sign-in' })
    expect(bgRedirectedHit).toBe(false)
  })

  it('blocks same-origin redirects, SSE policy blocks, and public private-DNS EACCES without detail while keeping local EACCES detail', async () => {
    let redirectedHit = false
    const redirectUrl = await startHttp((req, res) => {
      if (req.url === '/other') {
        redirectedHit = true
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
        return
      }
      res.writeHead(307, { Location: '/other' }).end()
    })
    const logs: string[] = []
    const redirected = await checkMcp(httpServer(redirectUrl), new Map(), {
      env: process.env,
      home: tmpdir(),
      platform: process.platform as Platform,
      bearer: 'tok-redirect-secret',
      log: (_level, message) => logs.push(message),
    })
    expect(redirected).toStrictEqual({ state: 'error', reason: 'cannot-connect' })
    expect(redirectedHit).toBe(false)
    expect(logs.length).toBeGreaterThan(0)

    const sseRedirectBlocked = await checkMcp(
      httpServer(redirectUrl, {
        id: 'manual:sse-redirect',
        source: 'manual',
        transport: 'sse',
      }),
      new Map(),
      {
        env: process.env,
        home: tmpdir(),
        platform: process.platform as Platform,
      },
    )
    expect(sseRedirectBlocked).toStrictEqual({ state: 'error', reason: 'cannot-connect' })
    expect(redirectedHit).toBe(false)

    const sseDnsBlocked = await checkMcp(
      httpServer('https://public.example.com/mcp', {
        id: 'io.example/sse-dns',
        source: 'registry',
        transport: 'sse',
      }),
      new Map(),
      {
        env: process.env,
        home: tmpdir(),
        platform: process.platform as Platform,
        publicFetch: async () => {
          throw Object.assign(new Error('Resolved to private address'), { code: 'EACCES' })
        },
      },
    )
    expect(sseDnsBlocked).toStrictEqual({ state: 'error', reason: 'cannot-connect' })

    const dnsBlocked = await checkMcp(
      httpServer('https://public.example.com/mcp', {
        id: 'io.example/dns',
        source: 'registry',
      }),
      new Map(),
      {
        env: process.env,
        home: tmpdir(),
        platform: process.platform as Platform,
        publicFetch: async () => {
          throw Object.assign(new Error('Resolved to private address'), { code: 'EACCES' })
        },
      },
    )
    expect(dnsBlocked).toStrictEqual({ state: 'error', reason: 'cannot-connect' })

    const localEacces = await checkMcp(httpServer('http://127.0.0.1:1/mcp'), new Map(), {
      env: process.env,
      home: tmpdir(),
      platform: process.platform as Platform,
      fetch: async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect EACCES 127.0.0.1:1'), { code: 'EACCES' }),
        })
      },
    })
    expect(localEacces).toMatchObject({ state: 'error', reason: 'cannot-connect' })
    expect(localEacces.state === 'error' ? localEacces.detail : '').toContain('EACCES')
  })

  it('redacts bearer tokens, fixed secrets, URL credentials, home paths, and control chars in logs and detail', async () => {
    const logs: string[] = []
    const res = await checkMcp(
      httpServer('http://127.0.0.1:1/mcp', {
        name: 'verge\r\nFAKE',
        headers: [{ name: 'X-Api-Key', value: 'fixed-secret-header-888' }],
      }),
      new Map(),
      {
        env: process.env,
        home: '/tmp/secret-home-alice',
        platform: 'linux',
        bearer: 'tok-bearer-secret-999',
        log: (_level, message) => logs.push(message),
        fetch: async () => {
          throw new TypeError('fetch failed', {
            cause: Object.assign(
              new Error(
                'connect ECONNREFUSED https://u:pw123@127.0.0.1 tok-bearer-secret-999 fixed-secret-header-888 /tmp/secret-home-alice\r\ninjected',
              ),
              { code: 'ECONNREFUSED' },
            ),
          })
        },
      },
    )
    expect(res).toMatchObject({ state: 'error', reason: 'cannot-connect' })
    const detail = res.state === 'error' ? (res.detail ?? '') : ''
    expect(detail).toContain('ECONNREFUSED')
    expect(logs.length).toBeGreaterThan(0)
    for (const text of [detail, ...logs]) {
      expect(text).not.toContain('tok-bearer-secret-999')
      expect(text).not.toContain('fixed-secret-header-888')
      expect(text).not.toContain('pw123')
      expect(text).not.toContain('/tmp/secret-home-alice')
      expect(text).not.toMatch(/[\r\n]/)
    }
  })
})
