import type { JSONContent } from '@tiptap/core'
import { describe, expect, it, vi } from 'vitest'
import { INLINE_IMAGE_MAX_BYTES } from '@shared/inline-image'
import { TABLE_MATH_PIPE_MASK } from '@shared/markdown-table-math'
import { mediaKindOfName, type MediaGrant } from '@shared/media'
import { previewImagePath, previewImageReadTargets } from '@renderer/features/files/file-refs'
import {
  collectReaderImages,
  hasHtmlImages,
  hydrateRawMarkdownImages,
  prepareRawMarkdownNodes,
  syncGrantedHtmlImages,
  withGrantedReaderImages,
} from '@renderer/features/files/markdown-reader-html-images'
import {
  buildSafeHtmlBlock,
  parseSafeHtmlBlock,
  resolveMarkdownAnchor,
  safeAnchorHref,
} from '@renderer/features/files/markdown-reader-safe-html'
import { isLocalImage } from '@renderer/features/session/markdown/local-images'
import { DocumentCodec } from '@renderer/viewers/document/markdown-doc'

const codec = new DocumentCodec()

/** 供 Node 单测无全局污染地验证受控 DOM 构建结果的轻量级 DOM 实现。 */
interface MockNode {
  nodeType: number
  textContent: string
}

interface MockText extends MockNode {
  nodeType: 3
  nodeValue: string
}

interface MockFragment extends MockNode {
  nodeType: 11
  childNodes: MockNode[]
  append: (...nodes: MockNode[]) => void
}

interface MockElement extends MockNode {
  nodeType: 1
  tagName: string
  attrs: Map<string, string>
  dataset: Record<string, string | undefined>
  style: Record<string, string>
  childNodes: MockNode[]
  width: number
  height: number
  alt: string
  title: string
  decoding: string
  loading: string
  src: string
  listeners: Map<string, (() => void)[]>
  setAttribute: (name: string, value: string) => void
  getAttribute: (name: string) => string | null
  removeAttribute: (name: string) => void
  hasAttribute: (name: string) => boolean
  addEventListener: (event: string, fn: () => void) => void
  append: (...nodes: MockNode[]) => void
  querySelectorAll: (selector: string) => MockElement[]
}

function toKebabDataKey(prop: string): string {
  return `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`
}

function toCamelDataKey(attr: string): string {
  return attr.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
}

function matchesSimpleSelector(el: MockElement, selector: string): boolean {
  const s = selector.trim()
  const bracketIdx = s.indexOf('[')
  if (bracketIdx >= 0 && s.endsWith(']')) {
    const tagPart = s.slice(0, bracketIdx).toUpperCase()
    const attrName = s.slice(bracketIdx + 1, -1).trim()
    if (tagPart && el.tagName !== tagPart) return false
    return el.hasAttribute(attrName)
  }
  return el.tagName === s.toUpperCase()
}

function createMockDocument(): Document {
  const makeElement = (tag: string): MockElement => {
    const attrs = new Map<string, string>()
    const listeners = new Map<string, (() => void)[]>()
    const style: Record<string, string> = {}
    const childNodes: MockNode[] = []

    const dataset = new Proxy<Record<string, string | undefined>>(
      {},
      {
        get(_target, prop) {
          if (typeof prop !== 'string') return undefined
          return attrs.get(toKebabDataKey(prop))
        },
        set(_target, prop, value) {
          if (typeof prop !== 'string') return true
          if (value === undefined) attrs.delete(toKebabDataKey(prop))
          else attrs.set(toKebabDataKey(prop), String(value))
          return true
        },
        deleteProperty(_target, prop) {
          if (typeof prop === 'string') attrs.delete(toKebabDataKey(prop))
          return true
        },
        ownKeys() {
          return [...attrs.keys()].filter((k) => k.startsWith('data-')).map(toCamelDataKey)
        },
        getOwnPropertyDescriptor(_target, prop) {
          if (typeof prop !== 'string') return undefined
          const key = toKebabDataKey(prop)
          if (!attrs.has(key)) return undefined
          return { configurable: true, enumerable: true, value: attrs.get(key) }
        },
      },
    )

    const el: MockElement = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      attrs,
      dataset,
      style,
      childNodes,
      width: 0,
      height: 0,
      decoding: '',
      loading: '',
      listeners,
      get alt() {
        return attrs.get('alt') ?? ''
      },
      set alt(value: string) {
        attrs.set('alt', value)
      },
      get title() {
        return attrs.get('title') ?? ''
      },
      set title(value: string) {
        attrs.set('title', value)
      },
      get src() {
        return attrs.get('src') ?? ''
      },
      set src(value: string) {
        attrs.set('src', value)
      },
      get textContent() {
        return childNodes.map((n) => n.textContent).join('')
      },
      set textContent(value: string) {
        childNodes.length = 0
        if (value) childNodes.push(makeText(value))
      },
      setAttribute(name: string, value: string) {
        attrs.set(name.toLowerCase(), String(value))
      },
      getAttribute(name: string) {
        return attrs.get(name.toLowerCase()) ?? null
      },
      removeAttribute(name: string) {
        attrs.delete(name.toLowerCase())
      },
      hasAttribute(name: string) {
        return attrs.has(name.toLowerCase())
      },
      addEventListener(event: string, fn: () => void) {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
      },
      append(...nodes: MockNode[]) {
        for (const node of nodes) {
          if (node.nodeType === 11) {
            childNodes.push(...(node as MockFragment).childNodes)
          } else {
            childNodes.push(node)
          }
        }
      },
      querySelectorAll(selector: string) {
        const selectors = selector.split(',').map((part) => part.trim())
        const matched: MockElement[] = []
        const walk = (nodes: readonly MockNode[]) => {
          for (const node of nodes) {
            if (node.nodeType !== 1) continue
            const child = node as MockElement
            if (selectors.some((sel) => matchesSimpleSelector(child, sel))) {
              matched.push(child)
            }
            walk(child.childNodes)
          }
        }
        walk(childNodes)
        return matched
      },
    }
    return el
  }

  const makeText = (value: string): MockText => ({
    nodeType: 3,
    nodeValue: value,
    get textContent() {
      return this.nodeValue
    },
    set textContent(next: string) {
      this.nodeValue = next
    },
  })

  const makeFragment = (): MockFragment => {
    const childNodes: MockNode[] = []
    return {
      nodeType: 11,
      childNodes,
      get textContent() {
        return childNodes.map((n) => n.textContent).join('')
      },
      set textContent(value: string) {
        childNodes.length = 0
        if (value) childNodes.push(makeText(value))
      },
      append(...nodes: MockNode[]) {
        for (const node of nodes) {
          if (node.nodeType === 11) childNodes.push(...(node as MockFragment).childNodes)
          else childNodes.push(node)
        }
      },
    }
  }

  return {
    createElement: (tag: string) => makeElement(tag),
    createTextNode: (text: string) => makeText(text),
    createDocumentFragment: () => makeFragment(),
  } as unknown as Document
}

function makeGrant(url: string, width = 256, height = 256): MediaGrant {
  return {
    url,
    kind: 'image',
    mimeType: 'image/png',
    size: 1024,
    width,
    height,
  }
}

