import { describe, expect, it } from 'vitest'
import { isLegacyCanvas, splitLegacyCanvas } from './canvas-legacy'

const page = (name: string, size = '') =>
  `<section data-page="${name}"${size ? ` data-page-size="${size}"` : ''}><p>${name}</p></section>`

describe('converting an old canvas', () => {
  it('puts each group on a page of its own and each marked element in a frame', () => {
    const html =
      '<!DOCTYPE html><html lang="en"><head><style>p{margin:0}</style></head><body class="b">' +
      `<div data-page-group="1 Home">${page('Feed')}${page('Detail', '390x844')}</div>` +
      `<div data-page-group="">${page('')}</div>` +
      '<script>window.x = 1</script></body></html>'
    expect(isLegacyCanvas(html)).toBe(true)
    const split = splitLegacyCanvas(html, new Set(['index.html']))!
    expect(split.doc.canvases).toEqual([
      { id: 'group-1', name: '1 Home' },
      { id: 'group-2', name: 'Group 2' },
    ])
    expect(split.doc.pages.map((p) => [p.canvas, p.name, p.file, p.width, p.height])).toEqual([
      ['group-1', 'Feed', 'feed.html', 1280, 800],
      ['group-1', 'Detail', 'detail.html', 390, 844],
      ['group-2', 'Frame 3', 'frame-3.html', 1280, 800],
    ])
    // Each frame keeps the old head, the body's attributes and the body's scripts.
    const feed = split.files.get('feed.html')!
    expect(feed).toContain('<html lang="en">')
    expect(feed).toContain('<style>p{margin:0}</style>')
    expect(feed).toContain('<body class="b">')
    expect(feed).toContain('<script>window.x = 1</script>')
    expect(feed).not.toContain('Detail')
  })

  it('wraps a row after six frames, below the tallest of the row with room for the names', () => {
    const html = `<html><body>${Array.from({ length: 7 }, (_, i) => page(`F${i}`)).join('')}</body></html>`
    const { doc } = splitLegacyCanvas(html, new Set())!
    expect(doc.canvases).toEqual([{ id: 'canvas-1', name: 'Page 1' }])
    expect(doc.pages[5]).toMatchObject({ x: 5 * (1280 + 48), y: 0 })
    expect(doc.pages[6]).toMatchObject({ x: 0, y: 800 + 220 })
  })

  it('takes no file name the version already holds', () => {
    const html = `<html><body>${page('Home')}${page('Home')}</body></html>`
    const { doc } = splitLegacyCanvas(html, new Set(['home.html']))!
    expect(doc.pages.map((p) => p.file)).toEqual(['home-2.html', 'home-3.html'])
  })

  it('leaves a page of one frame alone', () => {
    expect(splitLegacyCanvas(`<html><body>${page('Only')}</body></html>`, new Set())).toBeNull()
  })
})
