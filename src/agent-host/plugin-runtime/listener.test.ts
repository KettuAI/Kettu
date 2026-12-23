// Who may send a request to a plugin's listener: a program that has its whole address, and no web
// page, whatever name led it here.

import http from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { redactLogText } from '@shared/log/process-log'
import { PLUGIN_REQUEST_EVENT } from '@shared/plugin-events'
import type { PluginHostParts } from '../host/plugin-domains'
import { tempFolder } from '../testing/temp'
import { listenDomain } from './domains/listen'
import { PluginFiles } from './files'
import type { ListenerRequest } from './listener'

const PLUGIN = 'p0123456789ab'

interface Answer {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

/** A request as sent, `Host` and `Origin` included, which `fetch` would not let through. */
function send(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  method = 'GET',
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, path, method, headers, agent: false },
      (response) => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => (body += chunk))
        response.on('end', () =>
          resolve({ status: response.statusCode!, headers: response.headers, body }),
        )
      },
    )
    request.on('error', reject)
    request.end()
  })
}

describe('a listener of a plugin', () => {
  const ends: (() => void)[] = []
  afterEach(() => {
    for (const end of ends.splice(0)) end()
  })

  async function setup() {
    const folder = await tempFolder('kettu-listener-')
    const asked: ListenerRequest[] = []
    const state = { lan: false }
    const parts = {
      plugins: { folderOf: () => folder, listensOnLan: () => state.lan },
      downloads: new PluginFiles(),
      pluginHost: {
        hookReply: async (_: string, event: string, request: ListenerRequest) => {
          expect(event).toBe(PLUGIN_REQUEST_EVENT)
          asked.push(request)
          return { answers: [{ body: 'answered' }], errors: [] }
        },
        recordLog: () => {},
      },
      activity: { record: () => {} },
      hub: { broadcast: () => {} },
      log: () => {},
    } as unknown as PluginHostParts
    const domain = listenDomain(() => parts)
    ends.push(() => domain.stopped!(PLUGIN))
    const listen = async (options: object = {}) => {
      const { run } = domain.calls['network.listen']!
      const context = { pluginId: PLUGIN, permissions: ['network.listen'] }
      const { url, port } = (await run(context, [{ name: 'Hook', ...options }])) as {
        url: string
        port: number
      }
      return { url, port, path: new URL(url).pathname }
    }
    return { domain, listen, asked, state }
  }

  it('answers only under its whole address', async () => {
    const { listen, asked } = await setup()
    const { port, path } = await listen()
    expect(path).toMatch(/^\/[A-Za-z0-9_-]{32}$/)
    expect(await send(port, `${path}/a/b?x=1`)).toMatchObject({ status: 200, body: 'answered' })
    expect(asked[0]).toMatchObject({ path: '/a/b', search: '?x=1', query: { x: '1' } })
    for (const wrong of ['/', '/guess', path.slice(0, -1), `${path}x`, `/x${path}`]) {
      expect((await send(port, wrong)).status, wrong).toBe(404)
    }
    expect(asked).toHaveLength(1)
  })

  it('has its secret masked in the logs, after it closed too', async () => {
    const { domain, listen } = await setup()
    const { url, path } = await listen()
    expect(redactLogText(`Listening on ${url}`)).not.toContain(path.slice(1))
    domain.stopped!(PLUGIN)
    expect(redactLogText(`Was on ${url}`)).not.toContain(path.slice(1))
  })

  it('refuses a name that is not its own, as one a site had lead here is', async () => {
    const { listen, asked } = await setup()
    const { port, path } = await listen({ hosts: ['hooks.example.com'] })
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, 'hooks.example.com']) {
      expect((await send(port, path, { host })).status, host).toBe(200)
    }
    const refused = [
      'evil.example',
      `evil.example:${port}`,
      `127.0.0.1.evil.example:${port}`,
      '127.0.0.1',
      `192.168.1.5:${port}`,
      `localhost:${port}@evil.example`,
    ]
    for (const host of refused) {
      expect((await send(port, path, { host })).status, host).toBe(403)
    }
    expect(asked).toHaveLength(3)
  })

  it('refuses the page of a site the plugin did not name, and lets the ones it did read it', async () => {
    const { listen, asked } = await setup()
    const { port, path } = await listen({ origins: ['https://app.example.com'] })
    const pages: Record<string, string>[] = [
      { origin: 'https://evil.example' },
      { origin: 'null' },
      { origin: 'https://app.example.com.evil.example' },
      { origin: `http://localhost:${port + 1}` },
      { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
      { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' },
    ]
    for (const headers of pages) {
      const { status, headers: got } = await send(port, path, headers, 'POST')
      expect(status, JSON.stringify(headers)).toBe(403)
      expect(got['access-control-allow-origin']).toBeUndefined()
    }
    expect(asked).toHaveLength(0)

    const origin = 'https://app.example.com'
    const asks = { origin, 'access-control-request-method': 'PUT' }
    expect(await send(port, path, asks, 'OPTIONS')).toMatchObject({
      status: 204,
      headers: { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'PUT' },
    })
    expect(await send(port, path, { origin }, 'PUT')).toMatchObject({
      status: 200,
      headers: { 'access-control-allow-origin': origin },
    })
    // Back from a sign-in page, which is a link and not a request of that page.
    const link = {
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
    }
    expect((await send(port, `${path}/callback?code=1`, link)).status).toBe(200)
    expect(asked).toHaveLength(2)
  })

  it('is on this computer alone until the user opens it, and ends with the plugin', async () => {
    const { domain, listen, state } = await setup()
    const { url, port, path } = await listen()
    expect(domain.page!(PLUGIN).listeners).toMatchObject([{ address: url, lanAddress: null }])
    const name = { host: `192.168.1.5:${port}` }
    expect((await send(port, path, name)).status).toBe(403)
    state.lan = true
    await domain.changed!(PLUGIN, 'lan')
    expect((await send(port, path)).status).toBe(200)
    // Open to the network, it is still reached only under this computer's own names.
    expect((await send(port, path, name)).status).toBe(403)

    domain.stopped!(PLUGIN)
    await expect
      .poll(() =>
        send(port, path).then(
          () => 'open',
          () => 'closed',
        ),
      )
      .toBe('closed')
    expect(domain.page!(PLUGIN).listeners).toEqual([])
    expect(await listen()).toMatchObject({ url })
  })
})