function collectAllElements(root: MockElement): MockElement[] {
  const out: MockElement[] = []
  const walk = (nodes: readonly MockNode[]) => {
    for (const node of nodes) {
      if (node.nodeType !== 1) continue
      const el = node as MockElement
      out.push(el)
      walk(el.childNodes)
    }
  }
  walk(root.childNodes)
  return out
}

// What the file helpers import reads the platform as it loads, and this file runs without a page.
vi.hoisted(() => vi.stubGlobal('window', { kettu: { platform: 'darwin' } }))

describe('Markdown 只读预览器安全白名单 HTMLBlock 净化与渲染 (#4731)', () => {
  it('完整渲染 README 居中头部（div/h1/p/strong/br/a/外链徽章/本地图片），不吞掉标题文字与链接', () => {
    const doc = createMockDocument()
    const grants = new Map<string, MediaGrant>([
      ['resources/icon.png', makeGrant('kettu-media://grant/icon', 256, 256)],
    ])
    const html = [
      '<div align="center">',
      '  <img src="resources/icon.png" alt="ExampleApp" width="128" />',
      '  <h1>ExampleApp</h1>',
      '  <p><strong>轻盈克制的原生桌面工具</strong></p>',
      '  <p>',
      '    基于原生技术栈构建，支持 macOS 与 Windows。<br />',
      '    提供清晰的读写体验、多账号统一管理与内置辅助能力。',
      '  </p>',
      '  <p>',
      '    <a href="https://example.com/">官网</a> &middot;',
      '    <a href="https://github.com/example/app/releases/latest">下载</a> &middot;',
      '    <a href="#核心特性">功能</a>',
      '  </p>',
      '  <p>',
      '    <a href="https://github.com/example/app/releases/latest"><img src="https://img.shields.io/github/v/release/example/app?label=Release" alt="最新版本" /></a>',
      '  </p>',
      '</div>',
    ].join('\n')

    const rendered = buildSafeHtmlBlock(html, grants, {
      theme: 'light',
      doc,
    }) as unknown as MockElement | null
    expect(rendered).not.toBeNull()
    expect(rendered!.dataset.htmlBlock).toBe('')
    expect(rendered!.dataset.htmlLocalImagesOnly).toBeUndefined()

    const wrapper = rendered!.querySelectorAll('div')[0]!
    expect(wrapper.dataset.align).toBe('center')

    const h1 = rendered!.querySelectorAll('h1')[0]!
    expect(h1.textContent.trim()).toBe('ExampleApp')

    const strong = rendered!.querySelectorAll('strong')[0]!
    expect(strong.textContent).toBe('轻盈克制的原生桌面工具')
    expect(rendered!.querySelectorAll('br')).toHaveLength(1)

    const links = rendered!.querySelectorAll('a')
    expect(links).toHaveLength(4)
    expect(links[0]!.getAttribute('href')).toBe('https://example.com/')
    expect(links[0]!.getAttribute('target')).toBe('_self')
    expect(links[0]!.getAttribute('rel')).toBe('noreferrer')
    expect(links[0]!.textContent).toBe('官网')
    expect(links[2]!.getAttribute('href')).toBe('#核心特性')
    expect(links[2]!.getAttribute('target')).toBeNull()

    // 远程 shields.io 徽章在离线 CSP 下降级为安全徽章节点并保留外层链接与 alt 文案，不发起远程 <img> 请求。
    const remoteBadges = rendered!.querySelectorAll('span[data-remote-image]')
    expect(remoteBadges).toHaveLength(1)
    expect(remoteBadges[0]!.textContent).toBe('最新版本')
    expect(remoteBadges[0]!.title).toContain('https://img.shields.io/')

    // 本地图片走安全 grant 链路加载 kettu-media:// URL 并保留安全尺寸限制。
    const imgs = rendered!.querySelectorAll('img')
    expect(imgs).toHaveLength(1)
    expect(imgs[0]!.dataset.localSrc).toBe('resources/icon.png')
    expect(imgs[0]!.getAttribute('src')).toBe('kettu-media://grant/icon')
    expect(imgs[0]!.style.width).toBe('128px')
  })

  it('支持独立 <h1 align="center">、<p align="center"> 与 <center> 块渲染', () => {
    const doc = createMockDocument()
    const h1Block = buildSafeHtmlBlock('<h1 align="center">ExampleApp</h1>', new Map(), {
      doc,
    }) as unknown as MockElement | null
    expect(h1Block?.querySelectorAll('h1')[0]?.dataset.align).toBe('center')
    expect(h1Block?.querySelectorAll('h1')[0]?.textContent).toBe('ExampleApp')

    const centerBlock = buildSafeHtmlBlock(
      '<center><p><span>居中内容</span> · <kbd>⌘</kbd>+<kbd>K</kbd> · H<sub>2</sub>O · x<sup>2</sup></p><hr /></center>',
      new Map(),
      { doc },
    ) as unknown as MockElement | null
    expect(centerBlock).not.toBeNull()
    expect(centerBlock!.querySelectorAll('div')[0]!.dataset.align).toBe('center')
    expect(centerBlock!.querySelectorAll('kbd').map((k) => k.textContent)).toEqual(['⌘', 'K'])
    expect(centerBlock!.querySelectorAll('sub')[0]!.textContent).toBe('2')
    expect(centerBlock!.querySelectorAll('sup')[0]!.textContent).toBe('2')
    expect(centerBlock!.querySelectorAll('hr')).toHaveLength(1)
  })

  it('<picture><source media="(prefers-color-scheme: ...)"> 收集本地图、走 grant 链路并随主题动态切换', () => {
    const markdown = [
      '<p align="center">',
      '  <picture>',
      '    <source media="(prefers-color-scheme: dark)" srcset="resources/icon-dark.png 1x, resources/icon-dark@2x.png 2x" />',
      '    <source media="(prefers-color-scheme: light)" srcset="resources/icon-light.png" />',
      '    <img src="resources/icon.png" alt="ExampleApp" width="128" />',
      '  </picture>',
      '</p>',
    ].join('\n')

    const read = codec.readForView(markdown, hasHtmlImages)
    expect(collectReaderImages(read.content)).toEqual([
      'resources/icon-dark.png',
      'resources/icon-dark@2x.png',
      'resources/icon-light.png',
      'resources/icon.png',
    ])

    const doc = createMockDocument()
    // 1. 初始未 grant 时：不暴露未授权相对路径给 img.src 或 source.srcset。
    const root = buildSafeHtmlBlock(markdown, new Map(), {
      theme: 'light',
      doc,
    }) as unknown as MockElement | null
    expect(root).not.toBeNull()
    expect(root!.dataset.htmlLocalImagesOnly).toBe('')
    const sources = root!.querySelectorAll('source')
    const img = root!.querySelectorAll('img')[0]!
    expect(sources).toHaveLength(2)
    expect(sources[0]!.getAttribute('srcset')).toBeNull()
    expect(sources[1]!.getAttribute('srcset')).toBeNull()
    expect(img.getAttribute('src')).toBeNull()
    expect(img.dataset.localSrc).toBe('resources/icon.png')

    // 2. Grant 就绪后，亮色主题启用 light source 并禁用 dark source。
    const grants = new Map<string, MediaGrant>([
      ['resources/icon-dark.png', makeGrant('kettu-media://grant/dark-1x')],
      ['resources/icon-dark@2x.png', makeGrant('kettu-media://grant/dark-2x')],
      ['resources/icon-light.png', makeGrant('kettu-media://grant/light')],
      ['resources/icon.png', makeGrant('kettu-media://grant/fallback')],
    ])
    syncGrantedHtmlImages(root as unknown as ParentNode, grants, 'light')
    expect(sources[0]!.getAttribute('media')).toBe('not all')
    expect(sources[0]!.getAttribute('srcset')).toBeNull()
    expect(sources[1]!.getAttribute('media')).toBe('all')
    expect(sources[1]!.getAttribute('srcset')).toBe('kettu-media://grant/light')
    expect(img.getAttribute('src')).toBe('kettu-media://grant/light')

    // 3. 切换为暗色主题后，动态切换至 dark source（含 1x/2x 描述符）。
    syncGrantedHtmlImages(root as unknown as ParentNode, grants, 'dark')
    expect(sources[0]!.getAttribute('media')).toBe('all')
    expect(sources[0]!.getAttribute('srcset')).toBe(
      'kettu-media://grant/dark-1x 1x, kettu-media://grant/dark-2x 2x',
    )
    expect(sources[1]!.getAttribute('media')).toBe('not all')
    expect(sources[1]!.getAttribute('srcset')).toBeNull()
    expect(img.getAttribute('src')).toBe('kettu-media://grant/dark-1x')
  })

  it('支持 <details><summary> 折叠块与 <table> 安全展示属性并限制极端跨行列值', () => {
    const doc = createMockDocument()
    const html = [
      '<details open ontoggle="alert(1)">',
      '  <summary onclick="alert(2)">展开查看详细参数</summary>',
      '  <table>',
      '    <thead>',
      '      <tr><th align="center" scope="col">名称</th><th align="right" width="240">说明</th></tr>',
      '    </thead>',
      '    <tbody>',
      '      <tr><td colspan="999" rowspan="2" align="center" valign="middle"><em>高亮</em> <code>v1.0</code></td></tr>',
      '    </tbody>',
      '  </table>',
      '</details>',
    ].join('\n')

    const root = buildSafeHtmlBlock(html, new Map(), { doc }) as unknown as MockElement | null
    expect(root).not.toBeNull()

    const details = root!.querySelectorAll('details')[0]!
    expect(details.hasAttribute('open')).toBe(true)
    expect(details.hasAttribute('ontoggle')).toBe(false)

    const summary = root!.querySelectorAll('summary')[0]!
    expect(summary.textContent.trim()).toBe('展开查看详细参数')
    expect(summary.hasAttribute('onclick')).toBe(false)

    const ths = root!.querySelectorAll('th')
    expect(ths).toHaveLength(2)
    expect(ths[0]!.dataset.align).toBe('center')
    expect(ths[0]!.getAttribute('scope')).toBe('col')
    expect(ths[1]!.dataset.align).toBe('right')
    expect(ths[1]!.style.width).toBe('240px')

    const td = root!.querySelectorAll('td')[0]!
    expect(td.getAttribute('colspan')).toBe('100')
    expect(td.getAttribute('rowspan')).toBe('2')
    expect(td.dataset.align).toBe('center')
    expect(td.dataset.valign).toBe('middle')
    expect(root!.querySelectorAll('em')[0]!.textContent).toBe('高亮')
    expect(root!.querySelectorAll('code')[0]!.textContent).toBe('v1.0')

    // HTML tables receive the same .tableWrapper scroll container as Markdown tables.
    const wrappers = root!
      .querySelectorAll('div')
      .filter((el) => el.getAttribute('class') === 'tableWrapper')
    expect(wrappers).toHaveLength(1)
    expect(wrappers[0]!.childNodes).toHaveLength(1)
    expect((wrappers[0]!.childNodes[0] as MockElement).tagName).toBe('TABLE')
  })

  it('wraps top-level HTML tables in .tableWrapper without double-wrapping nested tables or keeping untrusted class attributes', () => {
    const doc = createMockDocument()
    const html = [
      '<table class="untrusted">',
      '  <tr><td><img src="cat.png" alt="cat" /></td><td><table><tr><td>inner</td></tr></table></td></tr>',
      '</table>',
    ].join('\n')

    const root = buildSafeHtmlBlock(html, new Map(), { doc }) as unknown as MockElement | null
    expect(root).not.toBeNull()
    const wrappers = root!
      .querySelectorAll('div')
      .filter((el) => el.getAttribute('class') === 'tableWrapper')
    expect(wrappers).toHaveLength(1)
    const tables = root!.querySelectorAll('table')
    expect(tables).toHaveLength(2)
    expect(tables[0]!.getAttribute('class')).toBeNull()
    expect(tables[1]!.getAttribute('class')).toBeNull()
  })

  it('严格拦截 XSS 攻击载荷（script/iframe/object/embed/style/form/svg/on*/危险协议/伪造 data-*）', () => {
    const doc = createMockDocument()
    const grants = new Map<string, MediaGrant>([
      ['docs/safe.png', makeGrant('kettu-media://grant/safe')],
    ])

    // 1. 纯危险标签块应彻底丢弃并返回 null，不泄露脚本文本。
    for (const malicious of [
      '<script>alert("xss")</script>',
      '<ScRiPt type="text/javascript">window.pwn=1</ScRiPt>',
      '<script>unclosed_payload()',
      '<iframe src="https://evil.example" srcdoc="<script>alert(1)</script>">fallback</iframe>',
      '<object data="evil.swf"><param name="a" value="b" />fallback</object>',
      '<embed src="evil.swf" type="application/x-shockwave-flash" />',
      '<style>body { display: none !important; }</style>',
      '<form action="https://evil.example"><input name="secret" /><button>Submit</button></form>',
      '<svg onload="alert(1)"><script>alert(2)</script><a xlink:href="javascript:alert(3)">x</a></svg>',
      '<img src="javascript:alert(1)" onerror="alert(2)" alt="bad" />',
      '<img src="vbscript:msgbox(1)" alt="vb" />',
      '<img src="data:text/html,<script>alert(1)</script>" alt="html" />',
      '<img src="//evil.example/tracker.png" alt="proto-rel" />',
      '<!-- 仅注释块 -->',
      '<div align="center"></div>',
    ]) {
      expect(buildSafeHtmlBlock(malicious, grants, { doc }), malicious).toBeNull()
    }

    // 2. 混合良性内容与各类 XSS 绕过手法的复合块：保留安全展示内容，彻底剥离恶意节点、属性与协议。
    const mixed = [
      '<div align="center" onclick="alert(1)" style="position:fixed" class="hack" id="top" data-local-src="/etc/passwd">',
      '  <h2 onmouseover="alert(2)">安全标题</h2>',
      '  <script>alert("must-not-appear")</script>',
      '  <iframe src="https://evil.example">frame-fallback</iframe>',
      '  <form action="javascript:alert(3)"><form>nested-form</form><input value="pwd" /></form>',
      '  <p>',
      '    <a href="javascript:alert(4)" onclick="steal()">js链接</a>',
      '    <a href="&#106;avascript:alert(5)">实体编码js</a>',
      '    <a href="java&#x09;script:alert(6)">控制字符绕过</a>',
      '    <a href="vbscript:msgbox(7)">vb链接</a>',
      '    <a href="data:text/html,<script>alert(8)</script>">data链接</a>',
      '    <a href="https://kettu.sh/docs" onfocus="bad()">官网文档</a>',
      '  </p>',
      '  <img/onerror=alert(9) onload="alert(10)" src="docs/safe.png" alt="Safe" width="calc(100%)" />',
      '  <picture>',
      '    <source media="(prefers-color-scheme: dark)" srcset="javascript:alert(11)" />',
      '    <source media="screen and (color: expression(alert(12)))" srcset="docs/safe.png" />',
      '    <img src="docs/safe.png" onerror="alert(13)" />',
      '  </picture>',
      '  <p>&lt;script&gt;alert(14)&lt;/script&gt;</p>',
      '</div>',
    ].join('\n')

    const root = buildSafeHtmlBlock(mixed, grants, { doc }) as unknown as MockElement | null
    expect(root).not.toBeNull()

    const allEls = collectAllElements(root!)
    const allTags = allEls.map((el) => el.tagName.toLowerCase())
    for (const forbidden of [
      'script',
      'iframe',
      'object',
      'embed',
      'style',
      'form',
      'input',
      'svg',
      'source',
    ]) {
      expect(allTags).not.toContain(forbidden)
    }

    // 所有元素上绝对不允许存在 on*、style、class、id 或被伪造的危险属性。
    for (const el of allEls) {
      for (const attrName of el.attrs.keys()) {
        expect(attrName.startsWith('on')).toBe(false)
        expect(['style', 'class', 'id', 'name', 'srcdoc', 'formaction', 'action']).not.toContain(
          attrName,
        )
      }
    }

    // 危险容器的脚本文本完全消失，绝不作为纯文本泄漏到页面。
    expect(root!.textContent).not.toContain('must-not-appear')
    expect(root!.textContent).not.toContain('frame-fallback')
    expect(root!.textContent).not.toContain('nested-form')

    // 仅允许合法外链保留为 <a href>，其余 5 条危险协议链接均降级为无 href 的 <span> 且保留文字。
    const links = root!.querySelectorAll('a')
    expect(links).toHaveLength(1)
    expect(links[0]!.getAttribute('href')).toBe('https://kettu.sh/docs')
    expect(links[0]!.textContent).toBe('官网文档')
    expect(root!.textContent).toContain('js链接')
    expect(root!.textContent).toContain('实体编码js')
    expect(root!.textContent).toContain('控制字符绕过')

    // 用户伪造的 data-local-src 已被剥离，合法 id 仅写入防 DOM Clobbering 的 data-html-anchor。
    const outerDiv = root!.querySelectorAll('div')[0]!
    expect(outerDiv.hasAttribute('data-local-src')).toBe(false)
    expect(outerDiv.hasAttribute('id')).toBe(false)
    expect(outerDiv.dataset.htmlAnchor).toBe('top')

    // 本地图片仍正确加载 grant 且非法 width 表达式被丢弃。
    const imgs = root!.querySelectorAll('img')
    expect(imgs).toHaveLength(2)
    expect(imgs[0]!.getAttribute('src')).toBe('kettu-media://grant/safe')
    expect(imgs[0]!.style.width).toBe('')

    // HTML 实体编码的 &lt;script&gt; 仅作为安全纯文本节点存在，未创建任何 <script> 元素。
    expect(root!.textContent).toContain('<script>alert(14)</script>')
  })

  it('本地路径越权仍被 previewImagePath 拒绝，且危险容器内的图片不会被 collectReaderImages 收集', () => {
    const md = [
      '<form><picture><source srcset="docs/in-form.png" /><img src="docs/in-form-img.png" /></picture></form>',
      '',
      '<div align="center"><img src="../../etc/passwd.png" alt="escape" /></div>',
    ].join('\n')

    const read = codec.readForView(md, hasHtmlImages)
    const collected = collectReaderImages(read.content)
    expect(collected).toEqual(['../../etc/passwd.png'])
    expect(previewImagePath(collected[0]!, { projectPath: '/repo', path: 'README.md' })).toBeNull()
  })

  it('校验 safeAnchorHref 协议白名单与 resolveMarkdownAnchor 页内锚点定位', () => {
    expect(safeAnchorHref('https://example.com/a?x=1#s')).toBe('https://example.com/a?x=1#s')
    expect(safeAnchorHref('http://localhost:3000')).toBe('http://localhost:3000/')
    expect(safeAnchorHref('#核心特性')).toBe('#核心特性')
    expect(safeAnchorHref('#')).toBeNull()
    expect(safeAnchorHref('javascript:alert(1)')).toBeNull()
    expect(safeAnchorHref('vbscript:msgbox(1)')).toBeNull()
    expect(safeAnchorHref('data:text/html,hi')).toBeNull()
    expect(safeAnchorHref('file:///etc/passwd')).toBeNull()
    expect(safeAnchorHref('//evil.com')).toBeNull()

    const doc = createMockDocument()
    const page = doc.createElement('div') as unknown as MockElement
    const h2Zh = doc.createElement('h2') as unknown as MockElement
    h2Zh.textContent = '核心特性'
    const h2En = doc.createElement('h2') as unknown as MockElement
    h2En.textContent = 'Getting Started!'
    const customAnchor = doc.createElement('div') as unknown as MockElement
    customAnchor.dataset.htmlAnchor = 'custom-top'
    page.append(customAnchor, h2Zh, h2En)

    expect(resolveMarkdownAnchor(page as unknown as ParentNode, '#核心特性')).toBe(h2Zh)
    expect(
      resolveMarkdownAnchor(page as unknown as ParentNode, '#%E6%A0%B8%E5%BF%83%E7%89%B9%E6%80%A7'),
    ).toBe(h2Zh)
    expect(resolveMarkdownAnchor(page as unknown as ParentNode, '#getting-started')).toBe(h2En)
    expect(resolveMarkdownAnchor(page as unknown as ParentNode, '#custom-top')).toBe(customAnchor)
    expect(resolveMarkdownAnchor(page as unknown as ParentNode, 'https://example.com')).toBeNull()
  })

  it('未知良性标签安全解包保留文本，<pre> 保留空白，且编辑模式源码保持 100% 字节级无损', () => {
    const ast = parseSafeHtmlBlock(
      '<section data-x="1"><font color="red">保留文字</font></section>',
    )
    expect(ast).toEqual([{ kind: 'text', text: '保留文字' }])

    const preAst = parseSafeHtmlBlock('<pre>  line 1\n    line 2</pre>')
    expect(preAst).toEqual([
      {
        kind: 'element',
        tag: 'pre',
        attrs: {},
        children: [{ kind: 'text', text: '  line 1\n    line 2' }],
      },
    ])

    // 验证包含完整 README HTML 块的文档经 DocumentCodec 编辑模式 read -> write 字节级完全无损。
    const readme = [
      '<p align="center">',
      '  <picture>',
      '    <source media="(prefers-color-scheme: dark)" srcset="resources/icon-dark.png" />',
      '    <img src="resources/icon.png" alt="ExampleApp" width="128" />',
      '  </picture>',
      '</p>',
      '',
      '<h1 align="center">ExampleApp</h1>',
      '',
      '<details>',
      '  <summary>详情</summary>',
      '  <p>说明文字</p>',
      '</details>',
      '',
      '---',
      '',
      '## 核心特性',
      '',
      '- 快速、安全、可读。',
      '',
    ].join('\n')

    const readEdit = codec.read(readme)
    expect(readEdit.content.content?.slice(0, 3).map((n) => n.type)).toEqual([
      'rawBlock',
      'rawBlock',
      'rawBlock',
    ])
    const editDoc = codec.schema.nodeFromJSON(readEdit.content)
    const base = codec.base(readEdit, editDoc)
    expect(codec.write(editDoc, base).text).toBe(readme)
  })
})

