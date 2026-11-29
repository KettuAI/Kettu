import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createElement, isValidElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createAnimatePlugin, Streamdown, type Components, type ExtraProps } from 'streamdown'
import { describe, expect, it } from 'vitest'

const ROOT = path.resolve(import.meta.dirname, '../../../../../..')

interface HastText {
  type: 'text'
  value: string
}

interface HastElement {
  type: 'element'
  tagName: string
  properties: Record<string, unknown>
  children: HastChild[]
}

type HastChild = HastText | HastElement

interface HastRoot {
  type: 'root'
  children: HastChild[]
}

function text(value: string): HastText {
  return { type: 'text', value }
}

function el(
  tagName: string,
  children: HastChild[] = [],
  properties: Record<string, unknown> = {},
): HastElement {
  return { type: 'element', tagName, properties, children }
}

function root(...children: HastChild[]): HastRoot {
  return { type: 'root', children }
}

function makeTimeline(getNow: () => number, maxBacklogMs = 60) {
  let committed = 0
  let cursor = 0
  return {
    now: getNow,
    beginPass(now: number) {
      cursor = Math.min(Math.max(committed, now), now + maxBacklogMs)
    },
    mark() {
      return cursor
    },
    rewind(mark: number) {
      cursor = mark
    },
    take(count: number, stagger: number, now: number) {
      if (count <= 0) return { baseDelay: 0, step: Math.max(0, stagger) }
      const desired = Math.max(0, stagger)
      const start = Math.max(cursor, now)
      const cap = now + maxBacklogMs
      const end = start + Math.max(0, count - 1) * desired
      let step = desired
      if (end > cap && count > 1) {
        step = start < cap ? (cap - start) / (count - 1) : 0
      }
      const baseDelay = Math.max(0, Math.round(start - now))
      cursor = start + count * step
      return { baseDelay, step }
    },
    commitPass() {
      committed = cursor
    },
  }
}

function runPlugin(
  plugin: ReturnType<typeof createAnimatePlugin>,
  tree: HastRoot,
  timeline?: ReturnType<typeof makeTimeline>,
  now?: number,
): void {
  if (timeline && now !== undefined) timeline.beginPass(now)
  const transformer = (plugin.rehypePlugin as () => (tree: HastRoot) => void)()
  transformer(tree)
  plugin.commit()
  timeline?.commitPass()
}

function collectAnimatedSpans(node: HastRoot | HastElement): HastElement[] {
  const spans: HastElement[] = []
  for (const child of node.children) {
    if (child.type !== 'element') continue
    if (child.tagName === 'span' && child.properties['data-sd-animate']) {
      spans.push(child)
    }
    spans.push(...collectAnimatedSpans(child))
  }
  return spans
}

