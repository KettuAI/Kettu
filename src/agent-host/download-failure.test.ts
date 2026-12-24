// What a failed download says to the user and to the log. Nothing is installed: the addresses do
// not exist, and what answers in their place is a server or a proxy of the test's own.
import { createServer as createHttpServer } from 'node:http'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installArchive } from './archive-install'
import { failureDetail, failureWords, isDownloadError } from './download-failure'
import { setLocale } from './i18n'
import { fetchBundle } from './marketplace/bundles'
import { proxyFetch, type Fetch } from './proxy-fetch'

const URL_ = 'https://downloads.example.com/agent/1.0.0/agent.tar.gz?token=abc'
const servers: Server[] = []
const dirs: string[] = []

afterEach(async () => {
  setLocale('en')
  vi.restoreAllMocks()
  for (const server of servers.splice(0)) server.close()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function listen(server: Server): Promise<number> {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

/** A port nothing listens on any longer. */
async function closedPort(): Promise<number> {
  const server = createServer()
  const port = await listen(server)
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** A fetch without a proxy that fails as the platform's does, for `code` in its cause. */
function failing(code: string, more: object = {}): Fetch {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    const cause = Object.assign(new Error(`connect ${code} 192.0.2.1:443`), { code, ...more })
    throw new TypeError('fetch failed', { cause })
  })
  return proxyFetch(() => ({}), 'linux')
}

const through = (proxy: string): Fetch => proxyFetch(() => ({ HTTPS_PROXY: proxy }), 'linux')

async function install(fetch: Fetch): Promise<Error> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-download-failure-'))
  dirs.push(root)
  return installArchive({
    root,
    agentId: 'fake-agent',
    version: '1.0.0',
    url: URL_,
    cmd: './agent',
    platform: 'linux',
    env: {},
    timeoutMs: 20_000,
    fetch,
  }).then(
    () => expect.unreachable('nothing can be installed'),
    (error: Error) => error,
  )
}

describe('an agent that cannot be downloaded', () => {
  it('says in both languages which of three things went wrong', async () => {
    const port = await closedPort()
    const ways: [() => Fetch, string, string][] = [
      [
        () => failing('EHOSTUNREACH'),
        'agent.tar.gz could not be downloaded: downloads.example.com could not be reached. No proxy was used.',
        '无法下载 agent.tar.gz：连不上 downloads.example.com。没有使用代理。',
      ],
      [
        () => through(`http://someone:secret@127.0.0.1:${port}`),
        `agent.tar.gz could not be downloaded: the proxy 127.0.0.1:${port} did not answer, so downloads.example.com could not be reached.`,
        `无法下载 agent.tar.gz：代理 127.0.0.1:${port} 没有回应，所以连不上 downloads.example.com。`,
      ],
      [
        () => failing('ENOTFOUND', { hostname: 'downloads.example.com' }),
        'agent.tar.gz could not be downloaded: no address was found for the name downloads.example.com. No proxy was used.',
        '无法下载 agent.tar.gz：找不到域名 downloads.example.com。没有使用代理。',
      ],
    ]
    for (const [make, english, chinese] of ways) {
      const fetch = make()
      setLocale('en')
      const error = await install(fetch)
      expect(error.message).toBe(english)
      expect(isDownloadError(error)).toBe(true)
      setLocale('zh-CN')
      expect((await install(fetch)).message).toBe(chinese)
    }
  })

  it.each([
    ['ECONNREFUSED', 'downloads.example.com refused the connection.'],
    ['ECONNRESET', 'downloads.example.com closed the connection before everything had arrived.'],
    ['UND_ERR_CONNECT_TIMEOUT', 'downloads.example.com did not answer in time.'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'the certificate of downloads.example.com was not accepted.'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 'the certificate of downloads.example.com was not accepted.'],
    ['EPROTO', 'downloads.example.com could not be reached.'],
  ])('words %s', async (code, words) => {
    const { message } = await install(failing(code))
    expect(message).toBe(`agent.tar.gz could not be downloaded: ${words} No proxy was used.`)
  })

  it('tells a proxy that refuses the host from one that does not answer', async () => {
    const proxy = createHttpServer()
    proxy.on('connect', (_request, socket: Socket) =>
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'),
    )
    const port = await listen(proxy)
    const { message } = await install(through(`http://someone:secret@127.0.0.1:${port}`))
    expect(message).toBe(
      `agent.tar.gz could not be downloaded: the proxy 127.0.0.1:${port} did not connect to downloads.example.com.`,
    )
  })
})

it('says that a download broke off, and which way it went', async () => {
  const server = createHttpServer((_request, response) => {
    response.writeHead(200, { 'content-length': '1000' })
    response.write('some', () => response.destroy())
  })
  const port = await listen(server)
  const direct = proxyFetch(() => ({}), 'linux')
  const answer = await direct(`http://127.0.0.1:${port}/a`)
  const error: unknown = await answer.text().catch((e: unknown) => e)
  expect(failureWords(error, 'http://127.0.0.1/a', answer).message).toBe(
    `127.0.0.1:${port} closed the connection before everything had arrived. No proxy was used.`,
  )

  const viaProxy = proxyFetch(() => ({ HTTP_PROXY: `http://a:b@127.0.0.1:${port}` }), 'linux')
  const proxied = await viaProxy('http://downloads.example.com/a')
  const second: unknown = await proxied.text().catch((e: unknown) => e)
  expect(failureWords(second, 'http://downloads.example.com/a', proxied).message).toBe(
    `downloads.example.com closed the connection before everything had arrived. The proxy 127.0.0.1:${port} was used.`,
  )
})

it('tells the page of a bundle that failed on the network', async () => {
  const error = await fetchBundle(failing('ECONNREFUSED'), URL_, '0'.repeat(64), 1000).catch(
    (e: unknown) => e,
  )
  expect(error).toMatchObject({ code: 'unavailable', data: { network: true } })
  expect((error as Error).message).toContain('downloads.example.com refused the connection.')
  expect((error as Error).message).not.toMatch(/fetch failed|token/)
})

it('leaves a failure of the disk in its own words', () => {
  const error = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
  expect(failureWords(error, URL_)).toEqual({
    message: 'ENOSPC: no space left on device',
    log: 'ENOSPC: no space left on device',
    network: false,
  })
})

it('keeps every cause for the log, without the sign-in of a proxy', () => {
  const tries = new AggregateError([
    Object.assign(new Error('connect ECONNREFUSED 192.0.2.1:443'), { code: 'ECONNREFUSED' }),
    new Error('tunnel via http://someone:secret@proxy.example.com failed'),
  ])
  const detail = failureDetail(new TypeError('fetch failed', { cause: tries }))
  expect(detail).toContain('TypeError: fetch failed')
  expect(detail).toContain('connect ECONNREFUSED 192.0.2.1:443 [ECONNREFUSED]')
  expect(detail).toContain('proxy.example.com')
  expect(detail).not.toContain('secret')
})
