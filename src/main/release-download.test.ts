import { createHash } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { download } from '../../tools/install/download.mjs'

const FILE = Buffer.from('the file')
const SHA256 = createHash('sha256').update(FILE).digest('hex')

type Answer = (res: http.ServerResponse) => void

const status =
  (code: number, headers: http.OutgoingHttpHeaders = {}): Answer =>
  (res) =>
    res.writeHead(code, headers).end()
const file: Answer = (res) => res.writeHead(200).end(FILE)
const silent: Answer = () => {}
const halfway: Answer = (res) => {
  res.writeHead(200, { 'content-length': FILE.length })
  res.write(FILE.subarray(0, 3))
}
const cut: Answer = (res) => res.socket!.destroy()

const servers: http.Server[] = []

/** Serves the answers in turn, and the last one from then on. */
async function serve(...answers: Answer[]) {
  let requests = 0
  const server = http.createServer((_req, res) => {
    answers[Math.min(requests++, answers.length - 1)]!(res)
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/file`
  const waits: number[] = []
  const sleep = async (ms: number) => void waits.push(ms)
  return { url, waits, sleep, requests: () => requests }
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

describe('the downloads of the release run', () => {
  it('takes the file after two 504s, waiting longer each time', async () => {
    const { url, waits, sleep, requests } = await serve(status(504), status(504), file)
    expect(await download(url, { sha256: SHA256, sleep })).toEqual(FILE)
    expect(requests()).toBe(3)
    expect(waits).toEqual([3_000, 6_000])
  })

  it('fails with the last status and the number of tries', async () => {
    const { url, waits, sleep, requests } = await serve(status(500), status(504))
    await expect(download(url, { sleep })).rejects.toThrow(`${url}: HTTP 504 after 4 tries`)
    expect(requests()).toBe(4)
    expect(waits).toEqual([3_000, 6_000, 9_000])
  })

  it('does not ask again after a 404', async () => {
    const { url, waits, sleep, requests } = await serve(status(404), file)
    await expect(download(url, { sleep })).rejects.toThrow('HTTP 404 after 1 try')
    expect(requests()).toBe(1)
    expect(waits).toEqual([])
  })

  it('does not ask again for a file with the wrong SHA-256', async () => {
    const { url, sleep, requests } = await serve(file)
    const sha256 = '0'.repeat(64)
    await expect(download(url, { sha256, sleep })).rejects.toThrow(
      `${url}: SHA-256 ${SHA256}, expected ${sha256}`,
    )
    expect(requests()).toBe(1)
  })

  it('waits as long as Retry-After asks, up to a limit', async () => {
    const { url, waits, sleep } = await serve(
      status(429, { 'retry-after': '20' }),
      status(503, { 'retry-after': '86400' }),
      status(503, { 'retry-after': new Date(Date.now() + 86_400_000).toUTCString() }),
      file,
    )
    expect(await download(url, { sleep })).toEqual(FILE)
    expect(waits).toEqual([20_000, 60_000, 60_000])
  })

  it('tries again when the connection breaks', async () => {
    const { url, sleep, requests } = await serve(cut, file)
    expect(await download(url, { sleep })).toEqual(FILE)
    expect(requests()).toBe(2)
  })

  it('gives up a try that stalls before or during the answer', async () => {
    const { url, sleep, requests } = await serve(silent, halfway, silent)
    await expect(download(url, { sleep, stallMs: 50 })).rejects.toThrow(
      'nothing arrived for 0.05 s after 4 tries',
    )
    expect(requests()).toBe(4)
  })

  it('gives up a try that takes too long in all', async () => {
    const { url, sleep } = await serve(silent)
    await expect(download(url, { sleep, limitMs: 50 })).rejects.toThrow(
      'not done within 0.05 s after 4 tries',
    )
  })
})
