import { describe, expect, it } from 'vitest'
import type { MediaGrant } from '@shared/media'
import { previewImagePath } from '@renderer/features/files/file-refs'
import {
  collectReaderImages,
  hasHtmlImages,
  syncGrantedHtmlImages,
} from '@renderer/features/files/markdown-reader-html-images'
import {
  buildSafeHtmlBlock,
  parseSafeHtmlBlock,
  resolveMarkdownAnchor,
  safeAnchorHref,
} from '@renderer/features/files/markdown-reader-safe-html'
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
