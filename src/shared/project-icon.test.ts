import { describe, expect, it } from 'vitest'
import {
  isValidProjectIconImageDataUrl,
  isValidProjectIconImageFile,
  parseProjectIcon,
  PROJECT_ICON_IMAGE_MAX_BYTES,
  PROJECT_ICON_SVG_MAX_BYTES,
  projectIconsEqual,
  sanitizeSvgMarkup,
  stripProjectIconDataUrl,
  validateProjectIcon,
} from './project-icon'

const SAMPLE_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgo='
const SAMPLE_SVG_DATA_URL = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='
const SAMPLE_FILE = '0123456789abcdef.png'

describe('project-icon model and validation', () => {
  it('validates built-in icons, emojis, and cached image icons while rejecting invalid payloads', () => {
    expect(validateProjectIcon({ kind: 'icon', value: 'rocket', color: 'blue' })).toEqual({
      ok: true,
      icon: { kind: 'icon', value: 'rocket', color: 'blue' },
    })
    expect(validateProjectIcon({ kind: 'emoji', value: ' 🦊 ' })).toEqual({
      ok: true,
      icon: { kind: 'emoji', value: '🦊' },
    })
    expect(validateProjectIcon({ kind: 'image', value: SAMPLE_FILE })).toEqual({
      ok: true,
      icon: { kind: 'image', value: SAMPLE_FILE },
    })
    expect(validateProjectIcon({ kind: 'image', value: '', dataUrl: SAMPLE_PNG_DATA_URL })).toEqual(
      {
        ok: true,
        icon: { kind: 'image', value: '', dataUrl: SAMPLE_PNG_DATA_URL },
      },
    )
    expect(
      validateProjectIcon({
        kind: 'image',
        value: '0123456789abcdef.svg',
        dataUrl: SAMPLE_SVG_DATA_URL,
      }),
    ).toEqual({
      ok: true,
      icon: {
        kind: 'image',
        value: '0123456789abcdef.svg',
        dataUrl: SAMPLE_SVG_DATA_URL,
      },
    })

    // Reject path traversal, raw data URLs in value, color on image, and unsupported MIME types.
    expect(validateProjectIcon({ kind: 'image', value: '../secret.png' }).ok).toBe(false)
    expect(validateProjectIcon({ kind: 'image', value: '/etc/passwd' }).ok).toBe(false)
    expect(validateProjectIcon({ kind: 'image', value: 'nested/icon.png' }).ok).toBe(false)
    expect(validateProjectIcon({ kind: 'image', value: SAMPLE_PNG_DATA_URL }).ok).toBe(false)
    expect(validateProjectIcon({ kind: 'image', value: '' }).ok).toBe(false)
    expect(validateProjectIcon({ kind: 'image', value: SAMPLE_FILE, color: 'red' }).ok).toBe(false)
    expect(
      validateProjectIcon({
        kind: 'image',
        value: '',
        dataUrl: 'data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4=',
      }).ok,
    ).toBe(false)
    expect(
      validateProjectIcon({
        kind: 'image',
        value: '',
        dataUrl: 'data:image/jpeg;base64,/9j/4AAQ',
      }).ok,
    ).toBe(false)
    expect(
      validateProjectIcon({
        kind: 'image',
        value: '',
        dataUrl: 'data:image/png;base64,not-valid-base64!',
      }).ok,
    ).toBe(false)

    // Reject oversized data URLs exceeding raster and SVG limits.
    const oversizedPng = `data:image/png;base64,${'A'.repeat(
      Math.ceil((PROJECT_ICON_IMAGE_MAX_BYTES + 1024) / 3) * 4,
    )}`
    const oversizedSvg = `data:image/svg+xml;base64,${'A'.repeat(
      Math.ceil((PROJECT_ICON_SVG_MAX_BYTES + 1024) / 3) * 4,
    )}`
    expect(isValidProjectIconImageDataUrl(oversizedPng)).toBe(false)
    expect(isValidProjectIconImageDataUrl(oversizedSvg)).toBe(false)
    expect(validateProjectIcon({ kind: 'image', value: '', dataUrl: oversizedPng }).ok).toBe(false)
  })

  it('parses persisted projects.json icons leniently and drops raw blobs or unsafe filenames', () => {
    expect(isValidProjectIconImageFile('0123456789abcdef.png')).toBe(true)
    expect(isValidProjectIconImageFile('0123456789abcdef.webp')).toBe(true)
    expect(isValidProjectIconImageFile('0123456789abcdef.svg')).toBe(true)
    expect(isValidProjectIconImageFile('0123456789abcdef.ico')).toBe(false)
    expect(isValidProjectIconImageFile('../0123456789abcdef.png')).toBe(false)
    expect(isValidProjectIconImageFile('ABCDEF0123456789.png')).toBe(false)

    // Persisted entries strip any stray dataUrl so projects.json never hydrates untrusted blobs.
    expect(
      parseProjectIcon({
        kind: 'image',
        value: SAMPLE_FILE,
        dataUrl: SAMPLE_PNG_DATA_URL,
      }),
    ).toEqual({ kind: 'image', value: SAMPLE_FILE })

    expect(parseProjectIcon({ kind: 'image', value: '../escape.png' })).toBeNull()
    expect(parseProjectIcon({ kind: 'image', value: SAMPLE_PNG_DATA_URL })).toBeNull()
    expect(parseProjectIcon({ kind: 'image', value: 'logo.png' })).toBeNull()
    expect(parseProjectIcon({ kind: 'unknown', value: 'x' })).toBeNull()

    expect(
      stripProjectIconDataUrl({ kind: 'image', value: SAMPLE_FILE, dataUrl: SAMPLE_PNG_DATA_URL }),
    ).toEqual({ kind: 'image', value: SAMPLE_FILE })
    expect(
      projectIconsEqual(
        { kind: 'image', value: SAMPLE_FILE, dataUrl: SAMPLE_PNG_DATA_URL },
        { kind: 'image', value: SAMPLE_FILE, dataUrl: SAMPLE_PNG_DATA_URL },
      ),
    ).toBe(true)
    expect(
      projectIconsEqual(
        { kind: 'image', value: SAMPLE_FILE, dataUrl: SAMPLE_PNG_DATA_URL },
        { kind: 'image', value: SAMPLE_FILE },
      ),
    ).toBe(false)
  })
})

