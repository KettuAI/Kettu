import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { connect, createServer, type Server, type Socket } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { SANDBOX_FRAME_PATHS, SANDBOX_SHELL_HTML, sandboxFrameCsp } from '@shared/artifact-policy'
import { WEB_ARTIFACT_FRAME_SANDBOX } from '@shared/artifacts'
import { MAX_EMBEDDED_DIAGRAMS_BYTES } from '@shared/diagram-embed'
import type { Transport } from '@shared/remote/transport'
import { resolveFrameEmbeddedDiagrams, type FrameEmbeddedDiagramsResult } from './frames'
import { HandshakeLimits } from './limits'
import { MAX_HTTP_CONNECTIONS, MAX_HTTP_CONNECTIONS_PER_SOURCE, WebServer } from './web'
import { GzipCache } from './web-gzip'

const TOKEN = 'A'.repeat(43)

let dir: string
let listener: Server
let web: WebServer
let base: string
let asked: { version: number | null; path: string }[]
let strict: boolean

beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-web-frames-'))
  const files: Record<string, string> = {
    'index.html': '<!doctype html><html><head></head><body><p>hi</p></body></html>',
    'style.css': 'p{}',
  }
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text)
  asked = []
  strict = false
  web = new WebServer({
    root: null,
    server: {
      accept: () => {},
      refusedOne: () => {},
      frameFile: async (token, version, wanted) => {
        asked.push({ version, path: wanted })
        const text = token === TOKEN ? files[wanted] : undefined
        return text === undefined
          ? null
          : { file: path.join(dir, wanted), size: text.length, strict }
      },
    },
    limits: new HandshakeLimits(),
    log: () => {},
  })
  listener = createServer((socket) => web.take(socket))
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
  const address = listener.address()
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
})

afterEach(async () => {
  web.endAll()
  await new Promise((resolve) => listener.close(resolve))
  rmSync(dir, { recursive: true, force: true })
})

describe("the direct port's artifact frames", () => {
  it("serves a frame's files with their types, sandboxed to the frame's own folder", async () => {
    const page = await fetch(`${base}/frame/${TOKEN}/_kettu/v/2/index.html?page=0.1`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await page.text()).toContain('<style>')
    const csp = page.headers.get('content-security-policy')!
    const sandboxTokens = csp.split('; ')[0]!.split(/\s+/)
    expect(csp).toMatch(/^sandbox allow-scripts /)
    expect(sandboxTokens).toContain('allow-downloads')
    for (const token of WEB_ARTIFACT_FRAME_SANDBOX.split(/\s+/)) {
      expect(sandboxTokens).toContain(token)
    }
    expect(sandboxTokens).not.toContain('allow-same-origin')
    const own = `${new URL(base).host}/frame/${TOKEN}/`
    expect(csp).toContain(`script-src ${own} 'unsafe-inline'`)
    expect(csp).toContain(`connect-src ${own} data: blob: `)
    expect(csp).not.toContain("'self' ")
    expect(csp).toContain("frame-ancestors 'self'")
    expect(page.headers.get('access-control-allow-origin')).toBeNull()
    expect(page.headers.get('x-dns-prefetch-control')).toBe('off')
    const css = await fetch(`${base}/frame/${TOKEN}/style.css`, { headers: { Origin: 'null' } })
    expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8')
    expect(css.headers.get('x-content-type-options')).toBe('nosniff')
    expect(css.headers.get('access-control-allow-origin')).toBe('null')
    expect(css.headers.get('cross-origin-resource-policy')).toBeNull()
    expect(await css.text()).toBe('p{}')
    expect(asked).toEqual([
      { version: 2, path: 'index.html' },
      { version: null, path: 'style.css' },
    ])
  })

  it('names no CDN in the frames of an artifact that reads beyond it', async () => {
    const loose = await fetch(`${base}/frame/${TOKEN}/index.html`)
    expect(loose.headers.get('content-security-policy')).toContain('https://cdn.jsdelivr.net')
    strict = true
    const tight = (await fetch(`${base}/frame/${TOKEN}/index.html`)).headers.get(
      'content-security-policy',
    )!
    expect(tight).toMatch(/^sandbox allow-scripts /)
    expect(tight.split('; ')[0]!.split(/\s+/)).toContain('allow-downloads')
    expect(tight).not.toContain('allow-same-origin')
    expect(tight).not.toContain('https:')
    expect(tight).toContain(`connect-src ${new URL(base).host}/frame/${TOKEN}/ data: blob:;`)
  })

  it('refuses every connection in the empty document cards and pages of plugins get', async () => {
    const shell = await fetch(`${base}/_kettu/frame-plugin`)
    expect(shell.status).toBe(200)
    expect(shell.headers.get('connection-allowlist')).toBe('()')
    expect(shell.headers.get('x-dns-prefetch-control')).toBe('off')
    const csp = shell.headers.get('content-security-policy')!
    expect(csp).toMatch(/^sandbox /)
    expect(csp).not.toContain('allow-same-origin')
    expect(csp).toContain("default-src 'none'")
    expect(csp).not.toMatch(/https?:|\*|-src [^;]*'self'/)
  })

  it.each([
    `/frame/${'B'.repeat(43)}/index.html`,
    `/frame/${TOKEN}/missing.css`,
    `/frame/${TOKEN}/_kettu/runtime.js`,
  ])('answers %s with not found, which the frame may read', async (pathname) => {
    const missing = await fetch(`${base}${pathname}`, { headers: { Origin: 'null' } })
    expect(missing.status).toBe(404)
    expect(missing.headers.get('access-control-allow-origin')).toBe('null')
    const part = await fetch(`${base}${pathname}`, { headers: { Range: 'bytes=0-1' } })
    expect(part.status).toBe(404)
    expect(part.headers.get('content-range')).toBeNull()
  })

  it('serves the part of a file a request asks for, and a page whole', async () => {
    const ask = (name: string, range: string, method = 'GET') =>
      fetch(`${base}/frame/${TOKEN}/${name}`, { method, headers: { Range: range } })
    const part = await ask('style.css', 'bytes=1-')
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 1-2/3')
    expect(part.headers.get('content-length')).toBe('2')
    expect(part.headers.get('content-security-policy')).toMatch(/^sandbox /)
    expect(await part.text()).toBe('{}')
    const outside = await ask('style.css', 'bytes=3-')
    expect(outside.status).toBe(416)
    expect(outside.headers.get('content-range')).toBe('bytes */3')
    const head = await ask('style.css', 'bytes=1-', 'HEAD')
    expect(head.status).toBe(200)
    expect(head.headers.get('accept-ranges')).toBe('bytes')
    expect(head.headers.get('content-length')).toBe('3')
    const page = await ask('index.html', 'bytes=1-')
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('hi</p>')
  })
})