describe('streamdown rehypeAnimate patch', () => {
  it('preserves active token styles with stable sd-<offset> keys instead of overwriting duration to 0ms', () => {
    let now = 100
    const timeline = makeTimeline(() => now)
    const plugin = createAnimatePlugin({
      animation: 'blurIn',
      duration: 280,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      sep: 'word',
      stagger: 6,
      timeline,
    })

    // Pass 1: two CJK characters arrive.
    const pass1 = root(el('p', [text('\u4f60\u597d')]))
    runPlugin(plugin, pass1, timeline, now)
    const spans1 = collectAnimatedSpans(pass1)
    expect(spans1).toHaveLength(2)
    expect(spans1[0]!.properties['data-sd-key']).toBe('sd-0')
    expect(spans1[1]!.properties['data-sd-key']).toBe('sd-1')
    expect(spans1[0]!.properties.style).toContain('--sd-duration:280ms')
    expect(spans1[1]!.properties.style).toContain('--sd-duration:280ms')
    expect(spans1[1]!.properties.style).toContain('--sd-delay:6ms')

    // Pass 2: 25ms later, two more characters arrive while the first two are still mid-blurIn.
    now = 125
    const pass2 = root(el('p', [text('\u4f60\u597d\u4e16\u754c')]))
    runPlugin(plugin, pass2, timeline, now)
    const spans2 = collectAnimatedSpans(pass2)
    expect(spans2).toHaveLength(4)
    expect(spans2[0]!.properties['data-sd-key']).toBe('sd-0')
    expect(spans2[0]!.properties.style).toBe(spans1[0]!.properties.style)
    expect(spans2[0]!.properties.style).not.toContain('--sd-duration:0ms')
    expect(spans2[1]!.properties['data-sd-key']).toBe('sd-1')
    expect(spans2[1]!.properties.style).toBe(spans1[1]!.properties.style)
    expect(spans2[2]!.properties['data-sd-key']).toBe('sd-2')
    expect(spans2[2]!.properties.style).toContain('--sd-duration:280ms')
    expect(spans2[3]!.properties['data-sd-key']).toBe('sd-3')
    expect(spans2[3]!.properties.style).toContain('--sd-duration:280ms')
  })

  it('merges completed animations back into plain text nodes on subsequent updates', () => {
    let now = 100
    const timeline = makeTimeline(() => now)
    const plugin = createAnimatePlugin({
      animation: 'blurIn',
      duration: 280,
      stagger: 6,
      timeline,
    })

    // Batch 1 finishes by 100 + 6 + 280 = 386ms.
    const pass1 = root(el('p', [text('\u4f60\u597d')]))
    runPlugin(plugin, pass1, timeline, now)

    // Batch 2 arrives at 250ms, finishing by 250 + 6 + 280 = 536ms.
    now = 250
    const pass2 = root(el('p', [text('\u4f60\u597d\u4e16\u754c')]))
    runPlugin(plugin, pass2, timeline, now)
    expect(collectAnimatedSpans(pass2)).toHaveLength(4)

    // At 400ms, batch 1 is done (>= 386ms) while batch 2 is still animating (< 536ms).
    now = 400
    const pass3 = root(el('p', [text('\u4f60\u597d\u4e16\u754c\u554a')]))
    runPlugin(plugin, pass3, timeline, now)
    const p3 = pass3.children[0] as HastElement
    expect(p3.children[0]).toEqual({ type: 'text', value: '\u4f60\u597d' })
    const spans3 = collectAnimatedSpans(pass3)
    expect(spans3.map((s) => s.properties['data-sd-key'])).toEqual(['sd-2', 'sd-3', 'sd-4'])

    // Once all tokens finish, the next pass merges everything into one plain text node.
    now = 1000
    const pass4 = root(el('p', [text('\u4f60\u597d\u4e16\u754c\u554a')]))
    runPlugin(plugin, pass4, timeline, now)
    const p4 = pass4.children[0] as HastElement
    expect(collectAnimatedSpans(pass4)).toHaveLength(0)
    expect(p4.children).toEqual([{ type: 'text', value: '\u4f60\u597d\u4e16\u754c\u554a' }])
  })

  it('prevents out-of-order replays when **bold** or `code` closes and remounts under a new parent', () => {
    let now = 100
    const timeline = makeTimeline(() => now)
    const plugin = createAnimatePlugin({
      animation: 'blurIn',
      duration: 280,
      stagger: 6,
      timeline,
    })

    // Pass 1: unclosed bold markers live in <p>.
    const pass1 = root(el('p', [text('hi **bold')]))
    runPlugin(plugin, pass1, timeline, now)

    // Pass 2: **bold** closes and remounts "bold" inside <strong> at offset 3 (where "**bold" was).
    now = 120
    const pass2 = root(el('p', [text('hi '), el('strong', [text('bold')])]))
    runPlugin(plugin, pass2, timeline, now)
    const strong = (pass2.children[0] as HastElement).children.find(
      (c): c is HastElement => c.type === 'element' && c.tagName === 'strong',
    )
    expect(strong).toBeDefined()
    expect(collectAnimatedSpans(strong!)).toHaveLength(0)
    expect(strong!.children).toEqual([{ type: 'text', value: 'bold' }])

    // Same check for inline `code` closing from <p> into <code>.
    const pluginCode = createAnimatePlugin({
      animation: 'blurIn',
      duration: 280,
      stagger: 6,
    })
    const c1 = root(el('p', [text('run `cmd')]))
    runPlugin(pluginCode, c1)
    const c2 = root(el('p', [text('run '), el('code', [text('cmd')])]))
    runPlugin(pluginCode, c2)
    const code = (c2.children[0] as HastElement).children.find(
      (c): c is HastElement => c.type === 'element' && c.tagName === 'code',
    )
    expect(code).toBeDefined()
    expect(collectAnimatedSpans(code!)).toHaveLength(0)
    expect(code!.children).toEqual([{ type: 'text', value: 'cmd' }])
  })

  it('rejects mismatched text prefixes at the same offset under the same parent tag', () => {
    let now = 100
    const timeline = makeTimeline(() => now)
    const plugin = createAnimatePlugin({
      animation: 'blurIn',
      duration: 280,
      stagger: 6,
      timeline,
    })

    const pass1 = root(el('p', [text('alpha beta')]))
    runPlugin(plugin, pass1, timeline, now)

    // Suppose an offset shift places a different token "gamma" at offset 6 under <p>.
    now = 120
    const pass2 = root(el('p', [text('alpha gamma')]))
    runPlugin(plugin, pass2, timeline, now)
    const spans = collectAnimatedSpans(pass2)
    // "alpha " still matches its active token; "gamma" does not match "beta" and stays plain text.
    expect(spans.map((s) => (s.children[0] as HastText).value)).toEqual(['alpha '])
  })

  it('keeps animating an active English word as trailing characters stream in', () => {
    let now = 100
    const timeline = makeTimeline(() => now)
    const plugin = createAnimatePlugin({
      animation: 'blurIn',
      duration: 280,
      stagger: 6,
      timeline,
    })

    const pass1 = root(el('p', [text('hel')]))
    runPlugin(plugin, pass1, timeline, now)
    const spans1 = collectAnimatedSpans(pass1)
    expect(spans1).toHaveLength(1)

    now = 120
    const pass2 = root(el('p', [text('hello')]))
    runPlugin(plugin, pass2, timeline, now)
    const spans2 = collectAnimatedSpans(pass2)
    expect(spans2).toHaveLength(1)
    expect(spans2[0]!.properties['data-sd-key']).toBe('sd-0')
    expect(spans2[0]!.properties.style).toBe(spans1[0]!.properties.style)
    expect((spans2[0]!.children[0] as HastText).value).toBe('hello')
  })

  it('skips wrapping mounted history text and only animates newly appended tokens', () => {
    let now = 100
    const timeline = makeTimeline(() => now)
    const plugin = createAnimatePlugin({
      animation: 'blurIn',
      duration: 280,
      stagger: 6,
      timeline,
    })

    // RevealBlock seeds mounted text with MAX_SAFE_INTEGER so existing text stays plain.
    plugin.setPrevContentLength(Number.MAX_SAFE_INTEGER)
    const mounted = root(
      el('p', [text('existing history ')]),
      el('ul', [el('li', [text('old item')])]),
      el('img', [], { src: 'x.png' }),
    )
    runPlugin(plugin, mounted, timeline, now)
    expect(collectAnimatedSpans(mounted)).toHaveLength(0)
    const li = (mounted.children[1] as HastElement).children[0] as HastElement
    expect(li.properties['data-sd-animate-marker']).toBeUndefined()
    expect((mounted.children[2] as HastElement).properties['data-sd-animate']).toBeUndefined()

    // Subsequent streamed text after commit animates only the new suffix.
    now = 140
    const appended = root(
      el('p', [text('existing history ')]),
      el('ul', [el('li', [text('old item')])]),
      el('img', [], { src: 'x.png' }),
      el('p', [text('new')]),
    )
    runPlugin(plugin, appended, timeline, now)
    const spans = collectAnimatedSpans(appended)
    expect(spans).toHaveLength(1)
    expect((spans[0]!.children[0] as HastText).value).toBe('new')
    expect(spans[0]!.properties.style).toContain('--sd-duration:280ms')
  })

  it('does not replay list marker animations once the list item first token has settled', () => {
    let now = 100
    const timeline = makeTimeline(() => now)
    const plugin = createAnimatePlugin({
      animation: 'blurIn',
      duration: 280,
      stagger: 6,
      timeline,
    })

    const pass1 = root(el('ul', [el('li', [text('\u7b2c\u4e00')])]))
    runPlugin(plugin, pass1, timeline, now)
    const li1 = (pass1.children[0] as HastElement).children[0] as HastElement
    expect(li1.properties['data-sd-animate-marker']).toBe(true)
    expect(li1.properties.style).toContain('--sd-marker-duration:280ms')

    // After the first token finishes, appending more words to the same <li> must not re-animate ::marker.
    now = 500
    const pass2 = root(el('ul', [el('li', [text('\u7b2c\u4e00\u6761\u65b0\u589e')])]))
    runPlugin(plugin, pass2, timeline, now)
    const li2 = (pass2.children[0] as HastElement).children[0] as HastElement
    expect(li2.properties['data-sd-animate-marker']).toBeUndefined()
    expect(collectAnimatedSpans(li2).map((s) => (s.children[0] as HastText).value)).toEqual([
      '\u6761',
      '\u65b0',
      '\u589e',
    ])
  })

  it('maps data-sd-key to stable React keys in Streamdown and uses filter: none on sd-blurIn', () => {
    const capturedKeys: (string | null)[] = []
    function CaptureParagraph({ children }: ComponentProps<'p'> & ExtraProps) {
      const list = Array.isArray(children) ? children : [children]
      for (const child of list) {
        if (isValidElement(child)) capturedKeys.push(child.key)
      }
      return createElement('p', null, children)
    }
    const components: Components = { p: CaptureParagraph }

    const html = renderToStaticMarkup(
      createElement(Streamdown, {
        mode: 'streaming',
        isAnimating: true,
        animated: { animation: 'blurIn', duration: 280, stagger: 6, maxBacklogMs: 60 },
        components,
        children: 'hello world',
      }),
    )

    expect(html).toContain('data-sd-animate="true"')
    expect(html).not.toContain('data-sd-key')
    expect(capturedKeys).toEqual(['sd-0', 'sd-6'])

    const globalsCss = readFileSync(path.join(ROOT, 'src/renderer/src/styles/globals.css'), 'utf8')
    const streamdownCss = readFileSync(
      path.join(ROOT, 'node_modules/streamdown/styles.css'),
      'utf8',
    )
    const markdownImpl = readFileSync(
      path.join(ROOT, 'src/renderer/src/features/session/markdown/markdown-impl.tsx'),
      'utf8',
    )

    for (const css of [globalsCss, streamdownCss]) {
      const match = css.match(/@keyframes\s+sd-blurIn\s*\{[\s\S]*?\n\}/)
      expect(match).not.toBeNull()
      expect(match![0]).toContain('filter: none;')
      expect(match![0]).not.toContain('filter: blur(0)')
    }

    expect(markdownImpl).toContain('duration: 280,')
    expect(markdownImpl).toContain('stagger: 6,')
    expect(markdownImpl).toContain('maxBacklogMs: 60,')
  })
})
