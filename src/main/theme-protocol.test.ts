import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isThemePreviewAsset } from '@shared/theme-protocol'
import type { Theme } from '@shared/themes'
import { drawsThemes, mayRequestThemeAsset, respondThemeAsset } from './theme-protocol'
import { resolveSafeFileInRoot } from './themes'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kettu-theme-proto-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('main theme-protocol security boundary', () => {
  it('serves only allowed active theme assets, read-only, with strict MIME and security headers', async () => {
    const root = makeTempDir()
    const activeDir = join(root, 'frosted-glass')
    const otherDir = join(root, 'other-theme')
    const outsideFile = join(root, 'secret.png')
    mkdirSync(join(activeDir, 'assets', 'subdir'), { recursive: true })
    mkdirSync(join(otherDir, 'assets'), { recursive: true })
    writeFileSync(
      join(activeDir, 'assets', 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
    )
    writeFileSync(join(activeDir, 'assets', 'code.json'), '{"name":"x"}')
    writeFileSync(join(activeDir, 'theme.json'), '{"kettuTheme":2}')
    writeFileSync(join(otherDir, 'assets', 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    writeFileSync(outsideFile, 'SECRET_DATA')
    symlinkSync(outsideFile, join(activeDir, 'assets', 'escape.png'))

    const roots = new Map([
      ['frosted-glass', activeDir],
      ['other-theme', otherDir],
    ])
    let allowed = new Set<string>(['frosted-glass'])
    const store = {
      allowedThemeIds: () => allowed,
      isPreviewAsset: () => false,
      resolveAssetPath: async (id: string, asset: string) => {
        const pkgRoot = roots.get(id)
        return pkgRoot ? resolveSafeFileInRoot(pkgRoot, asset) : null
      },
    }

    // Valid active asset succeeds with nosniff + sandbox CSP.
    const ok = await respondThemeAsset(
      new Request('kettu-theme://frosted-glass/assets/icon.svg?v=1'),
      store,
    )
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('image/svg+xml')
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff')
    expect(ok.headers.get('content-security-policy')).toBe(
      "default-src 'none'; img-src data:; sandbox",
    )
    expect(await ok.text()).toContain('<svg')

    // Valid SVG filter fragment URL serves the SVG cleanly while non-SVG or invalid fragments fail.
    const okFrag = await respondThemeAsset(
      new Request('kettu-theme://frosted-glass/assets/icon.svg?v=1#refract'),
      store,
    )
    expect(okFrag.status).toBe(200)
    expect(okFrag.headers.get('content-type')).toBe('image/svg+xml')
    expect(await okFrag.text()).toContain('<svg')

    // Read-only: POST/PUT/DELETE rejected with 405.
    const post = await respondThemeAsset(
      new Request('kettu-theme://frosted-glass/assets/icon.svg', { method: 'POST' }),
      store,
    )
    expect(post.status).toBe(405)

    // HEAD returns metadata without body.
    const head = await respondThemeAsset(
      new Request('kettu-theme://frosted-glass/assets/icon.svg', { method: 'HEAD' }),
      store,
    )
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')

    // Range request returns 206 Partial Content; invalid range returns 416.
    const partial = await respondThemeAsset(
      new Request('kettu-theme://frosted-glass/assets/icon.svg', {
        headers: { range: 'bytes=0-3' },
      }),
      store,
    )
    expect(partial.status).toBe(206)
    expect(await partial.text()).toBe('<svg')

    const badRange = await respondThemeAsset(
      new Request('kettu-theme://frosted-glass/assets/icon.svg', {
        headers: { range: 'bytes=9999-10000' },
      }),
      store,
    )
    expect(badRange.status).toBe(416)

    // Other installed theme is blocked (404).
    const other = await respondThemeAsset(
      new Request('kettu-theme://other-theme/assets/icon.svg'),
      store,
    )
    expect(other.status).toBe(404)

    // Traversal, manifest, directory listing, symlink escape, and .json are all blocked (404).
    const blockedUrls = [
      'kettu-theme://frosted-glass/theme.json',
      'kettu-theme://frosted-glass/assets/../theme.json',
      'kettu-theme://frosted-glass/assets/%2e%2e/theme.json',
      'kettu-theme://frosted-glass/assets/subdir',
      'kettu-theme://frosted-glass/assets/escape.png',
      'kettu-theme://frosted-glass/assets/code.json',
      'kettu-theme://frosted-glass/assets/icon.svg#',
      'kettu-theme://frosted-glass/assets/icon.svg#1bad',
      'kettu-theme://frosted-glass/assets/escape.png#refract',
    ]
    for (const url of blockedUrls) {
      const res = await respondThemeAsset(new Request(url), store)
      expect(res.status, url).toBe(404)
    }

    // Safe mode clears allowed set -> even previously active asset returns 404.
    allowed = new Set()
    const inSafe = await respondThemeAsset(
      new Request('kettu-theme://frosted-glass/assets/icon.svg'),
      store,
    )
    expect(inSafe.status).toBe(404)
  })

  it('serves a theme not in use only the previews its manifest names (#8823)', async () => {
    const root = makeTempDir()
    const dir = join(root, 'atelier')
    mkdirSync(join(dir, 'assets'), { recursive: true })
    for (const name of ['preview.png', 'light.png', 'dark.png', 'other.png', 'ui.woff2']) {
      writeFileSync(join(dir, 'assets', name), name)
    }
    writeFileSync(join(dir, 'theme.css'), 'body{}')
    writeFileSync(join(root, 'secret.png'), 'SECRET_DATA')
    symlinkSync(join(root, 'secret.png'), join(dir, 'assets', 'linked.png'))

    let safeMode = false
    let theme: Theme = {
      format: 2,
      name: 'Atelier',
      preview: 'assets/preview.png',
      previews: { light: 'assets/light.png', dark: 'assets/dark.png' },
    }
    const source = {
      allowedThemeIds: () => new Set<string>(),
      isPreviewAsset: (id: string, asset: string) =>
        !safeMode && id === 'atelier' && isThemePreviewAsset(theme, asset),
      resolveAssetPath: (_id: string, asset: string) => resolveSafeFileInRoot(dir, asset),
    }
    const status = async (path: string) =>
      (await respondThemeAsset(new Request(`kettu-theme://${path}`), source)).status

    for (const name of ['preview.png', 'light.png', 'dark.png']) {
      expect(await status(`atelier/assets/${name}?v=1`), name).toBe(200)
    }
    for (const path of [
      'atelier/assets/other.png',
      'atelier/assets/ui.woff2',
      'atelier/theme.css',
      'atelier/theme.json',
      'atelier/assets/../../secret.png',
      'atelier/assets/%2e%2e/%2e%2e/secret.png',
      'another/assets/preview.png',
    ]) {
      expect(await status(path), path).toBe(404)
    }

    // Naming a symlink or a user's tweak file as the preview opens neither.
    theme = { ...theme, preview: 'assets/linked.png' }
    expect(await status('atelier/assets/linked.png')).toBe(404)
    expect(
      isThemePreviewAsset({ ...theme, preview: 'assets/tweaks/a.png' }, 'assets/tweaks/a.png'),
    ).toBe(false)

    safeMode = true
    expect(await status('atelier/assets/light.png')).toBe(404)
  })

  it('restricts kettu-theme: requests to the main renderer frame only', () => {
    const isWindowPage = (url: string | undefined) => url === 'file:///app/index.html'
    expect(
      mayRequestThemeAsset(
        { url: 'file:///app/index.html', parent: null } as unknown as Electron.WebFrameMain,
        isWindowPage,
      ),
    ).toBe(true)
    expect(
      mayRequestThemeAsset(
        {
          url: 'kettu-artifact://a1/index.html',
          parent: { url: 'file:///app/index.html' },
        } as unknown as Electron.WebFrameMain,
        isWindowPage,
      ),
    ).toBe(false)
    expect(
      mayRequestThemeAsset(
        { url: 'https://example.com', parent: null } as unknown as Electron.WebFrameMain,
        isWindowPage,
      ),
    ).toBe(false)
  })

  it("serves the window's page and the menu bar panel's, and no other page of Kettu's", () => {
    expect(
      (['index', 'tray', 'overlay', 'computer-overlay', null] as const).map(drawsThemes),
    ).toEqual([true, true, false, false, false])
  })

  it.each([
    ['index.html', ['img-src', 'media-src', 'font-src']],
    ['tray.html', ['img-src', 'font-src']],
  ])('allows kettu-theme: in the CSP of %s strictly for %j', (page, open) => {
    const html = readFileSync(join(process.cwd(), 'src/renderer', page), 'utf8')
    const match = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)
    expect(match).not.toBeNull()
    const directives = new Map(
      match![1]!
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const [name, ...values] = part.split(/\s+/)
          return [name!, values]
        }),
    )
    for (const name of open) expect(directives.get(name)).toContain('kettu-theme:')
    for (const [name, values] of directives) {
      if (open.includes(name)) continue
      expect(values, `unexpected kettu-theme: in ${name}`).not.toContain('kettu-theme:')
    }
    // Nothing of a theme may bring in code or reach another address.
    expect(directives.get('default-src')).toEqual(["'self'"])
    expect(directives.get('script-src')?.filter((value) => /unsafe|:\/\/|\*/.test(value))).toEqual(
      [],
    )
  })
})
