import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  defaultRehypePlugins,
  Streamdown,
  type Components,
  type ExtraProps,
  type StreamdownProps,
} from 'streamdown'
import { describe, expect, it } from 'vitest'
import { previewImagePath } from '@renderer/features/files/file-refs'
import { cjkPlugin } from './cjk-plugin'
import {
  imageSizeStyle,
  isLocalImage,
  localImageTarget,
  parseImageDimension,
  rehypeLocalImages,
  spacedImages,
} from './local-images'
import { rehypePlugins } from './rehype'
import { remarkPlugins } from './remark'

interface CapturedImage {
  src: string
  local: string | null
  alt: string
  width: string | number | undefined
  height: string | number | undefined
}

function renderWithCapture(
  markdown: string,
  plugins: NonNullable<StreamdownProps['rehypePlugins']> = rehypePlugins,
): { html: string; images: CapturedImage[] } {
  const images: CapturedImage[] = []
  const components: Components = {
    img: (props: ComponentProps<'img'> & ExtraProps) => {
      const src = typeof props.src === 'string' ? props.src : ''
      const local = localImageTarget(src)
      images.push({
        src,
        local,
        alt: props.alt ?? '',
        width: props.width,
        height: props.height,
      })
      return createElement('img', {
        'data-local': local ?? '',
        'data-src': src,
        alt: props.alt ?? '',
        width: props.width,
        height: props.height,
      })
    },
  }
  const html = renderToStaticMarkup(
    createElement(
      Streamdown,
      {
        mode: 'streaming',
        parseIncompleteMarkdown: false,
        skipHtml: true,
        plugins: { cjk: cjkPlugin },
        remarkPlugins,
        rehypePlugins: plugins,
        components,
        linkSafety: { enabled: false },
        controls: false,
      },
      markdown,
    ),
  )
  return { html, images }
}

describe('isLocalImage and localImageTarget', () => {
  it('accepts local relative, rooted, home, drive, and file URI paths', () => {
    for (const url of [
      'docs/test.png',
      './docs/test.png',
      '../assets/logo.png',
      '  docs/test.png  ',
      '\n  docs/test.png\n',
      '/Users/demo/screen.png',
      '~/Pictures/screen.png',
      'C:\\Users\\demo\\screen.png',
      'file:///Users/demo/screen.png',
      'docs/my screenshot.png',
    ]) {
      expect(isLocalImage(url), url).toBe(true)
    }
  })

  it('rejects empty, fragment, remote, protocol-relative, data, and control-char URLs', () => {
    for (const url of [
      '',
      '   ',
      '#section',
      '  #section',
      'https://example.com/a.png',
      'http://example.com/a.png',
      '  https://example.com/a.png',
      '//evil.com/a.png',
      '  //evil.com/a.png',
      '/\\evil.com/a.png',
      '\\/evil.com/a.png',
      'javascript:alert(1)',
      '  javascript:alert(1)',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      '\u0001javascript:alert(1)',
      'vbscript:msgbox(1)',
      'data:image/png;base64,iVBORw0KGgo=',
      'data:image/svg+xml,<svg onload=alert(1)>',
      'blob:https://example.com/1234',
    ]) {
      expect(isLocalImage(url), JSON.stringify(url)).toBe(false)
    }
  })

  it('rejects forged local-image prefixes carrying non-local or malformed targets', () => {
    expect(localImageTarget('/#local-image:docs%2Ftest.png')).toBe('docs/test.png')
    expect(localImageTarget('/#local-image:javascript%3Aalert(1)')).toBeNull()
    expect(localImageTarget('/#local-image:https%3A%2F%2Fevil.com%2Fx.png')).toBeNull()
    expect(localImageTarget('/#local-image:data%3Aimage%2Fpng%3Bbase64%2Cabc')).toBeNull()
    expect(localImageTarget('/#local-image:%E0%A4%A')).toBeNull()
    expect(localImageTarget('/docs/test.png')).toBeNull()
  })
})

