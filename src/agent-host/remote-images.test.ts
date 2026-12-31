import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mayTrustImageSite, REMOTE_IMAGE_BYTES, remoteImageUrl } from '@shared/remote-images'
import { removeSessionAttachmentCopies } from './file-access/copy'
import { ResponseTooLarge } from './plugin-runtime/http-open'
import type { BinaryHttpRequest, BinaryHttpResponse } from './plugin-runtime/network'
import { RemoteImages } from './remote-images'

const URL_A = 'https://pics.example.com/a.png'

/** The start of a PNG, which is all that is looked at. */
function png(width = 640, height = 480): Buffer {
  const bytes = Buffer.alloc(64)
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes)
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

const answer = (body: Buffer, more: Partial<BinaryHttpResponse> = {}): BinaryHttpResponse => ({
  status: 200,
  headers: {},
  body,
  ...more,
})
const redirect = (location: string): BinaryHttpResponse =>
  answer(Buffer.alloc(0), { status: 302, headers: { location } })

describe('RemoteImages', () => {
  let dir: string
  let sessions: Set<string>
  const transport = vi.fn<(request: BinaryHttpRequest) => Promise<BinaryHttpResponse>>()
  const asked = () => transport.mock.calls.map(([request]) => request.url.href)
  const service = (timeoutMs?: number) =>
    new RemoteImages({
      transport,
      userDataPath: dir,
      hasSession: (id) => sessions.has(id),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    })

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-remote-images-'))
    sessions = new Set(['s1', 's2'])
    transport.mockReset()
    transport.mockImplementation(async () => answer(png()))
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('asks a site nothing before a click, unless the site is trusted', async () => {
    const images = service()
    expect(await images.load('s1', URL_A, { how: 'saved' })).toEqual({ state: 'unloaded' })
    for (const sites of [[], ['example.com'], ['other.example.com']]) {
      expect(await images.load('s1', URL_A, { how: 'trusted', sites })).toEqual({
        state: 'unloaded',
      })
    }
    expect(transport).not.toHaveBeenCalled()
    const trusted = await images.load('s1', URL_A, { how: 'trusted', sites: ['pics.example.com'] })
    expect(trusted.state).toBe('saved')
    expect(asked()).toEqual([URL_A])
  })

  it('keeps a loaded picture with its session, and asks the site once', async () => {
    const images = service()
    const loaded = await images.load('s1', `${URL_A}#part`, { how: 'click' })
    expect(loaded).toMatchObject({
      state: 'saved',
      mimeType: 'image/png',
      width: 640,
      height: 480,
    })
    if (loaded.state !== 'saved') return
    // After a restart too.
    expect(await service().load('s1', URL_A, { how: 'saved' })).toEqual(loaded)
    expect(await service().load('s1', URL_A, { how: 'click' })).toEqual(loaded)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(Buffer.from((await images.read('s1', loaded.hash))!.bytes)).toEqual(png())
    expect(await images.read('s2', loaded.hash)).toBeNull()
    expect(await service().load('s2', URL_A, { how: 'saved' })).toEqual({ state: 'unloaded' })

    await removeSessionAttachmentCopies(dir, 's1')
    expect(await service().load('s1', URL_A, { how: 'saved' })).toEqual({ state: 'unloaded' })
  })

  it('refuses addresses that are not on the public web, first or after a redirect', async () => {
    const images = service()
    const refused = { state: 'failed', reason: 'refused' }
    for (const url of [
      'http://127.0.0.1/a.png',
      'http://localhost/a.png',
      'http://192.168.1.2/a.png',
      'http://[::1]/a.png',
      'https://nas.local/a.png',
      'https://pics.example.com:8443/a.png',
      'https://me:secret@pics.example.com/a.png',
      'file:///etc/passwd',
    ]) {
      expect(await images.load('s1', url, { how: 'click' }), url).toEqual(refused)
    }
    expect(transport).not.toHaveBeenCalled()

    for (const target of ['http://127.0.0.1/a.png', 'http://pics.example.com/b.png']) {
      transport.mockImplementation(async () => redirect(target))
      expect(await images.load('s1', URL_A, { how: 'click' }), target).toEqual(refused)
    }
    expect(asked()).toEqual([URL_A, URL_A])
    transport.mockImplementation(async () => redirect('/a.png'))
    expect(await images.load('s1', URL_A, { how: 'click' })).toEqual(refused)
    expect(transport).toHaveBeenCalledTimes(6)
  })

  it('stops a trusted picture at a redirect to a site that is not trusted', async () => {
    const images = service()
    const next = 'https://cdn.example.net/a.png'
    transport.mockImplementation(async ({ url }) =>
      url.href === URL_A ? redirect(next) : answer(png()),
    )
    const one = await images.load('s1', URL_A, { how: 'trusted', sites: ['pics.example.com'] })
    expect(one).toEqual({ state: 'redirected', site: 'cdn.example.net' })
    expect(asked()).toEqual([URL_A])

    const sites = ['pics.example.com', 'cdn.example.net']
    expect((await images.load('s1', URL_A, { how: 'trusted', sites })).state).toBe('saved')
    // A click is the user's word for this one picture.
    expect((await images.load('s2', URL_A, { how: 'click' })).state).toBe('saved')
    expect(asked()).toEqual([URL_A, URL_A, next, URL_A, next])
  })

  it('takes only pictures, and none too large', async () => {
    const images = service()
    const load = () => images.load('s1', URL_A, { how: 'click' })
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    for (const response of [
      answer(Buffer.from('<!doctype html><title>Sign in</title>')),
      answer(svg, { headers: { 'content-type': 'image/svg+xml' } }),
      answer(png(), { headers: { 'content-encoding': 'gzip' } }),
    ]) {
      transport.mockImplementation(async () => response)
      expect(await load()).toEqual({ state: 'failed', reason: 'unsupported' })
    }
    transport.mockImplementation(async () => answer(png(20_000, 20_000)))
    expect(await load()).toEqual({ state: 'failed', reason: 'too_large' })
    transport.mockImplementation(async ({ maxBytes }) => {
      throw new ResponseTooLarge(maxBytes)
    })
    expect(await load()).toEqual({ state: 'failed', reason: 'too_large' })
    expect(transport.mock.lastCall?.[0].maxBytes).toBe(REMOTE_IMAGE_BYTES)
    transport.mockImplementation(async () => answer(Buffer.alloc(0), { status: 404 }))
    expect(await load()).toEqual({ state: 'failed', reason: 'status', status: 404 })
    expect(await images.load('s1', URL_A, { how: 'saved' })).toEqual({ state: 'unloaded' })
  })

  it('gives up after the time limit, and stops when cancelled', async () => {
    transport.mockImplementation(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason as Error))
        }),
    )
    expect(await service(20).load('s1', URL_A, { how: 'click' })).toEqual({
      state: 'failed',
      reason: 'timeout',
    })
    const images = service()
    const loading = images.load('s1', URL_A, { how: 'click' })
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2))
    images.cancel('s2', URL_A)
    images.cancel('s1', URL_A)
    expect(await loading).toEqual({ state: 'unloaded' })
  })

  it('leaves nothing behind for a session deleted while it loads', async () => {
    transport.mockImplementation(async () => {
      sessions.delete('s1')
      return answer(png())
    })
    await service().load('s1', URL_A, { how: 'click' })
    const folder = path.join(dir, 'attachments', 'sent', 'sessions', 's1')
    expect(await readdir(folder).catch(() => [])).toEqual([])
    expect(await service().load('s1', URL_A, { how: 'click' })).toEqual({ state: 'unloaded' })
    expect(await service().load('../../out', URL_A, { how: 'click' })).toEqual({
      state: 'unloaded',
    })
    await expect(service().read('s2', '../../../secret')).rejects.toThrow()
    expect(await stat(dir).then((s) => s.isDirectory())).toBe(true)
  })
})