function collectImageNodeSrcs(node: JSONContent, out: (string | null)[] = []): (string | null)[] {
  if (node.type === 'image') {
    out.push(typeof node.attrs?.src === 'string' ? node.attrs.src : null)
  }
  for (const child of node.content ?? []) collectImageNodeSrcs(child, out)
  return out
}

describe('Markdown preview local image query and fragment handling (#7325)', () => {
  const posixPreview = { projectPath: '/repo', path: 'docs/readme.md' }
  const windowsPreview = { projectPath: 'C:\\repo', path: 'docs/readme.md' }

  it('strips URL query and fragment before resolving local image paths while keeping percent-encoded # and ?', () => {
    expect(previewImagePath('./cat.png', posixPreview)).toBe('docs/cat.png')
    expect(previewImagePath('cat.png', posixPreview)).toBe('docs/cat.png')
    expect(previewImagePath('../assets/cat.png', posixPreview)).toBe('assets/cat.png')

    expect(previewImagePath('./cat.png?v=2', posixPreview)).toBe('docs/cat.png')
    expect(previewImagePath('./cat.png?v=2&w=400', posixPreview)).toBe('docs/cat.png')
    expect(previewImagePath('./cat.png?redirect=../secret.png', posixPreview)).toBe('docs/cat.png')
    expect(previewImagePath('./cat.png?', posixPreview)).toBe('docs/cat.png')

    expect(previewImagePath('./cat.png#cover', posixPreview)).toBe('docs/cat.png')
    expect(previewImagePath('./cat.png#gh-dark-mode-only', posixPreview)).toBe('docs/cat.png')
    expect(previewImagePath('./cat.png#', posixPreview)).toBe('docs/cat.png')

    expect(previewImagePath('./cat.png?v=2#cover', posixPreview)).toBe('docs/cat.png')
    expect(previewImagePath('./cat.png#cover?v=2', posixPreview)).toBe('docs/cat.png')
    expect(previewImagePath('./cat.png?#cover', posixPreview)).toBe('docs/cat.png')

    // Percent-encoded `#` (%23) and `?` (%3F) inside filenames survive decoding.
    expect(previewImagePath('./cat%231.png', posixPreview)).toBe('docs/cat#1.png')
    expect(previewImagePath('./cat%3F1.png', posixPreview)).toBe('docs/cat?1.png')
    expect(previewImagePath('./cat%3f1.png', posixPreview)).toBe('docs/cat?1.png')
    expect(previewImagePath('./cat%231%3F2.png?v=2#cover', posixPreview)).toBe('docs/cat#1?2.png')
    expect(previewImagePath('./dir%23a/cat%3Fb.png?v=2#cover', posixPreview)).toBe(
      'docs/dir#a/cat?b.png',
    )

    // Absolute paths and file: URIs also separate query/fragment and decode %23/%3F.
    expect(previewImagePath('/repo/docs/cat.png?v=2#cover', posixPreview)).toBe('docs/cat.png')
    expect(previewImagePath('file:///repo/docs/cat.png?v=2#cover', posixPreview)).toBe(
      'docs/cat.png',
    )
    expect(previewImagePath('file:///repo/docs/cat%231%3F2.png?v=2#cover', posixPreview)).toBe(
      'docs/cat#1?2.png',
    )
    expect(previewImagePath('C:\\repo\\docs\\cat.png?v=2#cover', windowsPreview)).toBe(
      'docs/cat.png',
    )
    expect(previewImagePath('file:///C:/repo/docs/cat.png?v=2#cover', windowsPreview)).toBe(
      'docs/cat.png',
    )

    // Decoded filenames with literal `#` / `?` still match mediaKindOfName while raw URL suffixes do not.
    expect(mediaKindOfName('docs/cat#1.png')).toBe('image')
    expect(mediaKindOfName('docs/cat?1.png')).toBe('image')
    expect(mediaKindOfName('docs/cat.png?v=2')).toBeNull()
    expect(mediaKindOfName('docs/cat.png#cover')).toBeNull()
  })

  it('rejects external URLs, data URIs, escapes, and empty or directory targets', () => {
    for (const rejected of [
      '',
      '   ',
      '?v=2',
      '#cover',
      '?v=2#cover',
      './?v=2',
      '.#cover',
      './cat.png/?v=2',
      './cat.png/.#cover',
      '../../etc/passwd.png?v=2#cover',
      '/repo/../secret.png?v=2',
      '~/cat.png?v=2',
      'file://evil.example/repo/docs/cat.png?v=2',
      '//cdn.example.com/cat.png?v=2',
      '/\\cdn.example.com/cat.png',
      'https://example.com/cat.png',
      'https://example.com/cat.png?v=2#cover',
      'http://example.com/cat.png?v=2',
      'data:image/png;base64,iVBORw0KGgo=',
      'blob:https://example.com/123',
      'javascript:alert(1)',
    ]) {
      expect(previewImagePath(rejected, posixPreview), rejected).toBeNull()
    }

    expect(isLocalImage('?v=2')).toBe(false)
    expect(isLocalImage('#cover')).toBe(false)
    expect(isLocalImage('https://example.com/cat.png?v=2#cover')).toBe(false)
    expect(isLocalImage('data:image/png;base64,iVBORw0KGgo=')).toBe(false)
    expect(isLocalImage('./cat.png?v=2#cover')).toBe(true)
  })

  it('resolves and grants Markdown images with bare, query, fragment, and percent-encoded URLs', () => {
    const grant = makeGrant('kettu-media://grant/cat')

    for (const src of ['./cat.png', './cat.png?v=2', './cat.png#cover', './cat.png?v=2#cover']) {
      const read = codec.readForView(`![cat](${src})`, hasHtmlImages)
      const collected = collectReaderImages(read.content)
      expect(collected).toEqual([src])

      const targets = previewImageReadTargets(collected, posixPreview)
      expect([...targets.entries()]).toEqual([['docs/cat.png', [src]]])

      const granted = new Map<string, MediaGrant>()
      for (const [, writtenList] of targets) {
        for (const written of writtenList) granted.set(written, grant)
      }
      expect(collectImageNodeSrcs(withGrantedReaderImages(read.content, granted))).toEqual([
        grant.url,
      ])
    }

    // Multiple query/fragment variants of the same file deduplicate into one project read and grant all nodes.
    const combinedMd = [
      '![bare](./cat.png)',
      '',
      '![query](./cat.png?v=2)',
      '',
      '![hash](./cat.png#cover)',
      '',
      '![both](./cat.png?v=2#cover)',
      '',
      '![encoded-hash](./cat%231.png?v=2)',
      '',
      '![encoded-query](./cat%3F1.png#cover)',
    ].join('\n')
    const combinedRead = codec.readForView(combinedMd, hasHtmlImages)
    const combinedTargets = previewImageReadTargets(
      collectReaderImages(combinedRead.content),
      posixPreview,
    )
    expect([...combinedTargets.entries()]).toEqual([
      ['docs/cat.png', ['./cat.png', './cat.png?v=2', './cat.png#cover', './cat.png?v=2#cover']],
      ['docs/cat#1.png', ['./cat%231.png?v=2']],
      ['docs/cat?1.png', ['./cat%3F1.png#cover']],
    ])

    const grantsByPath = new Map<string, MediaGrant>([
      ['docs/cat.png', makeGrant('kettu-media://grant/cat')],
      ['docs/cat#1.png', makeGrant('kettu-media://grant/cat-hash')],
      ['docs/cat?1.png', makeGrant('kettu-media://grant/cat-query')],
    ])
    const combinedGranted = new Map<string, MediaGrant>()
    for (const [path, writtenList] of combinedTargets) {
      const resolvedGrant = grantsByPath.get(path)!
      for (const written of writtenList) combinedGranted.set(written, resolvedGrant)
    }
    expect(
      collectImageNodeSrcs(withGrantedReaderImages(combinedRead.content, combinedGranted)),
    ).toEqual([
      'kettu-media://grant/cat',
      'kettu-media://grant/cat',
      'kettu-media://grant/cat',
      'kettu-media://grant/cat',
      'kettu-media://grant/cat-hash',
      'kettu-media://grant/cat-query',
    ])
  })

  it('skips non-image files and external or data URLs without requesting project reads', () => {
    const md = [
      '![doc](./notes.md?v=2)',
      '',
      '![fake-query](./notes.txt?fake=.png)',
      '',
      '![fake-hash](./notes.txt#fake.png)',
      '',
      '![video](./clip.mp4?t=10)',
      '',
      '![https](https://example.com/cat.png?v=2#cover)',
      '',
      '![http](http://example.com/cat.png?v=2)',
      '',
      '![data](data:image/png;base64,iVBORw0KGgo=)',
    ].join('\n')

    const read = codec.readForView(md, hasHtmlImages)
    const collected = collectReaderImages(read.content)
    const targets = previewImageReadTargets(collected, posixPreview)
    expect(targets.size).toBe(0)
    // Only the picture the file itself carries is drawn.
    expect(collectImageNodeSrcs(withGrantedReaderImages(read.content, new Map()))).toEqual([
      ...collected.slice(1).map(() => null),
      'data:image/png;base64,iVBORw0KGgo=',
    ])
  })

  it('resolves HTML <img> and <picture><source> query/fragment URLs while leaving external URLs intact', () => {
    const html = [
      '<div align="center">',
      '  <picture>',
      '    <source media="(prefers-color-scheme: dark)" srcset="./cat-dark.png?v=2 1x, ./cat-dark@2x.png#retina 2x" />',
      '    <img src="./cat.png?v=2#cover" alt="cat" />',
      '  </picture>',
      '  <img src="./cat%231.png?v=3" alt="encoded" />',
      '  <img src="https://example.com/badge.svg?label=ok#top" alt="remote" />',
      '  <img src="data:image/png;base64,iVBORw0KGgo=" alt="data" />',
      '  <img src="?v=2" alt="query-only" />',
      '</div>',
    ].join('\n')

    const read = codec.readForView(html, hasHtmlImages)
    const collected = collectReaderImages(read.content)
    expect(collected).toEqual([
      './cat-dark.png?v=2',
      './cat-dark@2x.png#retina',
      './cat.png?v=2#cover',
      './cat%231.png?v=3',
    ])

    const targets = previewImageReadTargets(collected, posixPreview)
    expect([...targets.entries()]).toEqual([
      ['docs/cat-dark.png', ['./cat-dark.png?v=2']],
      ['docs/cat-dark@2x.png', ['./cat-dark@2x.png#retina']],
      ['docs/cat.png', ['./cat.png?v=2#cover']],
      ['docs/cat#1.png', ['./cat%231.png?v=3']],
    ])

    const doc = createMockDocument()
    const root = buildSafeHtmlBlock(html, new Map(), {
      theme: 'dark',
      doc,
    }) as unknown as MockElement | null
    expect(root).not.toBeNull()

    const grants = new Map<string, MediaGrant>([
      ['./cat-dark.png?v=2', makeGrant('kettu-media://grant/dark-1x')],
      ['./cat-dark@2x.png#retina', makeGrant('kettu-media://grant/dark-2x')],
      ['./cat.png?v=2#cover', makeGrant('kettu-media://grant/fallback')],
      ['./cat%231.png?v=3', makeGrant('kettu-media://grant/encoded')],
    ])
    syncGrantedHtmlImages(root as unknown as ParentNode, grants, 'dark')

    const sources = root!.querySelectorAll('source')
    expect(sources).toHaveLength(1)
    expect(sources[0]!.getAttribute('srcset')).toBe(
      'kettu-media://grant/dark-1x 1x, kettu-media://grant/dark-2x 2x',
    )

    const imgs = root!.querySelectorAll('img')
    expect(imgs.map((img) => img.getAttribute('src') ?? img.src)).toEqual([
      'kettu-media://grant/dark-1x',
      'kettu-media://grant/encoded',
      'data:image/png;base64,iVBORw0KGgo=',
    ])

    const remoteBadges = root!.querySelectorAll('span[data-remote-image]')
    expect(remoteBadges).toHaveLength(1)
    expect(remoteBadges[0]!.title).toBe('https://example.com/badge.svg?label=ok#top')
  })
})