describe('parseImageDimension and imageSizeStyle', () => {
  it('parses bounded pixel and percentage dimensions and rejects unsafe values', () => {
    expect(parseImageDimension(840)).toEqual({ value: 840, unit: 'px', css: '840px' })
    expect(parseImageDimension('840')).toEqual({ value: 840, unit: 'px', css: '840px' })
    expect(parseImageDimension('840px')).toEqual({ value: 840, unit: 'px', css: '840px' })
    expect(parseImageDimension(' 50% ')).toEqual({ value: 50, unit: '%', css: '50%' })
    expect(parseImageDimension('150%')).toEqual({ value: 100, unit: '%', css: '100%' })

    for (const invalid of [
      undefined,
      '',
      '0',
      '-20',
      'auto',
      '100vw',
      'calc(100% - 10px)',
      'expression(alert(1))',
      '840px; position: fixed',
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(
        parseImageDimension(invalid as string | number | undefined),
        String(invalid),
      ).toBeNull()
    }
  })

  it('computes distortion-free inline size styles from width, height, and natural aspect ratio', () => {
    const w840 = parseImageDimension('840')
    const w50pct = parseImageDimension('50%')
    const h200 = parseImageDimension('200')
    const h420 = parseImageDimension('420')

    expect(imageSizeStyle(null, null, 1680, 840)).toBeUndefined()
    expect(imageSizeStyle(w840, null, 1680, 840)).toEqual({ width: '840px' })
    expect(imageSizeStyle(w50pct, null, 1680, 840)).toEqual({ width: '50%' })
    expect(imageSizeStyle(w840, h420, 1680, 840)).toEqual({ width: '840px' })
    expect(imageSizeStyle(w840, h200, 1680, 840)).toEqual({ width: '400px' })
    expect(imageSizeStyle(null, h200, 1680, 840)).toEqual({ width: '400px' })
    expect(imageSizeStyle(null, h200)).toEqual({ maxHeight: '200px' })
    expect(imageSizeStyle(w50pct, h200)).toEqual({
      width: '50%',
      maxHeight: '200px',
      objectFit: 'contain',
    })
  })
})

describe('Markdown HTML <img> local-image rewriting in Rehype pipeline (#3855)', () => {
  it('rewrites raw HTML relative local images before rehype-harden without double-encoding standard Markdown images', () => {
    const standard = renderWithCapture('![standard](docs/test.png)')
    expect(standard.html).not.toContain('Image blocked')
    expect(standard.images).toEqual([
      {
        src: '/#local-image:docs%2Ftest.png',
        local: 'docs/test.png',
        alt: 'standard',
        width: undefined,
        height: undefined,
      },
    ])

    const bareRelative = renderWithCapture(
      '<img src="docs/test.png" alt="Test screenshot" width="840" />',
    )
    expect(bareRelative.html).not.toContain('Image blocked')
    expect(bareRelative.images).toEqual([
      {
        src: '/#local-image:docs%2Ftest.png',
        local: 'docs/test.png',
        alt: 'Test screenshot',
        width: 840,
        height: undefined,
      },
    ])

    const percentWidth = renderWithCapture(
      '<img src="docs/test.png" alt="Half width" width="50%" />',
    )
    expect(percentWidth.html).not.toContain('Image blocked')
    expect(percentWidth.images).toEqual([
      {
        src: '/#local-image:docs%2Ftest.png',
        local: 'docs/test.png',
        alt: 'Half width',
        width: '50%',
        height: undefined,
      },
    ])

    const dotRelative = renderWithCapture('<img src="./docs/test.png" alt="Dot relative" />')
    expect(dotRelative.html).not.toContain('Image blocked')
    expect(dotRelative.images).toEqual([
      {
        src: '/#local-image:.%2Fdocs%2Ftest.png',
        local: './docs/test.png',
        alt: 'Dot relative',
        width: undefined,
        height: undefined,
      },
    ])
  })

  it('handles centered wrapper divs, multi-line HTML blocks, file URIs, Windows paths, and strips unsafe attributes', () => {
    const centered = renderWithCapture(
      '<div align="center"><img src="docs/screenshots/nodes-showcase.png" alt="Showcase" width="840" height="420" /></div>',
    )
    expect(centered.html).not.toContain('Image blocked')
    expect(centered.html).toContain('<div align="center">')
    expect(centered.images).toEqual([
      {
        src: '/#local-image:docs%2Fscreenshots%2Fnodes-showcase.png',
        local: 'docs/screenshots/nodes-showcase.png',
        alt: 'Showcase',
        width: 840,
        height: 420,
      },
    ])

    const sanitized = renderWithCapture(
      '<img src="docs/test.png" alt="safe" width="600" onerror="alert(1)" style="width:9999px" />',
    )
    expect(sanitized.html).not.toContain('onerror')
    expect(sanitized.html).not.toContain('alert(1)')
    expect(sanitized.html).not.toContain('9999px')
    expect(sanitized.images[0]?.local).toBe('docs/test.png')

    const fileAndDrive = renderWithCapture(
      '<img src="file:///Users/demo/a.png" alt="file" />\n\n<img src="C:\\Users\\demo\\b.png" alt="win" />',
    )
    expect(fileAndDrive.html).not.toContain('Image blocked')
    expect(fileAndDrive.images.map((img) => img.local)).toEqual([
      'file:///Users/demo/a.png',
      'C:\\Users\\demo\\b.png',
    ])

    const code = renderWithCapture('`<img src="docs/test.png" width="840" />`')
    expect(code.images).toEqual([])
    expect(code.html).toContain('&lt;img src=&quot;docs/test.png&quot; width=&quot;840&quot; /&gt;')
  })

  it('keeps javascript:, entity-encoded schemes, data:, remote, protocol-relative, and path escapes blocked', () => {
    for (const malicious of [
      '<img src="javascript:alert(1)" alt="js-xss" />',
      '<img src="&#106;avascript:alert(1)" alt="entity-xss" />',
      '<img src="java&#x09;script:alert(1)" alt="tab-xss" />',
      '<img src="  javascript:alert(1)" alt="space-xss" />',
      '<img src="data:image/png;base64,iVBORw0KGgo=" alt="data-png" />',
      '<img src="data:image/svg+xml,<svg onload=alert(1)>" alt="data-svg" />',
    ]) {
      const rendered = renderWithCapture(malicious)
      expect(rendered.images, malicious).toEqual([])
      expect(rendered.html, malicious).toContain('Image blocked')
    }

    // Remote URLs are never rewritten to local images and obey rehype-harden origin rules.
    const remote = renderWithCapture('<img src="https://example.com/pic.png" alt="remote" />')
    expect(remote.images).toHaveLength(1)
    expect(remote.images[0]?.local).toBeNull()
    expect(remote.images[0]?.src).toBe('https://example.com/pic.png')

    const [hardenPlugin, hardenOptions] = defaultRehypePlugins.harden as [
      unknown,
      Record<string, unknown>,
    ]
    const strictRehypePlugins = [
      defaultRehypePlugins.raw,
      rehypeLocalImages,
      defaultRehypePlugins.sanitize,
      [
        hardenPlugin,
        {
          ...hardenOptions,
          defaultOrigin: 'https://trusted.example',
          allowedImagePrefixes: ['https://trusted.example/'],
        },
      ],
    ] as NonNullable<StreamdownProps['rehypePlugins']>

    const blockedRemote = renderWithCapture(
      '<img src="https://evil.example/tracker.png" alt="blocked-remote" />',
      strictRehypePlugins,
    )
    expect(blockedRemote.images).toEqual([])
    expect(blockedRemote.html).toContain('Image blocked: blocked-remote')

    // Protocol-relative URLs are never treated as local images.
    const protoRelative = renderWithCapture('<img src="//evil.example/pic.png" alt="proto" />')
    expect(protoRelative.images.every((img) => img.local === null)).toBe(true)
    expect(protoRelative.html).not.toContain('evil.example')

    // Path traversal escapes are still rejected by previewImagePath at the project root boundary.
    const traversal = renderWithCapture('<img src="../../etc/passwd.png" alt="escape" />')
    const written = traversal.images[0]?.local ?? ''
    expect(written).toBe('../../etc/passwd.png')
    expect(previewImagePath(written, { projectPath: '/repo', path: 'README.md' })).toBeNull()
    expect(previewImagePath(written, { projectPath: '/repo', path: 'docs/guide.md' })).toBeNull()

    // In-repo relative parent navigation from a subfolder still resolves safely inside the repo.
    const sibling = renderWithCapture('<img src="../assets/logo.png" alt="sibling" />')
    expect(
      previewImagePath(sibling.images[0]!.local!, { projectPath: '/repo', path: 'docs/guide.md' }),
    ).toBe('assets/logo.png')
  })
})

describe('spacedImages', () => {
  it('rewrites spaced local image paths after line-leading multi-backtick inline code', () => {
    const triple = ['```inline code```', '', '![photo](./my photo.png)'].join('\n')
    expect(spacedImages(triple)).toBe(
      ['```inline code```', '', '![photo](<./my photo.png>)'].join('\n'),
    )

    const quad = ['````inline ```code````', '', '![photo](./my photo.png)'].join('\n')
    expect(spacedImages(quad)).toBe(
      ['````inline ```code````', '', '![photo](<./my photo.png>)'].join('\n'),
    )

    // Keep spaced images inside the inline code span untouched while rewriting images outside it.
    const inlineAndAfter = '```![in code](./skip me.png)``` ![outside](./my photo.png)'
    expect(spacedImages(inlineAndAfter)).toBe(
      '```![in code](./skip me.png)``` ![outside](<./my photo.png>)',
    )
  })

  it('keeps spaced image paths inside real backtick fences and tilde fences with backtick info strings untouched', () => {
    const backtickFenced = [
      '```md',
      '![inside](./in fence.png)',
      '```',
      '',
      '![outside](./my photo.png)',
    ].join('\n')
    expect(spacedImages(backtickFenced)).toBe(
      ['```md', '![inside](./in fence.png)', '```', '', '![outside](<./my photo.png>)'].join('\n'),
    )

    // CommonMark §4.5: tilde code fence info strings may contain backticks.
    const tildeFenced = [
      '~~~ ```code```',
      '![inside](./in tilde.png)',
      '~~~',
      '',
      '![outside](./my photo.png)',
    ].join('\n')
    expect(spacedImages(tildeFenced)).toBe(
      [
        '~~~ ```code```',
        '![inside](./in tilde.png)',
        '~~~',
        '',
        '![outside](<./my photo.png>)',
      ].join('\n'),
    )
  })
})
