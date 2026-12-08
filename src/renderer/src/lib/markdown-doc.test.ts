import { getSchema } from '@tiptap/core'
import { EditorState, NodeSelection } from '@tiptap/pm/state'
import { describe, expect, it } from 'vitest'
import { hasHtmlImages } from '@renderer/features/files/markdown-reader-html-images'
import { DocumentCodec } from '@renderer/viewers/document/markdown-doc'
import { documentExtensions, RawBlock } from '@renderer/viewers/document/schema'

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
