import { getSchema } from '@tiptap/core'
import { EditorState, NodeSelection, TextSelection } from '@tiptap/pm/state'
import type { DecorationSet } from '@tiptap/pm/view'
import { describe, expect, it } from 'vitest'
import { hasHtmlImages } from '@renderer/features/files/markdown-reader-html-images'
import { renderTex } from '@renderer/features/session/markdown/tex'
import { pictures } from '@renderer/viewers/document/doc-plugins'
import { documentBlocks, DocumentCodec } from '@renderer/viewers/document/markdown-doc'
import {
  documentExtensions,
  hydrateRawMath,
  isMathCodeLanguage,
  RawBlock,
} from '@renderer/viewers/document/schema'

const codec = new DocumentCodec()

/** 递归收集 JSONContent 树中的所有节点类型。 */
function collectTypes(node: { type?: string; content?: unknown[] }, out: string[] = []): string[] {
  if (node.type) out.push(node.type)
  for (const child of node.content ?? []) {
    if (child && typeof child === 'object') {
      collectTypes(child as { type?: string; content?: unknown[] }, out)
    }
  }
  return out
}

describe('DocumentCodec & RawBlock (#4572)', () => {
  it('加粗/斜体/删除线/链接中嵌套行内代码在可读与可编辑模式下均不降级为 rawBlock', () => {
    const md = [
      '- **核心说明：`example()` 触发 mark 互斥**',
      '  - 子条目内容。',
      '- 独立加粗 **`onlyBold()`**、斜体 *`italics()`*、删除线 ~~`gone()`~~ 与链接 [`docs()`](https://example.com)。',
    ].join('\n')

    const readEdit = codec.read(md)
    expect(readEdit.content.content?.map((n) => n.type)).toEqual(['bulletList'])

    const serialized = codec.canonical(readEdit.content.content![0]!)
    expect(serialized).toContain('**`onlyBold()`**')
    expect(serialized).toContain('*`italics()`*')
    expect(serialized).toContain('~~`gone()`~~')
    expect(serialized).toContain('[`docs()`](https://example.com)')

    const readView = codec.readForView(md, hasHtmlImages)
    expect(readView.content.content?.map((n) => n.type)).toEqual(['bulletList'])

    // 验证可编辑态未改动时字节级无损写回
    const doc = codec.schema.nodeFromJSON(readEdit.content)
    const base = codec.base(readEdit, doc)
    expect(codec.write(doc, base).text).toBe(md)
  })

  it('带尾随/前导/双侧/纯空格的行内代码不降级为 rawBlock 且序列化保留空格', () => {
    const md = [
      '- 示例条目，包含行首编号（`1. `）、等待（`Wait... `）与普通代码（`foo.bar()`）。',
      '- 其他空白：` lead`、`  both  `、` ` 与 **加粗 `1. ` 组合**。',
      '- 含嵌套代码块：',
      '',
      '  ```ts',
      '  const x = 1',
      '  ```',
    ].join('\n')

    const readEdit = codec.read(md)
    expect(readEdit.content.content?.map((n) => n.type)).toEqual(['bulletList'])
    // 嵌套围栏代码块应保持真实 codeBlock 节点（供 Shiki 高亮与复制栏消费）
    expect(collectTypes(readEdit.content)).toContain('codeBlock')

    const listNode = readEdit.content.content![0]!
    const serialized = codec.canonical(listNode)
    expect(serialized).toContain('`1. `')
    expect(serialized).toContain('`Wait... `')
    expect(serialized).toContain('` lead`')
    expect(serialized).toContain('`  both  `')
    expect(serialized).toContain('` `')

    // 验证只读宽松路径产出同样不含 rawBlock
    const readView = codec.readForView(md, hasHtmlImages)
    expect(readView.content.content?.map((n) => n.type)).toEqual(['bulletList'])
    expect(collectTypes(readView.content)).toContain('codeBlock')
  })

  it('readForView 跳过严格往返降级，同时保留 HTMLBlock、引用定义与含本地 HTML img 的块为 rawBlock', () => {
    const md = [
      '普通段落，含代码里的 `<img src="./not-an-image.png" />` 文本。',
      '',
      '<p align="center"><img src="./hero.png" width="320" /></p>',
      '',
      '行内混排 <img src="./badge.png" width="20" /> 图片。',
      '',
      '[ref]: https://example.com',
      '',
      '<!-- 注释块 -->',
    ].join('\n')

    const readView = codec.readForView(md, hasHtmlImages)
    const nodes = readView.content.content ?? []
    expect(nodes.map((n) => n.type)).toEqual([
      'paragraph',
      'rawBlock',
      'rawBlock',
      'rawBlock',
      'rawBlock',
    ])
    expect(nodes[1]?.attrs?.kind).toBe('HTMLBlock')
    expect(nodes[2]?.attrs?.kind).toBe('Paragraph')
    expect(nodes[3]?.attrs?.kind).toBe('LinkReference')
    expect(nodes[4]?.attrs?.kind).toBe('CommentBlock')
  })

  it('可编辑态包含 rawBlock 与常规块时，未改动部分保持字节级无损写回', () => {
    const md = [
      '# 标题',
      '',
      '<!-- keep comment -->',
      '',
      '- **重点：`run()`** 与 `1. `',
      '',
      '[doc]: https://kettu.sh',
      '',
    ].join('\n')

    const read = codec.read(md)
    expect(read.content.content?.map((n) => n.type)).toEqual([
      'heading',
      'rawBlock',
      'bulletList',
      'rawBlock',
    ])
    const doc = codec.schema.nodeFromJSON(read.content)
    const base = codec.base(read, doc)
    expect(codec.write(doc, base).text).toBe(md)
  })

  it('RawBlock 在纯只读配置下 selectable 为 false，并在动态只读态拦截 NodeSelection 事务', () => {
    const viewSchema = getSchema(documentExtensions({ rawSelectable: false }))
    expect(viewSchema.nodes.rawBlock?.spec.selectable).toBe(false)

    const editSchema = getSchema(documentExtensions())
    expect(editSchema.nodes.rawBlock?.spec.selectable).toBe(true)

    // 验证 RawBlock 的 ProseMirror 插件：只读态拦截对 rawBlock 的 NodeSelection，可编辑态放行
    let isEditable = false
    const pluginCtx = {
      name: RawBlock.name,
      options: { draw: null, selectable: true },
      storage: {},
      editor: {
        get isEditable() {
          return isEditable
        },
      },
      type: editSchema.nodes.rawBlock,
      parent: undefined,
    }
    const plugins = RawBlock.config.addProseMirrorPlugins?.call(pluginCtx as never) ?? []
    expect(plugins).toHaveLength(1)

    const doc = editSchema.nodeFromJSON({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '段落' }] },
        { type: 'rawBlock', attrs: { source: '<div>raw</div>', kind: 'HTMLBlock' } },
      ],
    })
    const state = EditorState.create({ doc, plugins })
    const rawPos = doc.child(0).nodeSize

    // 只读态：NodeSelection 指向 rawBlock 时被 filterTransaction 拦截，选区不变化
    const blockedState = state.apply(state.tr.setSelection(NodeSelection.create(doc, rawPos)))
    expect(blockedState.selection instanceof NodeSelection).toBe(false)

    // 可编辑态：允许正常选中 rawBlock
    isEditable = true
    const allowedState = state.apply(state.tr.setSelection(NodeSelection.create(doc, rawPos)))
    expect(allowedState.selection instanceof NodeSelection).toBe(true)
    if (allowedState.selection instanceof NodeSelection) {
      expect(allowedState.selection.node.type.name).toBe('rawBlock')
    }
  })
})