describe('the direct port web client SPA routes with cache-busting query params', () => {
  it('serves index.html with no-cache for root and subpaths carrying _refresh query params', async () => {
    const webRoot = mkdtempSync(path.join(os.tmpdir(), 'kettu-web-root-'))
    mkdirSync(path.join(webRoot, 'assets'), { recursive: true })
    writeFileSync(
      path.join(webRoot, 'index.html'),
      '<!doctype html><html><body>kettu-web</body></html>',
    )
    writeFileSync(path.join(webRoot, 'assets', 'app-abc123.js'), 'console.log("ok")')

    const spaWeb = new WebServer({
      root: webRoot,
      server: {
        accept: () => {},
        refusedOne: () => {},
        frameFile: async () => null,
      },
      limits: new HandshakeLimits(),
      log: () => {},
    })
    const spaListener = createServer((socket) => spaWeb.take(socket))
    await new Promise<void>((resolve) => spaListener.listen(0, '127.0.0.1', resolve))
    const addr = spaListener.address()
    const spaBase = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`

    try {
      for (const route of [
        '/?_refresh=1732776000000',
        '/pair?_refresh=1732776000000',
        '/session/1?x=1&_refresh=2',
      ]) {
        const res = await fetch(`${spaBase}${route}`)
        expect(res.status, route).toBe(200)
        expect(res.headers.get('cache-control'), route).toBe('no-cache')
        expect(res.headers.get('content-type'), route).toBe('text/html; charset=utf-8')
        expect(await res.text(), route).toContain('kettu-web')
      }

      const asset = await fetch(`${spaBase}/assets/app-abc123.js`)
      expect(asset.status).toBe(200)
      expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

      // The empty document a plugin's own page is written into.
      const shell = await fetch(`${spaBase}${SANDBOX_FRAME_PATHS.plugin}`)
      expect(await shell.text()).toBe(SANDBOX_SHELL_HTML)
      expect(shell.headers.get('content-security-policy')).toBe(sandboxFrameCsp('strict'))
      expect(shell.headers.get('connection-allowlist')).toBe('()')
      expect(shell.headers.get('x-frame-options')).toBeNull()
      // Artifacts have the addresses under /frame/ here, so theirs is a page like any other.
      const none = await fetch(`${spaBase}${SANDBOX_FRAME_PATHS.strict}`)
      expect(await none.text()).toContain('kettu-web')
      expect(none.headers.get('connection-allowlist')).toBeNull()
      expect(none.headers.get('x-frame-options')).toBe('DENY')
    } finally {
      spaWeb.endAll()
      await new Promise((resolve) => spaListener.close(resolve))
      rmSync(webRoot, { recursive: true, force: true })
    }
  })

  it('serves /assets/pdfjs/ and unhashed assets with no-cache, ETag/Last-Modified, and 304 while keeping hashed assets immutable (#11755)', async () => {
    const webRoot = mkdtempSync(path.join(os.tmpdir(), 'kettu-web-pdfjs-'))
    mkdirSync(path.join(webRoot, 'assets', 'pdfjs', 'cmaps'), { recursive: true })
    mkdirSync(path.join(webRoot, 'assets', 'pdfjs', 'standard_fonts'), { recursive: true })
    writeFileSync(
      path.join(webRoot, 'index.html'),
      '<!doctype html><html><body>kettu-web</body></html>',
    )
    writeFileSync(path.join(webRoot, 'assets', 'index-DVoHNO1c.js'), 'console.log("app")')
    writeFileSync(path.join(webRoot, 'assets', 'media-worker-B3x_K9aZ.js'), 'self.onmessage=null')
    writeFileSync(path.join(webRoot, 'assets', 'plain.js'), 'console.log("plain")')
    const cmapFile = path.join(webRoot, 'assets', 'pdfjs', 'cmaps', 'Adobe-GB1-UCS2.bcmap')
    const fontFile = path.join(
      webRoot,
      'assets',
      'pdfjs',
      'standard_fonts',
      'LiberationSans-BoldItalic.ttf',
    )
    const fallbackFile = path.join(webRoot, 'assets', 'pdfjs', 'jbig2_nowasm_fallback.js')
    const licenseFile = path.join(webRoot, 'assets', 'pdfjs', 'cmaps', 'LICENSE')
    writeFileSync(cmapFile, 'cmap-v1')
    writeFileSync(fontFile, 'font-v1')
    writeFileSync(fallbackFile, 'export const decoder = "v1";\n'.repeat(100))
    writeFileSync(licenseFile, 'Apache-2.0')

    const pdfWeb = new WebServer({
      root: webRoot,
      server: {
        accept: () => {},
        refusedOne: () => {},
        frameFile: async () => null,
      },
      limits: new HandshakeLimits(),
      log: () => {},
    })
    const pdfListener = createServer((socket) => pdfWeb.take(socket))
    await new Promise<void>((resolve) => pdfListener.listen(0, '127.0.0.1', resolve))
    const addr = pdfListener.address()
    const pdfBase = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`

    try {
      // Hashed Vite assets remain immutable.
      const hashed = await fetch(`${pdfBase}/assets/index-DVoHNO1c.js`)
      expect(hashed.status).toBe(200)
      expect(hashed.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

      const worker = await fetch(`${pdfBase}/assets/media-worker-B3x_K9aZ.js`)
      expect(worker.status).toBe(200)
      expect(worker.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
      expect(worker.headers.get('service-worker-allowed')).toBe('/')

      // Unhashed assets and the entire /assets/pdfjs/ subtree must use no-cache with validators.
      for (const pathname of [
        '/assets/plain.js',
        '/assets/pdfjs/cmaps/Adobe-GB1-UCS2.bcmap',
        '/assets/pdfjs/standard_fonts/LiberationSans-BoldItalic.ttf',
        '/assets/pdfjs/jbig2_nowasm_fallback.js',
        '/assets/pdfjs/cmaps/LICENSE',
      ]) {
        const res = await fetch(`${pdfBase}${pathname}`)
        expect(res.status, pathname).toBe(200)
        expect(res.headers.get('cache-control'), pathname).toBe('no-cache')
        expect(res.headers.get('etag'), pathname).toBeTruthy()
        expect(res.headers.get('last-modified'), pathname).toBeTruthy()
      }

      // Conditional GET/HEAD returns 304 Not Modified for matching ETag or Last-Modified.
      const cmapRes = await fetch(`${pdfBase}/assets/pdfjs/cmaps/Adobe-GB1-UCS2.bcmap`)
      const cmapEtag = cmapRes.headers.get('etag')!
      const cmapLastMod = cmapRes.headers.get('last-modified')!
      expect(await cmapRes.text()).toBe('cmap-v1')

      const notModEtag = await fetch(`${pdfBase}/assets/pdfjs/cmaps/Adobe-GB1-UCS2.bcmap`, {
        headers: { 'If-None-Match': cmapEtag },
      })
      expect(notModEtag.status).toBe(304)
      expect(notModEtag.headers.get('cache-control')).toBe('no-cache')
      expect(notModEtag.headers.get('etag')).toBe(cmapEtag)
      expect(await notModEtag.text()).toBe('')

      const notModHead = await fetch(`${pdfBase}/assets/pdfjs/cmaps/Adobe-GB1-UCS2.bcmap`, {
        method: 'HEAD',
        headers: { 'If-None-Match': `"other", ${cmapEtag}` },
      })
      expect(notModHead.status).toBe(304)

      const notModDate = await fetch(`${pdfBase}/assets/pdfjs/cmaps/Adobe-GB1-UCS2.bcmap`, {
        headers: { 'If-Modified-Since': cmapLastMod },
      })
      expect(notModDate.status).toBe(304)

      // If-None-Match takes precedence over If-Modified-Since per RFC 9110.
      const mismatchEtag = await fetch(`${pdfBase}/assets/pdfjs/cmaps/Adobe-GB1-UCS2.bcmap`, {
        headers: { 'If-None-Match': '"stale"', 'If-Modified-Since': cmapLastMod },
      })
      expect(mismatchEtag.status).toBe(200)
      expect(await mismatchEtag.text()).toBe('cmap-v1')

      // Text/gzipped pdfjs JS also supports 304 revalidation and Vary: Accept-Encoding.
      const jsRes = await fetch(`${pdfBase}/assets/pdfjs/jbig2_nowasm_fallback.js`, {
        headers: { 'Accept-Encoding': 'gzip' },
      })
      const jsEtag = jsRes.headers.get('etag')!
      expect(jsRes.headers.get('cache-control')).toBe('no-cache')
      expect(jsRes.headers.get('vary')).toBe('Accept-Encoding')

      const js304 = await fetch(`${pdfBase}/assets/pdfjs/jbig2_nowasm_fallback.js`, {
        headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': jsEtag },
      })
      expect(js304.status).toBe(304)
      expect(js304.headers.get('vary')).toBe('Accept-Encoding')

      // Updating the file on disk invalidates the validator and returns 200 with fresh content.
      writeFileSync(cmapFile, 'cmap-v2-upgraded')
      const future = new Date(Date.now() + 5_000)
      utimesSync(cmapFile, future, future)
      const updated = await fetch(`${pdfBase}/assets/pdfjs/cmaps/Adobe-GB1-UCS2.bcmap`, {
        headers: { 'If-None-Match': cmapEtag },
      })
      expect(updated.status).toBe(200)
      expect(updated.headers.get('etag')).not.toBe(cmapEtag)
      expect(await updated.text()).toBe('cmap-v2-upgraded')
    } finally {
      pdfWeb.endAll()
      await new Promise((resolve) => pdfListener.close(resolve))
      rmSync(webRoot, { recursive: true, force: true })
    }
  })
})

describe("the direct port's compressed web client", () => {
  const SCRIPT = 'console.log("kettu")\n'.repeat(500)
  let root: string
  let client: WebServer
  let port: Server

  beforeEach(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), 'kettu-web-gzip-'))
    mkdirSync(path.join(root, 'assets'))
    const page = `<!doctype html><html><body>${'kettu '.repeat(500)}</body></html>`
    const files: Record<string, string> = {
      'index.html': page,
      'assets/app-1.js': SCRIPT,
      'assets/app-1.css': 'p{color:red}'.repeat(500),
      'assets/mark-1.svg': `<svg>${'<g/>'.repeat(500)}</svg>`,
      'assets/tiny-1.js': 'x',
      'assets/photo-1.png': 'png '.repeat(500),
      'assets/font-1.woff2': 'font '.repeat(500),
    }
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(root, name), text)
    client = new WebServer({
      root,
      server: {
        accept: () => {},
        refusedOne: () => {},
        frameFile: async (_token, _version, wanted) =>
          wanted === 'data.js'
            ? { file: path.join(root, 'assets/app-1.js'), size: SCRIPT.length, strict: false }
            : null,
      },
      limits: new HandshakeLimits(),
      log: () => {},
    })
    port = createServer((socket) => client.take(socket))
    await new Promise<void>((resolve) => port.listen(0, '127.0.0.1', resolve))
  })

  afterEach(async () => {
    client.endAll()
    await new Promise((resolve) => port.close(resolve))
    rmSync(root, { recursive: true, force: true })
  })

  /** The answer as sent, which `fetch` would unpack. */
  function ask(pathname: string, headers: Record<string, string> = {}, method = 'GET') {
    const address = port.address()
    const at = typeof address === 'object' && address ? address.port : 0
    return new Promise<{ status?: number; headers: IncomingHttpHeaders; body: Buffer }>(
      (resolve, reject) => {
        const options = { host: '127.0.0.1', port: at, path: pathname, method, headers }
        const request = httpRequest({ ...options, agent: false }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () =>
            resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
          )
        })
        request.on('error', reject)
        request.end()
      },
    )
  }

  const GZIP = { 'Accept-Encoding': 'gzip, deflate' }

  it.each(['/', '/pair', '/assets/app-1.js', '/assets/app-1.css', '/assets/mark-1.svg'])(
    'sends %s compressed only to a browser that takes it',
    async (pathname) => {
      const plain = await ask(pathname)
      expect(plain.headers['content-encoding']).toBeUndefined()
      expect(plain.headers['content-length']).toBe(String(plain.body.length))
      const small = await ask(pathname, GZIP)
      expect(small.headers['content-encoding']).toBe('gzip')
      expect(small.headers['content-length']).toBe(String(small.body.length))
      expect(small.body.length).toBeLessThan(plain.body.length)
      expect(gunzipSync(small.body).equals(plain.body)).toBe(true)
      for (const name of ['content-type', 'cache-control', 'content-security-policy']) {
        expect(small.headers[name], name).toBe(plain.headers[name])
      }
      for (const { headers } of [plain, small]) expect(headers.vary).toBe('Accept-Encoding')
    },
  )

  it.each([
    ['br', false],
    ['gzip;q=0, *', false],
    ['*;q=0', false],
    ['br, GZIP;q=0.5', true],
    ['*', true],
  ])('reads Accept-Encoding: %s', async (accepted, compressed) => {
    const { headers } = await ask('/assets/app-1.js', { 'Accept-Encoding': accepted })
    expect(headers['content-encoding']).toBe(compressed ? 'gzip' : undefined)
  })

  it('answers a HEAD with the headers of the GET and no body', async () => {
    const get = await ask('/assets/app-1.js', GZIP)
    const head = await ask('/assets/app-1.js', GZIP, 'HEAD')
    expect(head.body).toHaveLength(0)
    expect(head.headers['content-encoding']).toBe('gzip')
    expect(head.headers['content-length']).toBe(get.headers['content-length'])
    const plain = await ask('/assets/app-1.js', {}, 'HEAD')
    expect(plain.headers['content-length']).toBe(String(SCRIPT.length))
  })

  it.each([
    '/favicon.ico',
    '/robots.txt',
    '/deep/app.js.map?v=1',
    '/api/status',
    '/api/',
    '/api%2Fstatus',
    '/pair/%2e%2e/api/status',
    '/pair/..%2f..%2fsecret.txt',
    '/media/token/clip.mp4?v=1',
  ])('answers 404 for %s, which is no page', async (pathname) => {
    const get = await ask(pathname, GZIP)
    expect(get.status).toBe(404)
    expect(get.headers['content-type']).toBe('text/plain; charset=utf-8')
    const head = await ask(pathname, GZIP, 'HEAD')
    expect(head.status).toBe(404)
    expect(head.body).toHaveLength(0)
  })

  it.each([
    '/pair',
    '/pair/',
    '/pair?_refresh=1.5',
    '/pair?file=notes.txt',
    '/session/1',
    '/v1.2/session',
    '/apis',
    '/api',
    '/channel',
  ])('answers %s with the page', async (pathname) => {
    const page = await ask('/')
    const get = await ask(pathname)
    expect(get.status).toBe(200)
    expect(get.body.equals(page.body)).toBe(true)
    const head = await ask(pathname, {}, 'HEAD')
    expect(head.status).toBe(200)
    expect(head.headers['content-type']).toBe('text/html; charset=utf-8')
  })

  it('serves the files beside the page', async () => {
    writeFileSync(path.join(root, 'manifest.webmanifest'), '{}')
    const { status, headers } = await ask('/manifest.webmanifest')
    expect(status).toBe(200)
    expect(headers['content-type']).toBe('application/manifest+json')
  })

  it('leaves images, fonts and what would grow as they are', async () => {
    for (const name of ['photo-1.png', 'font-1.woff2', 'tiny-1.js']) {
      const { headers, body } = await ask(`/assets/${name}`, GZIP)
      expect(headers['content-encoding'], name).toBeUndefined()
      expect(headers['content-length'], name).toBe(String(body.length))
    }
  })

  it("leaves an artifact's files, whole or in part, as they are", async () => {
    const whole = await ask(`/frame/${TOKEN}/data.js`, GZIP)
    expect(whole.headers['content-encoding']).toBeUndefined()
    expect(whole.headers.vary).toBe('Origin')
    expect(whole.body.toString()).toBe(SCRIPT)
    const part = await ask(`/frame/${TOKEN}/data.js`, { ...GZIP, Range: 'bytes=8-10' })
    expect(part.status).toBe(206)
    expect(part.headers['content-encoding']).toBeUndefined()
    expect(part.body.toString()).toBe(SCRIPT.slice(8, 11))
  })

  it('compresses a file once, until it changes', async () => {
    const cache = new GzipCache()
    const file = path.join(root, 'assets', 'app-1.js')
    const facts = statSync(file)
    const [one, two] = await Promise.all([cache.get(file, facts), cache.get(file, facts)])
    expect(two).toBe(one)
    expect(await cache.get(file, facts)).toBe(one)
    writeFileSync(file, 'changed '.repeat(500))
    const next = await cache.get(file, statSync(file))
    expect(gunzipSync(next!).toString()).toBe('changed '.repeat(500))
  })
})

