import { describe, expect, it } from 'vitest'
import { DocumentCodec } from '@renderer/viewers/document/markdown-doc'
import { previewImagePath } from './file-refs'
import {
  collectReaderImages,
  isStandaloneHtmlImages,
  parseHtmlImages,
} from './markdown-reader-html-images'

const codec = new DocumentCodec()

describe('MarkdownReader HTML <img> extraction (#3855)', () => {
  it('collects local images from Markdown syntax, HTML blocks, standalone img tags, inline prose, and tables', () => {
    const markdown = [
      '# README',
      '',
      '![standard](docs/standard.png)',
      '',
      '<img src="docs/test.png" alt="Test" width="840" />',
      '',
      '<img src="./docs/dot.png" alt="Dot" />',
      '',
      '<div align="center"><img src="docs/screenshots/nodes-showcase.png" alt="Main UI" width="840" /></div>',
      '',
      '<p align="center">',
      '  <a href="https://example.com"><img src="docs/logo.png" alt="Logo" width="120" height="60" /></a>',
      '</p>',
      '',
      '<picture>',
      '  <source media="(prefers-color-scheme: dark)" srcset="docs/dark.png" />',
      '  <img src="docs/light.png" alt="Demo" width="840" />',
      '</picture>',
      '',
      'Inline <img src="docs/icon.png" alt="icon" width="20" /> text.',
      '',
      '| Preview |',
      '| --- |',
      '| <img src="docs/cell.png" width="200" /> |',
    ].join('\n')

    const { content } = codec.read(markdown)
    expect(collectReaderImages(content)).toEqual([
      'docs/standard.png',
      'docs/test.png',
      './docs/dot.png',
      'docs/screenshots/nodes-showcase.png',
      'docs/logo.png',
      'docs/light.png',
      'docs/icon.png',
      'docs/cell.png',
    ])
  })

  it('extracts alignment, safe web hrefs, decoded entities, and bounded dimensions', () => {
    const html = [
      '<div align="center">',
      '  <a href="https://kettu.sh/docs">',
      '    <img src="docs/a&amp;b.png" alt="A &amp; B &gt; C" title="Preview" width="840" height="420" />',
      '  </a>',
      '</div>',
    ].join('\n')
    const [img] = parseHtmlImages(html)
    expect(img).toMatchObject({
      src: 'docs/a&b.png',
      alt: 'A & B > C',
      title: 'Preview',
      width: { value: 840, unit: 'px', css: '840px' },
      height: { value: 420, unit: 'px', css: '420px' },
      align: 'center',
      href: 'https://kettu.sh/docs',
    })

    // Unsafe href schemes and invalid dimensions are stripped.
    const unsafe = parseHtmlImages(
      '<a href="javascript:alert(1)"><img src="docs/pic.png" width="calc(100%)" height="-5" /></a>',
    )
    expect(unsafe[0]?.href).toBeNull()
    expect(unsafe[0]?.width).toBeNull()
    expect(unsafe[0]?.height).toBeNull()
  })

  it('distinguishes standalone HTML image blocks from mixed inline prose', () => {
    expect(isStandaloneHtmlImages('<img src="docs/test.png" alt="test" width="840" />')).toBe(true)
    expect(
      isStandaloneHtmlImages(
        '<a href="https://example.com"><img src="docs/logo.png" width="120" /></a>',
      ),
    ).toBe(true)
    expect(isStandaloneHtmlImages('Click <img src="docs/icon.png" width="20" /> here')).toBe(false)
    expect(isStandaloneHtmlImages('No images here')).toBe(false)
  })

  it('ignores images inside code, comments, and unsafe containers, and rejects remote/unsafe schemes and path escapes', () => {
    const markdown = [
      'Inline code `<img src="docs/code.png" />` stays literal.',
      '',
      '```html',
      '<img src="docs/fenced.png" />',
      '```',
      '',
      '<!-- <img src="docs/commented.png" /> -->',
      '',
      '<div><script>const s = "<img src=\\"docs/script.png\\" />"</script></div>',
      '',
      '<div><svg><img src="docs/svg.png" /></svg></div>',
      '',
      '<img src="javascript:alert(1)" alt="js" />',
      '',
      '<img src="&#106;avascript:alert(1)" alt="entity-js" />',
      '',
      '<img src="java&#x09;script:alert(1)" alt="tab-js" />',
      '',
      '<img src="data:image/png;base64,iVBORw0KGgo=" alt="data" />',
      '',
      '<img src="https://evil.example/tracker.png" alt="remote" />',
      '',
      '<img src="//evil.example/proto.png" alt="proto" />',
    ].join('\n')

    const { content } = codec.read(markdown)
    expect(collectReaderImages(content)).toEqual([])

    const escapeDoc = codec.read('<img src="../../etc/passwd.png" alt="escape" />').content
    const extracted = collectReaderImages(escapeDoc)
    expect(extracted).toEqual(['../../etc/passwd.png'])
    expect(previewImagePath(extracted[0]!, { projectPath: '/repo', path: 'README.md' })).toBeNull()
  })
})