describe('sanitizeSvgMarkup', () => {
  it('preserves safe vector logos, gradients, local refs, and Illustrator DOCTYPE while capping dimensions to 64px', () => {
    const raw = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<!-- Brand logo -->
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="256">
  <defs>
    <linearGradient id="g1" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#ff6600"/>
      <stop offset="100%" stop-color="#cc3300"/>
    </linearGradient>
    <style>.brand { fill: url(#g1); }</style>
  </defs>
  <rect class="brand" width="512" height="256" rx="32"/>
  <use href="#shape1"/>
</svg>`

    const clean = sanitizeSvgMarkup(raw)
    expect(clean).not.toBeNull()
    expect(clean).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(clean).toContain('viewBox="0 0 512 256"')
    expect(clean).toContain('width="64"')
    expect(clean).toContain('height="32"')
    expect(clean).toContain('linearGradient')
    expect(clean).toContain('fill: url(#g1)')
    expect(clean).toContain('href="#shape1"')
    expect(clean).not.toContain('DOCTYPE')
    expect(clean).not.toContain('<!--')
  })

  it('strips scripts, event handlers, foreignObject, links, external images, animations, and unsafe CSS', () => {
    const hostile = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)" viewBox="0 0 24 24">
      <script>alert('xss')</script>
      <foreignObject width="24" height="24"><body xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(2)"/></body></foreignObject>
      <style>@import url("https://evil.example/a.css"); .x { background: url(https://evil.example/track.png); }</style>
      <a href="javascript:alert(3)"><rect width="24" height="24"/></a>
      <image href="https://evil.example/pixel.png" width="24" height="24"/>
      <use xlink:href="https://evil.example/sprite.svg#icon"/>
      <animate attributeName="href" to="javascript:alert(4)"/>
      <circle cx="12" cy="12" r="10" fill="#2563eb" onclick="evil()" style="fill:&#x6a;avascript:alert(5)"/>
    </svg>`

    const clean = sanitizeSvgMarkup(hostile)
    expect(clean).not.toBeNull()
    expect(clean).toContain('<circle cx="12" cy="12" r="10" fill="#2563eb"/>')
    expect(clean).not.toMatch(/script/i)
    expect(clean).not.toMatch(/onload|onerror|onclick/i)
    expect(clean).not.toMatch(/foreignObject/i)
    expect(clean).not.toMatch(/javascript:/i)
    expect(clean).not.toMatch(/evil\.example/i)
    expect(clean).not.toMatch(/@import/i)
    expect(clean).not.toMatch(/<animate/i)
    expect(clean).not.toMatch(/<image/i)
    expect(clean).not.toMatch(/xmlns:xlink/i)
  })

  it('rejects XXE entity declarations, processing instructions, script-only SVGs, and oversized inputs', () => {
    const xxe = `<!DOCTYPE svg [ <!ENTITY lol "lol"> ]><svg><text>&lol;</text></svg>`
    expect(sanitizeSvgMarkup(xxe)).toBeNull()

    const stylesheetPi = `<?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?><svg><circle cx="5" cy="5" r="4"/></svg>`
    expect(sanitizeSvgMarkup(stylesheetPi)).toBeNull()

    const scriptOnly = `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`
    expect(sanitizeSvgMarkup(scriptOnly)).toBeNull()

    const htmlDoc = `<html><body><svg><rect width="10" height="10"/></svg></body></html>`
    expect(sanitizeSvgMarkup(htmlDoc)).toBeNull()

    const hugePath = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M0 0${' L1 1'.repeat(6000)}"/></svg>`
    expect(sanitizeSvgMarkup(hugePath)).toBeNull()
  })
})
