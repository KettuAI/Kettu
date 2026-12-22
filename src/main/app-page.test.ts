import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebFrameMain } from 'electron'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { isForeignAppRequest, respondAppFile } from './app-page'

let dir: string
let root: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'kettu-app-page-'))
  root = join(dir, 'renderer')
  mkdirSync(join(root, 'assets'), { recursive: true })
  writeFileSync(join(root, 'index.html'), '<p>page</p>')
  writeFileSync(join(root, 'assets', 'index-DVoHNO1c.js'), 'export {}')
  writeFileSync(join(root, '.env'), 'secret')
  writeFileSync(join(dir, 'secret.js'), 'secret')
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

const get = (url: string, method = 'GET') => respondAppFile({ method, url }, root)

describe('respondAppFile', () => {
  it('serves the built files with their types', async () => {
    const page = await get('kettu-app://app/index.html#recover')
    expect(await page.text()).toBe('<p>page</p>')
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8')
    const script = await get('kettu-app://app/assets/index-DVoHNO1c.js')
    expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(script.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it.each([
    'kettu-app://app/../secret.js',
    'kettu-app://app/assets/../../secret.js',
    'kettu-app://app/%2e%2e/secret.js',
    'kettu-app://app/..%2Fsecret.js',
    'kettu-app://app/..%5Csecret.js',
    'kettu-app://app/..\\secret.js',
    'kettu-app://app//etc/passwd',
    'kettu-app://app/C:/secret.js',
    'kettu-app://app/.env',
    'kettu-app://other/index.html',
    'file:///index.html',
  ])('serves nothing for %s', async (url) => {
    const response = await get(url)
    expect(response.ok).toBe(false)
    expect(await response.text()).toBe('')
  })

  it('only reads', async () => {
    expect((await get('kettu-app://app/index.html', 'POST')).status).toBe(405)
  })
})

describe('isForeignAppRequest', () => {
  const own = (url: string | undefined) => url === 'kettu-app://app/index.html'
  const request = (frame: Partial<WebFrameMain> | null, resourceType = 'script') => ({
    url: 'kettu-app://app/assets/index-DVoHNO1c.js',
    resourceType: resourceType as 'script',
    frame: frame as WebFrameMain | null,
  })
  const page = { parent: null, url: 'kettu-app://app/index.html' }

  it('lets the page and its workers read, and no other frame', () => {
    expect(isForeignAppRequest(request(page), own)).toBe(false)
    expect(isForeignAppRequest(request(null), own)).toBe(false)
    const inside = { parent: page as WebFrameMain, url: 'kettu-artifact://a/frame/' }
    expect(isForeignAppRequest(request(inside), own)).toBe(true)
    expect(isForeignAppRequest(request(inside, 'subFrame'), own)).toBe(true)
    expect(isForeignAppRequest(request({ parent: null, url: 'file:///x.html' }), own)).toBe(true)
  })
})