describe('Markdown 预览数学公式对齐 (#4663)', () => {
  it('InlineMaths 与 BlockMaths 均对齐 tex.ts 安全选项，且 BlockMaths 开启 displayMode', () => {
    const extensions = documentExtensions()
    const inlineExt = extensions.find((ext) => ext.name === 'inlineMath') as {
      options?: { katexOptions?: Record<string, unknown> }
    }
    const blockExt = extensions.find((ext) => ext.name === 'blockMath') as {
      options?: { katexOptions?: Record<string, unknown> }
    }

    expect(inlineExt?.options?.katexOptions).toEqual({
      throwOnError: true,
      trust: false,
      strict: 'ignore',
      output: 'htmlAndMathml',
      maxSize: 20,
      maxExpand: 1000,
      displayMode: false,
    })
    expect(blockExt?.options?.katexOptions).toEqual({
      throwOnError: true,
      trust: false,
      strict: 'ignore',
      output: 'htmlAndMathml',
      maxSize: 20,
      maxExpand: 1000,
      displayMode: true,
    })

    // 验证 display-only 环境在 displayMode: true 下可成功渲染，而在 displayMode: false 下报错
    const alignLatex = '\\begin{align}\ny &= ax + b \\\\\nz &= cx + d\n\\end{align}'
    expect(renderTex(alignLatex, true).ok).toBe(true)
    expect(renderTex(alignLatex, false).ok).toBe(false)
  })

  it('完整解析行内 \\(...\\) / \\[...\\] / $$...$$ / $...$，同时保留价格与反引号代码不误判', () => {
    const md = [
      '行内反斜杠公式：\\(E = mc^2\\)，行内方括号：\\[a + b\\]，行内双美元：$$x^2 + 1$$，单美元：$y = \\$5 + z$。',
      '',
      '价格 $5 and $10 与反引号代码 `$HOME` 和 `\\(raw\\)` 以及 $5. Use `$HOME` 不应被误判为公式。',
    ].join('\n')

    const readView = codec.readForView(md, hasHtmlImages)
    const paragraphs = readView.content.content ?? []
    expect(paragraphs.map((n) => n.type)).toEqual(['paragraph', 'paragraph'])

    const mathNodes = (paragraphs[0]?.content ?? []).filter((n) => n.type === 'inlineMath')
    expect(mathNodes.map((n) => n.attrs?.latex)).toEqual([
      'E = mc^2',
      'a + b',
      'x^2 + 1',
      'y = \\$5 + z',
    ])

    // 第二段不应产生任何 inlineMath
    expect(collectTypes(paragraphs[1]!)).not.toContain('inlineMath')

    // 可编辑态不降级且未改动时字节级无损写回（保留原 \(...\) / \[...\] / $$...$$ 分隔符）
    const readEdit = codec.read(md)
    expect(readEdit.content.content?.map((n) => n.type)).toEqual(['paragraph', 'paragraph'])
    const doc = codec.schema.nodeFromJSON(readEdit.content)
    const base = codec.base(readEdit, doc)
    expect(codec.write(doc, base).text).toBe(md)
  })

  it('拆解紧邻正文（无空行）的 $$ 与 \\[...\\] 块级公式，兼容缩进、内部 \\$ 与多行 align 环境并保持无损写回', () => {
    const md = [
      '块级反斜杠公式：',
      '\\[',
      '\\int_0^1 x^2\\,dx = \\frac{1}{3}',
      '\\]',
      '',
      '紧邻正文（无空行）的 `$$` 块级公式：',
      '$$',
      'a^2 + b^2 = c^2',
      '$$',
      '紧跟下一行正文。',
      '',
      '  $$',
      '  \\text{price} = \\$100',
      '  $$',
      '',
      '$$',
      '\\begin{align}',
      'y &= ax + b \\\\',
      'z &= cx + d',
      '\\end{align}',
      '$$',
    ].join('\n')

    const blocks = documentBlocks(md)
    expect(blocks.map((b) => b.kind)).toEqual([
      'Paragraph',
      'MathBlock',
      'Paragraph',
      'MathBlock',
      'Paragraph',
      'MathBlock',
      'MathBlock',
    ])

    const readView = codec.readForView(md, hasHtmlImages)
    const nodes = readView.content.content ?? []
    expect(nodes.map((n) => n.type)).toEqual([
      'paragraph',
      'blockMath',
      'paragraph',
      'blockMath',
      'paragraph',
      'blockMath',
      'blockMath',
    ])
    expect(nodes[1]?.attrs?.latex).toBe('\\int_0^1 x^2\\,dx = \\frac{1}{3}')
    expect(nodes[3]?.attrs?.latex).toBe('a^2 + b^2 = c^2')
    expect(nodes[5]?.attrs?.latex).toBe('\\text{price} = \\$100')
    expect(nodes[6]?.attrs?.latex).toBe(
      '\\begin{align}\ny &= ax + b \\\\\nz &= cx + d\n\\end{align}',
    )

    // 可编辑态全部识别为真实节点不降级，且未改动时原样写回（含单换行与 \[...\] 分隔符）
    const readEdit = codec.read(md)
    expect(readEdit.content.content?.map((n) => n.type)).toEqual([
      'paragraph',
      'blockMath',
      'paragraph',
      'blockMath',
      'paragraph',
      'blockMath',
      'blockMath',
    ])
    const doc = codec.schema.nodeFromJSON(readEdit.content)
    const base = codec.base(readEdit, doc)
    expect(codec.write(doc, base).text).toBe(md)
  })

  it('反引号包裹的多行代码内的 $$ 不被 documentBlocks 误拆', () => {
    const md = ['示例：`代码开始', '$$', 'x = 1', '$$', '代码结束`'].join('\n')
    expect(documentBlocks(md).map((b) => b.kind)).toEqual(['Paragraph'])
  })

  it('pictures 插件将可渲染的 math/latex/tex 围栏代码块渲染为公式，无法渲染时保留原源码', () => {
    expect(isMathCodeLanguage('math')).toBe(true)
    expect(isMathCodeLanguage('LaTeX')).toBe(true)
    expect(isMathCodeLanguage('tex')).toBe(true)
    expect(isMathCodeLanguage('ts')).toBe(false)

    const schema = getSchema(documentExtensions())
    let isEditable = false
    const ext = pictures(
      () => {},
      () => 'light',
    )
    const pluginCtx = {
      name: ext.name,
      options: {},
      storage: {},
      editor: {
        get isEditable() {
          return isEditable
        },
      },
      parent: undefined,
    }
    const plugins = ext.config.addProseMirrorPlugins?.call(pluginCtx as never) ?? []
    expect(plugins).toHaveLength(1)

    const doc = schema.nodeFromJSON({
      type: 'doc',
      content: [
        {
          type: 'codeBlock',
          attrs: { language: 'math' },
          content: [{ type: 'text', text: '\\frac{a}{b}' }],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'latex' },
          content: [
            { type: 'text', text: '\\documentclass{article}\n\\begin{document}x\\end{document}' },
          ],
        },
      ],
    })
    const plugin = plugins[0]!
    const state = EditorState.create({ doc, plugins })
    const decos = plugin.props.decorations?.call(plugin, state) as DecorationSet | null | undefined
    const found = decos?.find() ?? []
    // 合法 math 围栏产生 1 个隐藏源码节点装饰 + 1 个渲染 widget；非法 latex 文档不隐藏源码
    const firstEnd = doc.child(0).nodeSize
    expect(found.filter((d) => d.from === 0 && d.to === firstEnd)).toHaveLength(1)
    expect(found.filter((d) => d.from === firstEnd && d.to === firstEnd)).toHaveLength(1)
    expect(found.filter((d) => d.from >= firstEnd && d.to > firstEnd)).toHaveLength(0)

    // 可编辑态下光标移入 math 围栏内时显示源码（不再附加 data-source-hidden）
    isEditable = true
    const insideState = state.apply(state.tr.setSelection(TextSelection.create(doc, 2)))
    const insideDecos = plugin.props.decorations?.call(plugin, insideState) as
      DecorationSet | null | undefined
    const insideFound = insideDecos?.find() ?? []
    expect(insideFound.filter((d) => d.from === 0 && d.to === firstEnd)).toHaveLength(0)
    expect(insideFound.filter((d) => d.from === firstEnd && d.to === firstEnd)).toHaveLength(1)
  })

  it('hydrateRawMath 为 rawBlock 静态 DOM 渲染行内/块级与围栏公式，非法公式回退文本不留白', () => {
    interface MockEl {
      tagName: string
      className: string
      attrs: Map<string, string>
      dataset: Record<string, string>
      classes: Set<string>
      textContent: string
      innerHTML: string
      children: MockEl[]
      replacedWith: MockEl | null
      ownerDocument: { createElement: (tag: string) => MockEl }
      classList: { add: (c: string) => void; remove: (c: string) => void }
      getAttribute: (name: string) => string | null
      append: (...nodes: MockEl[]) => void
      replaceChildren: (...nodes: MockEl[]) => void
      replaceWith: (node: MockEl) => void
      querySelector: (selector: string) => MockEl | null
      querySelectorAll: (selector: string) => MockEl[]
    }

    const makeEl = (
      tagName: string,
      init?: { className?: string; latex?: string; text?: string },
    ): MockEl => {
      const attrs = new Map<string, string>()
      if (init?.latex !== undefined) attrs.set('data-latex', init.latex)
      const classes = new Set<string>(init?.className ? init.className.split(/\s+/) : [])
      const el: MockEl = {
        tagName: tagName.toLowerCase(),
        className: init?.className ?? '',
        attrs,
        dataset: {},
        classes,
        textContent: init?.text ?? '',
        innerHTML: '',
        children: [],
        replacedWith: null,
        ownerDocument: { createElement: (tag: string) => makeEl(tag) },
        classList: {
          add: (c: string) => {
            classes.add(c)
            el.className = [...classes].join(' ')
          },
          remove: (c: string) => {
            classes.delete(c)
            el.className = [...classes].join(' ')
          },
        },
        getAttribute: (name: string) => attrs.get(name) ?? null,
        append: (...nodes: MockEl[]) => {
          el.children.push(...nodes)
        },
        replaceChildren: (...nodes: MockEl[]) => {
          el.children = [...nodes]
        },
        replaceWith: (node: MockEl) => {
          el.replacedWith = node
        },
        querySelector: (selector: string) =>
          el.children.find((child) => child.tagName === selector.toLowerCase()) ?? null,
        querySelectorAll: () => [],
      }
      return el
    }

    const inlineOk = makeEl('span', { latex: 'E = mc^2' })
    const inlineBad = makeEl('span', { latex: '\\invalidcmd{' })
    const blockOk = makeEl('div', { latex: '\\begin{align}a &= 1\\\\b &= 2\\end{align}' })
    const blockBad = makeEl('div', { latex: '\\frac{1}{' })
    const preMath = makeEl('pre')
    preMath.append(makeEl('code', { className: 'language-math', text: 'x^2 + y^2 = r^2' }))
    const preBadLatex = makeEl('pre')
    preBadLatex.append(
      makeEl('code', { className: 'language-latex', text: '\\documentclass{article}' }),
    )

    const root = makeEl('div')
    root.querySelectorAll = (selector: string) => {
      if (selector === 'span[data-type="inline-math"]') return [inlineOk, inlineBad]
      if (selector === 'div[data-type="block-math"]') return [blockOk, blockBad]
      if (selector === 'pre') return [preMath, preBadLatex]
      return []
    }

    const drawViaRenderTex = (tex: string, display: boolean, target: HTMLElement) => {
      const res = renderTex(tex, display)
      if (!res.ok) return { message: res.message, start: res.start, end: res.end }
      ;(target as unknown as MockEl).innerHTML = res.html
      return null
    }

    hydrateRawMath(root as unknown as HTMLElement, drawViaRenderTex)

    expect(inlineOk.innerHTML).toContain('katex')
    expect(inlineOk.classes.has('inline-math-error')).toBe(false)
    expect(inlineBad.textContent).toBe('\\invalidcmd{')
    expect(inlineBad.classes.has('inline-math-error')).toBe(true)

    expect(blockOk.children[0]?.innerHTML).toContain('katex')
    expect(blockOk.classes.has('block-math-error')).toBe(false)
    expect(blockBad.textContent).toBe('\\frac{1}{')
    expect(blockBad.classes.has('block-math-error')).toBe(true)

    expect(preMath.replacedWith?.dataset.type).toBe('block-math')
    expect(preMath.replacedWith?.children[0]?.innerHTML).toContain('katex')
    // 不可由 KaTeX 渲染的完整 LaTeX 源码代码块保持原样不替换
    expect(preBadLatex.replacedWith).toBeNull()
  })
})
