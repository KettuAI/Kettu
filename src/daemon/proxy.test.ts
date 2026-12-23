import http, { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { proxiedFetch, resetDaemonProcessProxyForTests } from './proxy'

const servers: Server[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  resetDaemonProcessProxyForTests()
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))))
})

describe("the daemon's own requests", () => {
  it('goes direct to an address in a range of the list, and through the proxy elsewhere', async () => {
    const seen: string[] = []
    const server = createServer((req, res) => {
      seen.push(req.url ?? '')
      res.end('from the proxy')
    })
    servers.push(server)
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const send = proxiedFetch(() => ({ mode: 'custom', url, noProxy: '10.0.0.0/8' }), {})

    expect(await (await send('http://outside.test/a', {})).text()).toBe('from the proxy')
    expect(seen).toEqual(['http://outside.test/a'])

    const request = vi.spyOn(http, 'request').mockImplementation(() => {
      throw new Error('asked for directly')
    })
    await expect(send('http://10.1.2.3/b', {})).rejects.toThrow('asked for directly')
    expect(request.mock.calls[0]?.[1]).toMatchObject({ agent: false })
    expect(seen).toHaveLength(1)
  })
})
