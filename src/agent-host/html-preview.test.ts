import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import enHost from '@shared/locales/en/host.json'
import zhHost from '@shared/locales/zh-CN/host.json'
import { HtmlPreviews } from './html-preview'
import { setLocale } from './i18n'
import { tempFolder } from './testing/temp'

const platform = process.platform === 'win32' ? 'win32' : 'darwin'

let previews: HtmlPreviews | null = null

afterEach(async () => {
  setLocale('en')
  await previews?.stop()
  previews = null
})

async function setup() {
  const base = await realpath(await tempFolder('kettu-preview-'))
  const root = path.join(base, 'project')
  const outside = path.join(base, 'outside')
  await mkdir(path.join(root, 'assets', 'img'), { recursive: true })
  await mkdir(path.join(root, '.answers', 'assets'), { recursive: true })
  await mkdir(path.join(root, '.gemini', 'out'), { recursive: true })
  await mkdir(path.join(root, '.gemini', 'antigravity-cli'), { recursive: true })
  await mkdir(path.join(root, '.kettu'), { recursive: true })
  await mkdir(path.join(root, '.git', 'hooks'), { recursive: true })
  await mkdir(path.join(root, 'sub', '.git'), { recursive: true })
  await mkdir(path.join(root, '.ssh'), { recursive: true })
  await mkdir(path.join(root, '.aws'), { recursive: true })
  await mkdir(path.join(root, '.hg'), { recursive: true })
  await mkdir(path.join(root, '.svn'), { recursive: true })
  await mkdir(path.join(root, 'certs'), { recursive: true })
  await mkdir(path.join(root, 'site', '.hidden'), { recursive: true })
  await mkdir(outside)
  await writeFile(path.join(root, 'index.html'), '<link rel="stylesheet" href="style.css">')
  await writeFile(path.join(root, 'style.css'), 'body { color: red }')
  await writeFile(path.join(root, 'app.js'), 'console.log(1)')
  await writeFile(path.join(root, 'assets', 'img', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e]))
  await writeFile(
    path.join(root, '.answers', 'page.html'),
    '<link rel="stylesheet" href="style.css"><script src="assets/app.js"></script>',
  )
  await writeFile(path.join(root, '.answers', 'style.css'), 'main { color: blue }')
  await writeFile(path.join(root, '.answers', 'assets', 'app.js'), 'console.log("answer")')
  await writeFile(path.join(root, '.answers', '.hidden.html'), '<p>hidden file in dot dir</p>')
  await writeFile(path.join(root, '.gemini', 'out', 'report.html'), '<p>gemini</p>')
  await writeFile(
    path.join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'),
    '{"token":{"access_token":"secret"}}',
  )
  await writeFile(
    path.join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified-session'),
    'secret-session',
  )
  await writeFile(path.join(root, '.kettu', 'view.htm'), '<p>kettu</p>')
  await writeFile(path.join(root, '.env'), 'SECRET=1')
  await writeFile(path.join(root, '.env.local'), 'SECRET=2')
  await writeFile(path.join(root, '.env.html'), '<p>env</p>')
  await writeFile(path.join(root, '.npmrc'), '//registry.npmjs.org/:_authToken=secret')
  await writeFile(path.join(root, '.hidden.html'), '<p>hidden file</p>')
  await writeFile(path.join(root, '.git', 'config'), '[core]')
  await writeFile(path.join(root, '.git', 'hooks', 'page.html'), '<p>git</p>')
  await writeFile(path.join(root, 'sub', '.git', 'index.html'), '<p>nested git</p>')
  await writeFile(path.join(root, '.ssh', 'page.html'), '<p>ssh</p>')
  await writeFile(path.join(root, '.aws', 'credentials'), 'aws_secret')
  await writeFile(path.join(root, '.hg', 'page.html'), '<p>hg</p>')
  await writeFile(path.join(root, '.svn', 'page.html'), '<p>svn</p>')
  await writeFile(path.join(root, 'certs', 'server.key'), 'PRIVATE KEY')
  await writeFile(path.join(root, 'site', '.hidden', 'page.html'), '<p>hidden dir</p>')
  await writeFile(path.join(outside, 'secret.txt'), 'outside')
  await writeFile(path.join(outside, 'page.html'), '<p>outside</p>')
  const folders = new Map<string, string | null>([['s1', root]])
  previews = new HtmlPreviews({
    platform,
    folderOf: (sessionId) => folders.get(sessionId) ?? null,
    log: () => {},
  })
  const url = new URL(await previews.url('s1', 'index.html'))
  const token = url.pathname.split('/')[1]!
  return { root, outside, folders, previews, url, token, port: Number(url.port) }
}