describe('the sites of pictures', () => {
  it('names the addresses that can be asked for', () => {
    expect(remoteImageUrl(URL_A)?.hostname).toBe('pics.example.com')
    for (const src of [
      'http://127.0.0.1:3000/a.png',
      'http://nas.local/a.png',
      'https://10.0.0.1/a.png',
      'https://pics.example.com:8443/a.png',
      'https://pics.example.com/logo.svg?v=2',
      'data:image/png;base64,AAAA',
      './a.png',
      undefined,
    ]) {
      expect(remoteImageUrl(src), String(src)).toBeNull()
    }
  })

  it('never trusts a host where anyone can put files and see who reads them', () => {
    for (const host of [
      's3.amazonaws.com',
      's3.us-east-1.amazonaws.com',
      's3-eu-west-1.amazonaws.com',
      's3.dualstack.us-east-1.amazonaws.com',
      's3.cn-north-1.amazonaws.com.cn',
      'storage.googleapis.com',
      'nyc3.digitaloceanspaces.com',
      'f004.backblazeb2.com',
      'i0.wp.com',
      'wsrv.nl',
    ]) {
      expect(mayTrustImageSite(host), host).toBe(false)
    }
    for (const host of [
      'raw.githubusercontent.com',
      'my-bucket.s3.us-east-1.amazonaws.com',
      'my-bucket.storage.googleapis.com',
      'my-space.nyc3.digitaloceanspaces.com',
    ]) {
      expect(mayTrustImageSite(host), host).toBe(true)
    }
  })
})