describe('pictures written into a previewed Markdown file (#9987)', () => {
  const data = (type: string, body = 'iVBORw0KGgo='): string => `data:image/${type};base64,${body}`
  const large = data('png', 'A'.repeat(INLINE_IMAGE_MAX_BYTES * 1.4))
  const preview = (html: string): MockElement | null =>
    buildSafeHtmlBlock(html, new Map(), {
      doc: createMockDocument(),
      tooLarge: 'too large',
    }) as unknown as MockElement | null
  const sources = (html: string): string[] =>
    (preview(html)?.querySelectorAll('img') ?? []).map((img) => img.getAttribute('src') ?? img.src)

  it.each(['png', 'jpeg', 'jpg', 'gif', 'webp'])('draws %s', (type) => {
    expect(sources(`<p><img src="${data(type)}" alt="a"></p>`)).toEqual([data(type)])
    const read = codec.readForView(`![a](${data(type)})`, hasHtmlImages)
    expect(collectImageNodeSrcs(withGrantedReaderImages(read.content, new Map()))).toEqual([
      data(type),
    ])
  })

  it.each([
    data('svg+xml'),
    data('avif'),
    data('png,x'),
    'data:image/svg+xml,<svg/>',
    'data:image/png,raw',
    'data:text/html;base64,PGI+',
    'data:image/png;base64,<b>',
  ])('leaves out %s', (src) => {
    expect(sources(`<p>x<img src='${src}' alt="a"></p>`)).toEqual([])
    const node = { type: 'doc', content: [{ type: 'image', attrs: { src } }] }
    expect(collectImageNodeSrcs(withGrantedReaderImages(node, new Map()))).toEqual([null])
  })

  it('leaves out inline data everywhere else', () => {
    const png = data('png')
    for (const html of [
      `<p>x<a href="${png}">link</a></p>`,
      `<p>x<picture><source srcset="${png}"></picture></p>`,
      `<p>x<video src="${png}" poster="${png}"></video></p>`,
      `<p>x<input type="image" src="${png}"><embed src="${png}"></p>`,
      `<p>x<object data="${png}"></object><iframe src="${png}"></iframe></p>`,
      `<p>x<svg><image href="${png}"/></svg></p>`,
      `<blockquote cite="${png}" style="background:url(${png})">x</blockquote>`,
      `<table background="${png}"><tr><td background="${png}">x</td></tr></table>`,
    ]) {
      const all = collectAllElements(preview(html)!)
      const written = all.flatMap((el) => [
        ...el.attrs.values(),
        ...Object.values(el.dataset),
        ...Object.values(el.style),
        el.src,
      ])
      expect(
        written.filter((value) => String(value ?? '').includes('data:image')),
        html,
      ).toEqual([])
    }
  })

  it('says so of one past the size limit, and shows the words of a broken one', () => {
    expect(sources(`<p><img src="${large}" alt="Chart"></p>`)).toEqual([])
    expect(preview(`<p><img src="${large}" alt="Chart"></p>`)!.textContent).toBe(
      'Chart · too large',
    )
    const node = {
      type: 'doc',
      content: [
        { type: 'image', attrs: { src: large, alt: 'Chart' } },
        { type: 'image', attrs: { src: data('png'), alt: 'Broken' } },
      ],
    }
    const shown = withGrantedReaderImages(node, new Map(), {
      tooLarge: 'too large',
      failed: new Set([data('png')]),
    })
    expect(shown.content?.map((block) => block.content?.[0]?.text)).toEqual([
      'Chart · too large',
      'Broken',
    ])
  })
})