describe('WebServer per-source and global HTTP connection limits', () => {
  interface LimitHarness {
    port: number
    accepted: Transport[]
    openPartial(remoteAddress: string): Promise<{ client: Socket; serverSocket: Socket }>
    httpGet(remoteAddress: string, pathname: string): Promise<{ status: number; body: string }>
    openChannel(remoteAddress: string): Promise<{ ws: WebSocket; serverSocket: Socket }>
    closeAndWait(client: Socket, serverSocket: Socket): Promise<void>
    cleanup(): Promise<void>
  }

  async function startLimitServer(options?: { requestTimeoutMs?: number }): Promise<LimitHarness> {
    const webRoot = mkdtempSync(path.join(os.tmpdir(), 'kettu-web-limits-'))
    writeFileSync(
      path.join(webRoot, 'index.html'),
      '<!doctype html><html><body>kettu-web</body></html>',
    )
    const accepted: Transport[] = []
    const limitsWeb = new WebServer({
      root: webRoot,
      server: {
        accept: (transport) => {
          accepted.push(transport)
        },
        refusedOne: () => {},
        frameFile: async () => null,
      },
      limits: new HandshakeLimits(),
      log: () => {},
      requestTimeoutMs: options?.requestTimeoutMs ?? 30_000,
    })

    const pendingRemotes: string[] = []
    const pendingTaken: ((socket: Socket) => void)[] = []
    const clients = new Set<Socket>()

    const limitListener = createServer((socket) => {
      const assigned = pendingRemotes.shift()
      if (assigned !== undefined) {
        Object.defineProperty(socket, 'remoteAddress', {
          configurable: true,
          get: () => (socket.destroyed ? undefined : assigned),
        })
      }
      limitsWeb.take(socket)
      pendingTaken.shift()?.(socket)
    })

    await new Promise<void>((resolve) => limitListener.listen(0, '127.0.0.1', resolve))
    const addr = limitListener.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    const openPartial = async (
      remoteAddress: string,
    ): Promise<{ client: Socket; serverSocket: Socket }> => {
      pendingRemotes.push(remoteAddress)
      const taken = new Promise<Socket>((resolve) => pendingTaken.push(resolve))
      const client = connect({ host: '127.0.0.1', port })
      clients.add(client)
      client.on('error', () => {})
      client.once('close', () => clients.delete(client))
      client.once('connect', () => {
        client.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n')
      })
      const serverSocket = await taken
      return { client, serverSocket }
    }

    const httpGet = async (
      remoteAddress: string,
      pathname: string,
    ): Promise<{ status: number; body: string }> => {
      pendingRemotes.push(remoteAddress)
      const taken = new Promise<Socket>((resolve) => pendingTaken.push(resolve))
      const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port,
            path: pathname,
            agent: false,
            headers: { Connection: 'close' },
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (chunk: Buffer) => chunks.push(chunk))
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            )
          },
        )
        req.on('error', reject)
        req.end()
      })
      const serverSocket = await taken
      const result = await response
      if (!serverSocket.destroyed) {
        await new Promise<void>((resolve) => serverSocket.once('close', () => resolve()))
      }
      return result
    }

    const openChannel = async (
      remoteAddress: string,
    ): Promise<{ ws: WebSocket; serverSocket: Socket }> => {
      pendingRemotes.push(remoteAddress)
      const taken = new Promise<Socket>((resolve) => pendingTaken.push(resolve))
      const ws = new WebSocket(`ws://127.0.0.1:${port}/channel`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      })
      const opened = new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve())
        ws.once('error', reject)
      })
      const serverSocket = await taken
      await opened
      return { ws, serverSocket }
    }

    const closeAndWait = async (client: Socket, serverSocket: Socket): Promise<void> => {
      const closed = serverSocket.destroyed
        ? Promise.resolve()
        : new Promise<void>((resolve) => serverSocket.once('close', () => resolve()))
      client.destroy()
      await closed
    }

    return {
      port,
      accepted,
      openPartial,
      httpGet,
      openChannel,
      closeAndWait,
      cleanup: async () => {
        for (const client of clients) client.destroy()
        for (const transport of accepted) transport.close()
        limitsWeb.endAll()
        await new Promise((resolve) => limitListener.close(resolve))
        rmSync(webRoot, { recursive: true, force: true })
      },
    }
  }

  it('drops excess partial HTTP connections from one source while another source fetches / and upgrades /channel', async () => {
    const h = await startLimitServer()
    try {
      const held: { client: Socket; serverSocket: Socket }[] = []
      for (let i = 0; i < MAX_HTTP_CONNECTIONS_PER_SOURCE; i++) {
        const pair = await h.openPartial('192.0.2.10')
        expect(pair.serverSocket.destroyed).toBe(false)
        held.push(pair)
      }

      // Same IPv4 and its IPv4-mapped IPv6 address are both dropped once the per-source cap is full.
      const overflowV4 = await h.openPartial('192.0.2.10')
      expect(overflowV4.serverSocket.destroyed).toBe(true)
      const overflowMapped = await h.openPartial('::ffff:192.0.2.10')
      expect(overflowMapped.serverSocket.destroyed).toBe(true)

      // A second source can still fetch / and upgrade /channel to a WebSocket.
      const page = await h.httpGet('192.0.2.20', '/')
      expect(page.status).toBe(200)
      expect(page.body).toContain('kettu-web')

      const channel = await h.openChannel('192.0.2.20')
      expect(h.accepted.length).toBe(1)
      channel.ws.close()
      await new Promise<void>((resolve) => channel.ws.once('close', () => resolve()))

      // Closing a partial connection frees the source's slot cleanly.
      await h.closeAndWait(held[0]!.client, held[0]!.serverSocket)
      const recovered = await h.httpGet('192.0.2.10', '/')
      expect(recovered.status).toBe(200)
      expect(recovered.body).toContain('kettu-web')
    } finally {
      await h.cleanup()
    }
  })

  it('releases a source slot on WebSocket upgrade and does not double-decrement when the WebSocket closes', async () => {
    const h = await startLimitServer()
    try {
      const held: { client: Socket; serverSocket: Socket }[] = []
      for (let i = 0; i < MAX_HTTP_CONNECTIONS_PER_SOURCE - 1; i++) {
        const pair = await h.openPartial('192.0.2.30')
        expect(pair.serverSocket.destroyed).toBe(false)
        held.push(pair)
      }

      // Upgrading to /channel leaves the HTTP connection pool immediately.
      const channel = await h.openChannel('192.0.2.30')
      expect(h.accepted.length).toBe(1)

      // With the WebSocket still open, the source can still hold its full HTTP connection quota.
      const lastSlot = await h.openPartial('192.0.2.30')
      expect(lastSlot.serverSocket.destroyed).toBe(false)
      held.push(lastSlot)

      const overCap = await h.openPartial('192.0.2.30')
      expect(overCap.serverSocket.destroyed).toBe(true)

      // Closing the upgraded WebSocket must not decrement the HTTP count a second time.
      const wsClosed = new Promise<void>((resolve) =>
        channel.serverSocket.once('close', () => resolve()),
      )
      channel.ws.close()
      await wsClosed

      const stillOverCap = await h.openPartial('192.0.2.30')
      expect(stillOverCap.serverSocket.destroyed).toBe(true)

      // Closing one actual HTTP connection frees a slot.
      await h.closeAndWait(held[0]!.client, held[0]!.serverSocket)
      const reopened = await h.openPartial('192.0.2.30')
      expect(reopened.serverSocket.destroyed).toBe(false)
    } finally {
      await h.cleanup()
    }
  })

  it('reaps timed-out partial connections and lets the source reconnect', async () => {
    const h = await startLimitServer({ requestTimeoutMs: 60 })
    try {
      const closedPromises: Promise<void>[] = []
      for (let i = 0; i < MAX_HTTP_CONNECTIONS_PER_SOURCE; i++) {
        const pair = await h.openPartial('192.0.2.40')
        expect(pair.serverSocket.destroyed).toBe(false)
        closedPromises.push(
          new Promise<void>((resolve) => pair.serverSocket.once('close', () => resolve())),
        )
      }

      await Promise.all(closedPromises)

      const page = await h.httpGet('192.0.2.40', '/')
      expect(page.status).toBe(200)
      expect(page.body).toContain('kettu-web')
    } finally {
      await h.cleanup()
    }
  })

  it('enforces frame token permission, 16 MiB payload limit and 501 older-host fallback on embedded-diagrams.json', async () => {
    let outcome: FrameEmbeddedDiagramsResult = {
      kind: 'ready',
      body: Buffer.from(JSON.stringify({ k1: { key: 'k1', status: 'deleted' } }), 'utf8'),
    }
    const diagWeb = new WebServer({
      root: null,
      server: {
        accept: () => {},
        refusedOne: () => {},
        frameFile: async () => null,
        frameEmbeddedDiagrams: async (token) => (token === TOKEN ? outcome : null),
      },
      limits: new HandshakeLimits(),
      log: () => {},
    })
    const srv = createServer((socket) => diagWeb.take(socket))
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const addr = srv.address()
    const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
    try {
      // Valid frame token returns 200 with sandbox CSP.
      const ok = await fetch(`${url}/frame/${TOKEN}/_kettu/embedded-diagrams.json`)
      expect(ok.status).toBe(200)
      expect(ok.headers.get('content-security-policy')).toMatch(/^sandbox /)
      expect(await ok.json()).toEqual({ k1: { key: 'k1', status: 'deleted' } })

      // Unknown frame token is refused with 404.
      const badToken = await fetch(`${url}/frame/${'B'.repeat(43)}/_kettu/embedded-diagrams.json`)
      expect(badToken.status).toBe(404)

      // Oversized payload is refused with 413.
      outcome = { kind: 'too_large' }
      const tooLarge = await fetch(`${url}/frame/${TOKEN}/_kettu/embedded-diagrams.json`)
      expect(tooLarge.status).toBe(413)

      // Older host lacking the RPC degrades cleanly with 501.
      outcome = { kind: 'unsupported' }
      const unsupported = await fetch(`${url}/frame/${TOKEN}/_kettu/embedded-diagrams.json`)
      expect(unsupported.status).toBe(501)
      expect(await unsupported.json()).toEqual({ error: 'unsupported' })
    } finally {
      diagWeb.endAll()
      await new Promise((resolve) => srv.close(resolve))
    }

    // Unit-level check of resolveFrameEmbeddedDiagrams permission, size limit & older-host fallback.
    expect(
      await resolveFrameEmbeddedDiagrams(
        {
          version: 1,
          title: 'Plain',
          key: 'k',
          strict: false,
          files: [],
          type: { name: 'diagram', format: 1 },
        },
        async () => {
          throw new Error('should not be called for non-document/slides')
        },
      ),
    ).toBeNull()

    const docContent = {
      version: 2,
      title: 'Doc',
      key: 'k',
      strict: false,
      files: [],
      type: { name: 'document' as const, format: 1 },
    }
    expect(
      await resolveFrameEmbeddedDiagrams(docContent, async () => {
        throw { code: 'unknown_method', message: 'Unknown method' }
      }),
    ).toEqual({ kind: 'unsupported' })

    expect(
      await resolveFrameEmbeddedDiagrams(docContent, async () => ({
        snapshots: {
          huge: {
            key: 'huge',
            id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
            status: 'not_found',
            title: 'x'.repeat(MAX_EMBEDDED_DIAGRAMS_BYTES + 1024),
          },
        },
        svgs: [],
        digest: 'big',
      })),
    ).toEqual({ kind: 'too_large' })
  })

  it('still enforces the global HTTP connection cap across distinct sources', async () => {
    const h = await startLimitServer()
    try {
      const held: { client: Socket; serverSocket: Socket }[] = []
      const sources = Math.ceil(MAX_HTTP_CONNECTIONS / MAX_HTTP_CONNECTIONS_PER_SOURCE)
      for (let s = 0; s < sources && held.length < MAX_HTTP_CONNECTIONS; s++) {
        for (
          let i = 0;
          i < MAX_HTTP_CONNECTIONS_PER_SOURCE && held.length < MAX_HTTP_CONNECTIONS;
          i++
        ) {
          const pair = await h.openPartial(`10.10.${s}.1`)
          expect(pair.serverSocket.destroyed).toBe(false)
          held.push(pair)
        }
      }

      const overflow = await h.openPartial('10.99.0.1')
      expect(overflow.serverSocket.destroyed).toBe(true)

      await h.closeAndWait(held[0]!.client, held[0]!.serverSocket)
      const page = await h.httpGet('10.99.0.1', '/')
      expect(page.status).toBe(200)
    } finally {
      await h.cleanup()
    }
  })
})
