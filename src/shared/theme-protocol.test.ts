import { describe, expect, it } from 'vitest'
import {
  isThemeAnimatedImageAsset,
  isThemeAudioAsset,
  isThemeFontAsset,
  isThemeVideoAsset,
  parseThemeAssetUrl,
  THEME_SCHEME,
  themeAssetMimeType,
  themeAssetUrl,
} from './theme-protocol'

describe('theme-protocol', () => {
  it('builds and parses canonical asset URLs and valid .svg#<id> filter fragments', () => {
    const url = themeAssetUrl('frosted-glass', 'assets/aura-light.svg', 3)
    expect(url).toBe(`${THEME_SCHEME}://frosted-glass/assets/aura-light.svg?v=3`)
    expect(parseThemeAssetUrl(url!)).toEqual({
      themeId: 'frosted-glass',
      assetPath: 'assets/aura-light.svg',
      mimeType: 'image/svg+xml',
    })

    const filterUrl = themeAssetUrl('frosted-glass', 'assets/lens.svg', 3, 'refract')
    expect(filterUrl).toBe(`${THEME_SCHEME}://frosted-glass/assets/lens.svg?v=3#refract`)
    expect(parseThemeAssetUrl(filterUrl!)).toEqual({
      themeId: 'frosted-glass',
      assetPath: 'assets/lens.svg',
      mimeType: 'image/svg+xml',
      fragment: 'refract',
    })
    expect(themeAssetUrl('frosted-glass', 'assets/bg.png', 3, 'refract')).toBeNull()
    expect(themeAssetUrl('frosted-glass', 'assets/lens.svg', 3, '1bad')).toBeNull()
    expect(themeAssetUrl('frosted-glass', 'assets/lens.svg', 3, '')).toBeNull()
  })

  it('rejects path traversal, encoding tricks, built-in id, and non-asset paths', () => {
    const blocked = [
      'https://frosted-glass/assets/aura.svg',
      'kettu-theme://kettu/assets/aura.svg',
      'kettu-theme://../assets/aura.svg',
      'kettu-theme://frosted-glass/theme.json',
      'kettu-theme://frosted-glass/theme.css',
      'kettu-theme://frosted-glass/assets/../theme.json',
      'kettu-theme://frosted-glass/assets/%2e%2e/theme.json',
      'kettu-theme://frosted-glass/assets/sub%2f..%2fsecret.png',
      'kettu-theme://frosted-glass/assets/a%5cb.png',
      'kettu-theme://frosted-glass/assets/a%00.png',
      'kettu-theme://frosted-glass/assets/dir/',
      'kettu-theme://frosted-glass/assets/aura.svg?foo=1',
      'kettu-theme://frosted-glass/assets/bg.png#hash',
      'kettu-theme://frosted-glass/assets/aura.svg#',
      'kettu-theme://frosted-glass/assets/aura.svg#1bad',
      'kettu-theme://frosted-glass/assets/aura.svg#a/b',
      'kettu-theme://frosted-glass/assets/aura.svg#a#b',
      'kettu-theme://frosted-glass/assets/aura.svg#a?v=1',
      'kettu-theme://user@frosted-glass/assets/aura.svg',
      'kettu-theme://frosted-glass:8080/assets/aura.svg',
      'kettu-theme://-invalid/assets/aura.svg',
      'kettu-theme://bad_id/assets/aura.svg',
    ]
    for (const url of blocked) {
      expect(parseThemeAssetUrl(url), url).toBeNull()
    }
  })

  it('enforces strict MIME allowlist and keeps JSON off the URL scheme by default', () => {
    expect(themeAssetMimeType('assets/bg.png')).toBe('image/png')
    expect(themeAssetMimeType('assets/icon.svg')).toBe('image/svg+xml')
    expect(themeAssetMimeType('assets/loop.mp4')).toBe('video/mp4')
    expect(themeAssetMimeType('assets/font.woff2')).toBe('font/woff2')
    expect(themeAssetMimeType('assets/chime.wav')).toBe('audio/wav')
    expect(themeAssetMimeType('assets/code.json')).toBeNull()
    expect(themeAssetMimeType('assets/code.json', { allowCode: true })).toBe('application/json')
    expect(themeAssetMimeType('assets/evil.html')).toBeNull()
    expect(themeAssetMimeType('assets/evil.js')).toBeNull()
  })

  it('classifies media, font, and audio asset extensions', () => {
    expect(isThemeVideoAsset('assets/bg.webm')).toBe(true)
    expect(isThemeVideoAsset('assets/bg.png')).toBe(false)
    expect(isThemeAnimatedImageAsset('assets/anim.gif')).toBe(true)
    expect(isThemeAnimatedImageAsset('assets/anim.webp')).toBe(true)
    expect(isThemeAnimatedImageAsset('assets/still.png')).toBe(false)
    expect(isThemeFontAsset('assets/mono.woff2')).toBe(true)
    expect(isThemeAudioAsset('assets/ping.wav')).toBe(true)
  })
})