function collectInlineMathLatex(node: JSONContent, out: string[] = []): string[] {
  if (node.type === 'inlineMath' && typeof node.attrs?.latex === 'string') {
    out.push(node.attrs.latex)
  }
  for (const child of node.content ?? []) collectInlineMathLatex(child, out)
  return out
}

function containsMaskInDocJson(node: JSONContent): boolean {
  if (typeof node.text === 'string' && node.text.includes(TABLE_MATH_PIPE_MASK)) return true
  if (typeof node.attrs?.latex === 'string' && node.attrs.latex.includes(TABLE_MATH_PIPE_MASK)) {
    return true
  }
  return (node.content ?? []).some(containsMaskInDocJson)
}

describe('DocumentCodec GFM tables with inline math pipes and HTML captions (#6470)', () => {
  it('parses the #6470 comparison table with $|\\det A|=1$ and $|\\lambda|=1$ cleanly and round-trips losslessly', () => {
    const md = [
      '| \u5bf9\u6bd4 | \u6b63\u4ea4\u53d8\u6362 | \u9149\u53d8\u6362 |',
      '|---|---|---|',
      '| \u6240\u5728\u7a7a\u95f4 | \u6b27\u6c0f\u7a7a\u95f4\uff08\u5b9e\u6570\uff09 | \u9149\u7a7a\u95f4\uff08\u590d\u6570\uff09 |',
      '| \u5b9a\u4e49 | $(T\\alpha,T\\beta)=(\\alpha,\\beta)$ | $(T\\alpha,T\\beta)=(\\alpha,\\beta)$ |',
      '| \u77e9\u9635\u6761\u4ef6\uff08\u6807\u51c6\u6b63\u4ea4\u57fa\u4e0b\uff09 | $A^TA=I$ | $A^HA=I$ |',
      '| \u9006\u77e9\u9635 | $A^{-1}=A^T$ | $A^{-1}=A^H$ |',
      '| \u884c\u5217\u5f0f | $\\det A=\\pm1$ | $|\\det A|=1$ |',
      '| \u7279\u5f81\u503c | $|\\lambda|=1$ | $|\\lambda|=1$ |',
    ].join('\n')

    const view = codec.readForView(md)
    expect(containsMaskInDocJson(view.content)).toBe(false)
    expect(view.content.content).toHaveLength(1)
    const table = view.content.content![0]!
    expect(table.type).toBe('table')
    expect(table.content).toHaveLength(7)
    for (const row of table.content ?? []) {
      expect(row.content).toHaveLength(3)
    }
    expect(collectInlineMathLatex(table.content![5]!.content![1]!)).toEqual(['\\det A=\\pm1'])
    expect(collectInlineMathLatex(table.content![5]!.content![2]!)).toEqual(['|\\det A|=1'])
    expect(collectInlineMathLatex(table.content![6]!.content![1]!)).toEqual(['|\\lambda|=1'])
    expect(collectInlineMathLatex(table.content![6]!.content![2]!)).toEqual(['|\\lambda|=1'])

    const editRead = codec.read(md)
    expect(editRead.content.content?.[0]?.type).toBe('table')
    const doc = codec.schema.nodeFromJSON(editRead.content)
    const base = codec.base(editRead, doc)
    expect(codec.write(doc, base).text).toBe(md)
  })

  it('splits a closed HTML caption immediately preceding a GFM table with math and preserves byte-for-byte write', () => {
    const md = [
      '<p align="center">\u8868 2-1 \u5168\u8ba1\u7b97\u57df\u7f51\u683c\u5206\u533a\u603b\u8868</p>',
      '| $|x|$ | \u9762\u79ef / $\\mathrm{m^2}$ | \u8fb9\u754c\u6761\u4ef6 |',
      '| :---: | :---: | :--- |',
      '| $|\\lambda|=1$ | 26.9676 | \u6052\u6e29 $760\\ \\mathrm{K}$ |',
    ].join('\n')

    const view = codec.readForView(md)
    expect(containsMaskInDocJson(view.content)).toBe(false)
    expect(view.content.content?.map((n) => n.type)).toEqual(['rawBlock', 'table'])
    const table = view.content.content![1]!
    expect(table.content).toHaveLength(2)
    expect(collectInlineMathLatex(table)).toEqual([
      '|x|',
      '\\mathrm{m^2}',
      '|\\lambda|=1',
      '760\\ \\mathrm{K}',
    ])

    const editRead = codec.read(md)
    const doc = codec.schema.nodeFromJSON(editRead.content)
    const base = codec.base(editRead, doc)
    expect(codec.write(doc, base).text).toBe(md)
  })

  it('keeps empty formulas and dollar runs as literal text without swallowing prose and exposes formula renderText', () => {
    const md =
      '空公式测试：行内双美元 $$ $$、空反斜杠括号 \\( \\)、空反斜杠方括号 \\[ \\]、四个美元 $$$$、正常公式 $$x+y$$ 与 $a+b$。'
    const view = codec.readForView(md)
    expect(collectInlineMathLatex(view.content)).toEqual(['x+y', 'a+b'])

    const doc = codec.schema.nodeFromJSON(view.content)
    const plain = doc.textBetween(0, doc.content.size, '\n')
    expect(plain).toContain('$$ $$')
    expect(plain).toContain('\\( \\)')
    expect(plain).toContain('\\[ \\]')
    expect(plain).toContain('$$$$')
    expect(plain).toContain('$x+y$')
    expect(plain).toContain('$a+b$')

    const editRead = codec.read(md)
    const editDoc = codec.schema.nodeFromJSON(editRead.content)
    const base = codec.base(editRead, editDoc)
    expect(codec.write(editDoc, base).text).toBe(md)
  })

  it('does not parse adjacent shell variables or currency as inline math', () => {
    const md =
      '一共花了 $5 和 $10。Shell 变量：$HOME、$PATH、$USER、${KUBECONFIG}，路径 $HOME/$USER 与 $PATH:$GOPATH。'
    const view = codec.readForView(md)
    expect(collectInlineMathLatex(view.content)).toEqual([])
  })
})