interface Answer {
  status: number
  type: string | undefined
  body: string
  headers: http.IncomingHttpHeaders
}

/** A request with its path sent as written, which `fetch` would normalize first. */
function send(
  port: number,
  target: string,
  method = 'GET',
  headers: Record<string, string> = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, path: target, method, headers },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            type: response.headers['content-type'],
            body: Buffer.concat(chunks).toString('utf8'),
            headers: response.headers,
          }),
        )
      },
    )
    request.on('error', reject)
    request.end()
  })
}

describe('HtmlPreviews', () => {
  it('serves the file and the files it loads, each with its type', async () => {
    const { url, token, port } = await setup()
    expect(url.hostname).toBe('127.0.0.1')
    expect(url.pathname).toBe(`/${token}/index.html`)
    const page = await send(port, url.pathname)
    expect(page.status).toBe(200)
    expect(page.type).toBe('text/html; charset=utf-8')
    expect(page.body).toContain('style.css')
    // Never kept, so a reload shows the file as it is now.
    expect(page.headers['cache-control']).toBe('no-store')
    expect(page.headers['referrer-policy']).toBe('no-referrer')
    expect(page.headers['x-content-type-options']).toBe('nosniff')
    expect(page.headers['access-control-allow-origin']).toBeUndefined()

    const css = await send(port, `/${token}/style.css`)
    expect(css.status).toBe(200)
    expect(css.type).toBe('text/css; charset=utf-8')
    expect(css.body).toBe('body { color: red }')
    expect((await send(port, `/${token}/app.js?v=2`)).type).toBe('text/javascript; charset=utf-8')
    const image = await send(port, `/${token}/assets/img/logo.png`)
    expect(image.status).toBe(200)
    expect(image.type).toBe('image/png')
    expect(image.headers['content-length']).toBe('3')
  })

  it('allows previewing HTML files and relative assets inside dot-prefixed project directories', async () => {
    const { root, token, port, previews } = await setup()
    const answerUrl = new URL(await previews.url('s1', '.answers/page.html'))
    expect(answerUrl.pathname).toBe(`/${token}/.answers/page.html`)
    const answerPage = await send(port, answerUrl.pathname)
    expect(answerPage.status).toBe(200)
    expect(answerPage.type).toBe('text/html; charset=utf-8')
    expect(answerPage.body).toContain('assets/app.js')

    const answerCss = await send(port, `/${token}/.answers/style.css`)
    expect(answerCss.status).toBe(200)
    expect(answerCss.type).toBe('text/css; charset=utf-8')
    expect(answerCss.body).toBe('main { color: blue }')

    const answerJs = await send(port, `/${token}/.answers/assets/app.js`)
    expect(answerJs.status).toBe(200)
    expect(answerJs.body).toBe('console.log("answer")')

    // Dot-prefixed paths with leading ./, nested dot directories, and in-project symlinks also work.
    const leadingDotUrl = new URL(await previews.url('s1', './.answers/page.html'))
    expect(leadingDotUrl.pathname).toBe(`/${token}/.answers/page.html`)

    for (const rel of ['.gemini/out/report.html', '.kettu/view.htm', 'site/.hidden/page.html']) {
      const pageUrl = new URL(await previews.url('s1', rel))
      expect((await send(port, pageUrl.pathname)).status).toBe(200)
    }

    await symlink(path.join(root, '.answers'), path.join(root, 'answers-link'))
    const linkedUrl = new URL(await previews.url('s1', 'answers-link/page.html'))
    expect((await send(port, linkedUrl.pathname)).status).toBe(200)
  })

  it('reads a name written with escapes', async () => {
    const { root, token, port } = await setup()
    await writeFile(path.join(root, 'a b.css'), 'x')
    expect((await send(port, `/${token}/a%20b.css`)).status).toBe(200)
  })

  it('gives each session one token, and none to a session it does not know', async () => {
    const { previews, folders, root, url } = await setup()
    await writeFile(path.join(root, 'about.htm'), '<p>about</p>')
    expect(new URL(await previews.url('s1', 'about.htm')).pathname.split('/')[1]).toBe(
      url.pathname.split('/')[1],
    )
    folders.set('s2', root)
    const other = new URL(await previews.url('s2', 'index.html'))
    expect(other.port).toBe(url.port)
    expect(other.pathname).not.toBe(url.pathname)
    await expect(previews.url('nobody', 'index.html')).rejects.toMatchObject({
      code: 'not_found',
    })
  })

  it('refuses a wrong or missing token', async () => {
    const { port } = await setup()
    expect((await send(port, '/index.html')).status).toBe(404)
    expect((await send(port, '/')).status).toBe(404)
    expect((await send(port, `/${'x'.repeat(32)}/index.html`)).status).toBe(404)
  })

  it('serves nothing outside the folder, including through symlinks', async () => {
    const { root, outside, token, port, previews } = await setup()
    expect((await send(port, `/${token}/../outside/secret.txt`)).status).toBe(404)
    expect((await send(port, `/${token}/%2e%2e/outside/secret.txt`)).status).toBe(404)
    expect((await send(port, `/${token}/%2E%2E%2Foutside%2Fsecret.txt`)).status).toBe(404)
    expect((await send(port, `/${token}/assets/..%2f..%2foutside/secret.txt`)).status).toBe(404)
    expect((await send(port, `/${token}/${encodeURIComponent(outside)}/secret.txt`)).status).toBe(
      404,
    )
    expect((await send(port, `/${token}//etc/hosts`)).status).toBe(404)
    expect((await send(port, `/${token}/%00index.html`)).status).toBe(404)
    await symlink(path.join(outside, 'secret.txt'), path.join(root, 'linked.txt'))
    await symlink(outside, path.join(root, 'linked-folder'))
    await symlink(path.join(outside, 'page.html'), path.join(root, 'linked-outside.html'))
    expect((await send(port, `/${token}/linked.txt`)).status).toBe(404)
    expect((await send(port, `/${token}/linked-folder/secret.txt`)).status).toBe(404)
    expect((await send(port, `/${token}/linked-outside.html`)).status).toBe(404)
    await expect(previews.url('s1', 'linked-outside.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('outside the project folder'),
    })
  })

  it('blocks sensitive VCS directories, secret files, and hidden filenames even through symlinks', async () => {
    const { root, token, port, previews } = await setup()
    for (const blocked of [
      `/${token}/.env`,
      `/${token}/.env.local`,
      `/${token}/%2eenv`,
      `/${token}/.npmrc`,
      `/${token}/.git/config`,
      `/${token}/%2egit/config`,
      `/${token}/.git/hooks/page.html`,
      `/${token}/sub/.git/index.html`,
      `/${token}/.ssh/page.html`,
      `/${token}/.aws/credentials`,
      `/${token}/.gemini/antigravity-cli/antigravity-oauth-token-unified`,
      `/${token}/.gemini/antigravity-cli/antigravity-oauth-token-unified-session`,
      `/${token}/.hg/page.html`,
      `/${token}/.svn/page.html`,
      `/${token}/certs/server.key`,
      `/${token}/.hidden.html`,
      `/${token}/.answers/.hidden.html`,
    ]) {
      expect((await send(port, blocked)).status, blocked).toBe(404)
    }

    // Symlinks with ordinary names that resolve to sensitive or hidden targets are still blocked.
    await symlink(path.join(root, '.env'), path.join(root, 'env.txt'))
    await symlink(path.join(root, '.git', 'hooks', 'page.html'), path.join(root, 'git-page.html'))
    await symlink(path.join(root, '.git'), path.join(root, 'git-dir-link'))
    await symlink(path.join(root, '.hidden.html'), path.join(root, 'hidden-link.html'))
    expect((await send(port, `/${token}/env.txt`)).status).toBe(404)
    expect((await send(port, `/${token}/git-page.html`)).status).toBe(404)
    expect((await send(port, `/${token}/git-dir-link/config`)).status).toBe(404)
    expect((await send(port, `/${token}/git-dir-link/hooks/page.html`)).status).toBe(404)
    expect((await send(port, `/${token}/hidden-link.html`)).status).toBe(404)

    await expect(previews.url('s1', '.git/hooks/page.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('.git'),
    })
    await expect(previews.url('s1', 'sub/.git/index.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('.git'),
    })
    await expect(previews.url('s1', 'git-page.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('.git'),
    })
    await expect(previews.url('s1', 'git-dir-link/hooks/page.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('.git'),
    })
    await expect(previews.url('s1', '.env.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('protected directory or sensitive file'),
    })
    await expect(previews.url('s1', '.ssh/page.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('protected directory or sensitive file'),
    })
    await expect(previews.url('s1', '.hidden.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('hidden file'),
    })
    await expect(previews.url('s1', 'hidden-link.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('hidden file'),
    })
  })

  it('lists no folder', async () => {
    const { token, port } = await setup()
    for (const target of [`/${token}`, `/${token}/`, `/${token}/assets`, `/${token}/assets/`]) {
      const answer = await send(port, target)
      expect(answer.status).toBe(404)
      expect(answer.body).not.toContain('img')
    }
  })

  it('answers only GET and HEAD', async () => {
    const { token, port } = await setup()
    const head = await send(port, `/${token}/style.css`, 'HEAD')
    expect(head.status).toBe(200)
    expect(head.body).toBe('')
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
      const answer = await send(port, `/${token}/style.css`, method)
      expect(answer.status).toBe(405)
      expect(answer.headers.allow).toBe('GET, HEAD')
    }
  })

  it('serves a page through a port tunnel, whose local port the Host header carries', async () => {
    const { url, token, port } = await setup()
    const clients = new Set<net.Socket>()
    const tunnel = net.createServer((client) => {
      clients.add(client)
      const upstream = net.connect(port, '127.0.0.1')
      client.on('error', () => upstream.destroy())
      upstream.on('error', () => client.destroy())
      client.pipe(upstream).pipe(client)
    })
    await new Promise<void>((resolve) => tunnel.listen(0, '127.0.0.1', resolve))
    try {
      const localPort = (tunnel.address() as net.AddressInfo).port
      expect(localPort).not.toBe(port)
      const page = await send(localPort, url.pathname)
      expect(page.status).toBe(200)
      expect(page.body).toContain('style.css')
      expect((await send(localPort, `/${token}/assets/img/logo.png`)).status).toBe(200)
      // The token, the path checks and the host name still hold through the tunnel.
      expect((await send(localPort, '/wrong-token/index.html')).status).toBe(404)
      expect((await send(localPort, `/${token}/.env`)).status).toBe(404)
      const rebound = { host: `evil.test:${localPort}` }
      expect((await send(localPort, url.pathname, 'GET', rebound)).status).toBe(403)
    } finally {
      for (const client of clients) client.destroy()
      await new Promise<void>((resolve) => tunnel.close(() => resolve()))
    }
  })

  it.each([
    'evil.test',
    'evil.test:PORT',
    'localhost',
    'localhost:PORT',
    '127.0.0.1',
    '127.0.0.1:',
    '127.0.0.1:x',
    '127.0.0.1:PORT.evil.test',
    '127.0.0.1.evil.test:PORT',
    'evil.test@127.0.0.1:PORT',
    '127.0.0.2:PORT',
    '[::1]:PORT',
  ])('refuses the Host %s, as a rebound domain would send', async (host) => {
    const { token, port } = await setup()
    const headers = { host: host.replace('PORT', String(port)) }
    expect((await send(port, `/${token}/style.css`, 'GET', headers)).status).toBe(403)
  })

  it('ends a session token with the session', async () => {
    const { previews, folders, token, port } = await setup()
    previews.end(['s1'])
    expect((await send(port, `/${token}/style.css`)).status).toBe(404)
    // A preview asked for again gets a new token.
    const again = new URL(await previews.url('s1', 'index.html'))
    expect(again.pathname.split('/')[1]).not.toBe(token)
    expect((await send(port, again.pathname)).status).toBe(200)
    // A session gone from the host has its token refused too.
    folders.set('s1', null)
    expect((await send(port, again.pathname)).status).toBe(404)
  })

  it('returns specific reasons when refusing non-HTML, outside, file://, and invalid paths', async () => {
    const { previews } = await setup()
    await expect(previews.url('s1', 'style.css')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('not an HTML file'),
    })
    await expect(previews.url('s1', 'missing.html')).rejects.toMatchObject({ code: 'not_found' })
    await expect(previews.url('s1', '../outside/a.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('outside the project folder'),
    })
    await expect(previews.url('s1', '/etc/index.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('outside the project folder'),
    })
    await expect(previews.url('s1', '~/page.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('outside the project folder'),
    })
    await expect(previews.url('s1', 'file:///etc/index.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('file://'),
    })
    await expect(
      previews.url('s1', 'file:///Users/dev/app/.answers/page.html'),
    ).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('file://'),
    })
  })

  it('localizes specific refusal messages in zh-CN and keeps en and zh-CN host keys aligned', async () => {
    const { previews } = await setup()
    expect(Object.keys(zhHost.files).sort()).toEqual(Object.keys(enHost.files).sort())
    expect('previewRefused' in enHost.files).toBe(false)
    expect('previewRefused' in zhHost.files).toBe(false)

    setLocale('zh-CN')
    await expect(previews.url('s1', '.git/hooks/page.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('.git'),
    })
    await expect(previews.url('s1', 'file:///etc/index.html')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('file://'),
    })
    const zhOutside = await previews
      .url('s1', '../outside/a.html')
      .catch((error: Error) => error.message)
    expect(zhOutside).toContain('../outside/a.html')
    expect(zhOutside).not.toContain('outside the project folder')
  })

  it('names the file path with escapes', async () => {
    const { previews, root, port } = await setup()
    await mkdir(path.join(root, 'docs page'))
    await writeFile(path.join(root, 'docs page', 'a#b%c.html'), '<p>x</p>')
    const url = new URL(await previews.url('s1', 'docs page/a#b%c.html'))
    expect(url.search).toBe('')
    expect(url.hash).toBe('')
    expect((await send(port, url.pathname)).body).toBe('<p>x</p>')
  })

  it('listens on the loopback address only', async () => {
    const { port } = await setup()
    const other = Object.values(os.networkInterfaces())
      .flat()
      .find((address) => address && address.family === 'IPv4' && !address.internal)
    if (!other) return
    const reached = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ host: other.address, port }, () => {
        socket.destroy()
        resolve(true)
      })
      socket.on('error', () => resolve(false))
    })
    expect(reached).toBe(false)
  })

  it('serves HTML files larger than 2 MB over the loopback preview server', async () => {
    const { previews, root, port } = await setup()
    const payload = `<!doctype html><html><body>${'x'.repeat(2_500_000)}</body></html>`
    await writeFile(path.join(root, 'large-report.html'), payload)
    const url = new URL(await previews.url('s1', 'large-report.html'))
    const answer = await send(port, url.pathname)
    expect(answer.status).toBe(200)
    expect(answer.type).toBe('text/html; charset=utf-8')
    expect(answer.headers['content-length']).toBe(String(Buffer.byteLength(payload)))
    expect(answer.body.length).toBe(payload.length)
  })

  it('stops with every token', async () => {
    const { previews, url, port } = await setup()
    await previews.stop()
    await expect(send(port, url.pathname)).rejects.toThrow()
  })
})