describe('Markdown preview relative images across all block contexts (#11229)', () => {
  const readerCodec = new DocumentCodec({ inlineImages: true })

  it('collects and grants relative Markdown images across standalone, inline, multi-image, linked, list, blockquote, table, reference, and mixed HTML blocks', () => {
    const cases: Array<[string, string, string[]]> = [
      ['standalone', '![img](pic.png)', ['pic.png']],
      ['standalone-dot', '![img](./pic.png)', ['./pic.png']],
      ['inline-prefix', 'Image: ![img](pic.png)', ['pic.png']],
      ['inline-both', 'See ![img](pic.png) here', ['pic.png']],
      ['two-lines-text', 'Some text\n![img](pic.png)', ['pic.png']],
      ['two-images-lines', '![a](a.png)\n![b](b.png)', ['a.png', 'b.png']],
      ['two-images-inline', '![a](a.png) ![b](b.png)', ['a.png', 'b.png']],
      ['linked', '[![img](pic.png)](https://example.com)', ['pic.png']],
      ['list-only', '- ![img](pic.png)', ['pic.png']],
      ['list-text', '- Item ![img](pic.png)', ['pic.png']],
      ['quote-only', '> ![img](pic.png)', ['pic.png']],
      ['quote-nested', '> > ![img](pic.png)', ['pic.png']],
      ['quote-text', '> Quote ![img](pic.png)', ['pic.png']],
      ['callout-only', '> [!NOTE]\n> ![img](pic.png)', ['pic.png']],
      ['task-only', '- [x] ![img](pic.png)', ['pic.png']],
      ['heading-inline', '## ![icon](pic.png) Title', ['pic.png']],
      ['table-only', '| col |\n| --- |\n| ![img](pic.png) |', ['pic.png']],
      ['table-text', '| col |\n| --- |\n| Text ![img](pic.png) |', ['pic.png']],
      ['ref-standalone', '![img][pic]\n\n[pic]: pic.png', ['pic.png']],
      ['ref-inline', 'Inline ![img][pic]\n\n[pic]: pic.png', ['pic.png']],
      ['mixed-html-md', '<img src="html.png" alt="h" /> ![md](pic.png)', ['html.png', 'pic.png']],
    ]

    for (const [name, md, expected] of cases) {
      const read = readerCodec.readForView(md, hasHtmlImages)
      const collected = collectReaderImages(read.content, [], {
        parseRawNodes: (source) => readerCodec.nodesOf(source, read.definitions),
      })
      expect(collected, name).toEqual(expected)

      const granted = new Map<string, MediaGrant>(
        expected.map((src, i) => [src, makeGrant(`kettu-media://grant/${i}/${src}`)]),
      )
      const rewritten = withGrantedReaderImages(read.content, granted)
      expect(() => readerCodec.schema.nodeFromJSON(rewritten), name).not.toThrow()

      if (name !== 'mixed-html-md') {
        expect(collectImageNodeSrcs(rewritten), name).toEqual(
          expected.map((src) => granted.get(src)!.url),
        )
      }
    }
  })

  it('resolves relative paths from the Markdown folder on local and remote hosts and blocks parent traversal', () => {
    const remotePreview = {
      projectPath: 'kettu-host:0123456789abcdef0123456789abcdef:/srv/app',
      path: 'docs/guide/README.md',
    }
    expect(previewImagePath('pic.png', remotePreview)).toBe('docs/guide/pic.png')
    expect(previewImagePath('./sub/pic.png', remotePreview)).toBe('docs/guide/sub/pic.png')
    expect(previewImagePath('../shared/pic.png', remotePreview)).toBe('docs/shared/pic.png')
    expect(previewImagePath('../../pic.png', remotePreview)).toBe('pic.png')
    expect(previewImagePath('../../../etc/passwd.png', remotePreview)).toBeNull()
    expect(previewImagePath('/srv/app/assets/logo.png', remotePreview)).toBe('assets/logo.png')
    expect(previewImagePath('/etc/passwd.png', remotePreview)).toBeNull()

    const targets = previewImageReadTargets(
      ['pic.png', './pic.png', '../shared/pic.png', '../../../secret.png'],
      remotePreview,
    )
    expect([...targets.entries()]).toEqual([
      ['docs/guide/pic.png', ['pic.png', './pic.png']],
      ['docs/shared/pic.png', ['../shared/pic.png']],
    ])
  })

  it('strips raw src before rawBlock serialization and hydrates local images through data-local-src', () => {
    const source =
      '<img src="html.png" alt="h" /> ![md](pic.png) ![ext](https://evil.example/x.png)'
    const parsedNodes = readerCodec.nodesOf(source)
    const prepared = prepareRawMarkdownNodes(parsedNodes)

    // No ungranted src may survive into DOMSerializer input.
    expect(collectImageNodeSrcs({ type: 'doc', content: prepared.nodes })).toEqual([null, null])
    expect(prepared.images.map((img) => img.src)).toEqual(['pic.png', 'https://evil.example/x.png'])

    const doc = createMockDocument()
    const root = doc.createElement('div')
    const localImg = doc.createElement('img')
    const remoteImg = doc.createElement('img')
    root.append(localImg, remoteImg)

    hydrateRawMarkdownImages(
      root as unknown as HTMLElement,
      prepared.images,
      new Map(),
      'too large',
      doc,
    )

    // Before grant resolves, neither image has a raw src attribute that would fetch kettu-app://.
    expect(localImg.getAttribute('src')).toBeNull()
    expect(localImg.dataset.localSrc).toBe('pic.png')
    expect(remoteImg.getAttribute('src')).toBeNull()
    expect(remoteImg.dataset.localSrc).toBeUndefined()

    // Once kettu-media grant resolves, syncGrantedHtmlImages hydrates the local image.
    const grant = makeGrant('kettu-media://grant/pic')
    syncGrantedHtmlImages(root as unknown as ParentNode, new Map([['pic.png', grant]]), 'light')
    expect(localImg.src).toBe('kettu-media://grant/pic')
    expect(remoteImg.getAttribute('src')).toBeNull()
  })

  it('replaces failed or oversized inline data images with inline text nodes inside paragraphs', () => {
    const broken = 'data:image/png;base64,iVBORw0KGgo='
    const large = `data:image/png;base64,${'A'.repeat(INLINE_IMAGE_MAX_BYTES * 1.4)}`
    const md = `Before ![Broken](${broken}) and ![Big](${large}) after`
    const read = readerCodec.readForView(md, hasHtmlImages)
    const shown = withGrantedReaderImages(read.content, new Map(), {
      tooLarge: 'too large',
      failed: new Set([broken]),
    })
    const doc = readerCodec.schema.nodeFromJSON(shown)
    expect(doc.textContent).toBe('Before Broken and Big · too large after')
  })

  it('keeps standalone diagram embeds as diagramEmbed blocks when inlineImages is enabled', () => {
    const read = readerCodec.readForView(
      '![Flow](kettu://artifact/art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3)',
      hasHtmlImages,
    )
    expect(read.content.content?.map((n) => n.type)).toEqual(['diagramEmbed'])
    expect(() => readerCodec.schema.nodeFromJSON(read.content)).not.toThrow()
  })
})
