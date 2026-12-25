import { EditorState } from '@tiptap/pm/state'
import type { Decoration, DecorationSet } from '@tiptap/pm/view'
import { describe, expect, it } from 'vitest'
import { DocMarks, NO_MARKS, type Marks } from '@renderer/viewers/document/doc-plugins'
import { DocumentCodec } from '@renderer/viewers/document/markdown-doc'

const codec = new DocumentCodec()

/** Builds the `DocMarks` decoration set for `markdown` with `marks` applied via its ProseMirror plugin. */
function marksDecorations(
  markdown: string,
  focus: number,
  quote: string,
): {
  doc: ReturnType<typeof codec.schema.nodeFromJSON>
  set: DecorationSet
  cmarks: Decoration[]
} {
  const read = codec.read(markdown)
  const doc = codec.schema.nodeFromJSON(read.content)
  const plugins = DocMarks.config.addProseMirrorPlugins!.call({
    name: DocMarks.name,
    options: { onHeld: undefined },
    storage: {},
    editor: null as never,
    type: null as never,
    parent: undefined,
  })
  const plugin = plugins[0]!
  const marks: Marks = { ...NO_MARKS, focus, quote }
  const initial = EditorState.create({ doc, plugins: [plugin] })
  const next = initial.apply(initial.tr.setMeta(plugin.spec.key!, marks))
  const set = plugin.props.decorations!.call(plugin, next) as DecorationSet
  const cmarks = set
    .find()
    .filter(
      (d) =>
        (d.spec as { class?: string } | undefined)?.class === 'kd-cmark' ||
        (d as unknown as { type?: { attrs?: { class?: string } } }).type?.attrs?.class ===
          'kd-cmark',
    )
  return { doc, set, cmarks }
}

describe('DocMarks comment quote highlight around inline math', () => {
  it('highlights the exact words after an inline formula without shifting', () => {
    const md = '当规模扩大时，总回路数为 $(n-1)!/2$，因此时间复杂度呈阶乘级增长，很快不可行。'
    const { doc, cmarks } = marksDecorations(md, 0, '时间复杂度呈阶乘级增长')
    expect(cmarks).toHaveLength(1)
    expect(doc.textBetween(cmarks[0]!.from, cmarks[0]!.to)).toBe('时间复杂度呈阶乘级增长')
  })

  it('highlights a quote spanning across an inline formula', () => {
    const md = '总回路数为 $(n-1)!/2$，因此很快不可行。'
    const { doc, cmarks } = marksDecorations(md, 0, '为 $(n-1)!/2$，因此')
    expect(cmarks).toHaveLength(1)
    expect(doc.textBetween(cmarks[0]!.from, cmarks[0]!.to)).toBe('为 $(n-1)!/2$，因此')
  })

  it('expands to wrap the entire formula when the quote starts or ends inside it', () => {
    const md = '总回路数为 $(n-1)!/2$，因此很快不可行。'

    const startInside = marksDecorations(md, 0, 'n-1)!/2$，因此')
    expect(startInside.cmarks).toHaveLength(1)
    expect(
      startInside.doc.textBetween(startInside.cmarks[0]!.from, startInside.cmarks[0]!.to),
    ).toBe('$(n-1)!/2$，因此')

    const endInside = marksDecorations(md, 0, '总回路数为 $(n-1)!')
    expect(endInside.cmarks).toHaveLength(1)
    expect(endInside.doc.textBetween(endInside.cmarks[0]!.from, endInside.cmarks[0]!.to)).toBe(
      '总回路数为 $(n-1)!/2$',
    )

    const bothInside = marksDecorations(md, 0, '(n-1)!')
    expect(bothInside.cmarks).toHaveLength(1)
    expect(bothInside.doc.textBetween(bothInside.cmarks[0]!.from, bothInside.cmarks[0]!.to)).toBe(
      '$(n-1)!/2$',
    )
  })

  it('highlights accurately when a formula comes after the quote', () => {
    const md = '前缀说明，公式 $E = mc^2$ 在后面。'
    const { doc, cmarks } = marksDecorations(md, 0, '前缀说明')
    expect(cmarks).toHaveLength(1)
    expect(doc.textBetween(cmarks[0]!.from, cmarks[0]!.to)).toBe('前缀说明')
  })

  it('highlights accurately when a paragraph contains two inline formulas', () => {
    const md = '递归式 $T(n) = 4T(n/2) + n$ 与 $T(n) = 2T(n/2) + n/3$ 对应不同分支。'

    const middle = marksDecorations(md, 0, '与')
    expect(middle.cmarks).toHaveLength(1)
    expect(middle.doc.textBetween(middle.cmarks[0]!.from, middle.cmarks[0]!.to)).toBe('与')

    const tail = marksDecorations(md, 0, '对应不同分支')
    expect(tail.cmarks).toHaveLength(1)
    expect(tail.doc.textBetween(tail.cmarks[0]!.from, tail.cmarks[0]!.to)).toBe('对应不同分支')

    const acrossBoth = marksDecorations(md, 0, '$T(n) = 4T(n/2) + n$ 与 $T(n) = 2T(n/2) + n/3$')
    expect(acrossBoth.cmarks).toHaveLength(1)
    expect(acrossBoth.doc.textBetween(acrossBoth.cmarks[0]!.from, acrossBoth.cmarks[0]!.to)).toBe(
      '$T(n) = 4T(n/2) + n$ 与 $T(n) = 2T(n/2) + n/3$',
    )
  })

  it('falls back to text without formulas for legacy pre-#11401 quotes spanning formulas', () => {
    // Adjacent prose without spaces around the formula: old quote omitted `$...$` completely.
    const tight = '前面$x+y$后面说明'
    const tightHit = marksDecorations(tight, 0, '前面后面')
    expect(tightHit.cmarks).toHaveLength(1)
    expect(tightHit.doc.textBetween(tightHit.cmarks[0]!.from, tightHit.cmarks[0]!.to)).toBe(
      '前面$x+y$后面',
    )

    // Spaces around the formula: old `readSelection` collapsed `"前 "` + `""` + `" 后"` into `"前 后"`.
    const spaced = '前 $x+y$ 后面的字'
    const spacedHit = marksDecorations(spaced, 0, '前 后面')
    expect(spacedHit.cmarks).toHaveLength(1)
    expect(spacedHit.doc.textBetween(spacedHit.cmarks[0]!.from, spacedHit.cmarks[0]!.to)).toBe(
      '前 $x+y$ 后面',
    )

    // Legacy quote spanning two formulas with spaces around them.
    const two = '前 $a$ 中 $b$ 后'
    const twoHit = marksDecorations(two, 0, '前 中 后')
    expect(twoHit.cmarks).toHaveLength(1)
    expect(twoHit.doc.textBetween(twoHit.cmarks[0]!.from, twoHit.cmarks[0]!.to)).toBe(
      '前 $a$ 中 $b$ 后',
    )
  })

  it('keeps leafText scoped strictly to inlineMath ($) and blockMath ($$)', () => {
    const { nodes } = codec.schema
    expect(nodes.inlineMath?.spec.leafText).toBeTypeOf('function')
    expect(nodes.blockMath?.spec.leafText).toBeTypeOf('function')
    expect(nodes.text?.spec.leafText).toBeUndefined()
    expect(nodes.image?.spec.leafText).toBeUndefined()
    expect(nodes.hardBreak?.spec.leafText).toBeUndefined()
    expect(nodes.footnoteReference?.spec.leafText).toBeUndefined()
    expect(nodes.horizontalRule?.spec.leafText).toBeUndefined()

    const inlineDoc = codec.schema.nodeFromJSON(
      codec.read('值为 $(n-1)!/2$，见注[^1]。\n\n[^1]: 说明').content,
    )
    expect(inlineDoc.child(0).textContent).toBe('值为 $(n-1)!/2$，见注。')

    const blockDoc = codec.schema.nodeFromJSON(codec.read('$$\nE = mc^2\n$$').content)
    expect(blockDoc.child(0).textContent).toBe('$$E = mc^2$$')
    expect(blockDoc.textBetween(0, blockDoc.content.size)).toBe('$$E = mc^2$$')

    const multiBlockDoc = codec.schema.nodeFromJSON(codec.read('$$\na = 1\nb = 2\n$$').content)
    expect(multiBlockDoc.textBetween(0, multiBlockDoc.content.size)).toBe('$$\na = 1\nb = 2\n$$')

    // Highlight after a non-math leaf without leafText (`footnoteReference`) stays accurate.
    const { doc, cmarks } = marksDecorations('参考[^1]之后的文字。\n\n[^1]: 脚注', 0, '之后的文字')
    expect(cmarks).toHaveLength(1)
    expect(doc.textBetween(cmarks[0]!.from, cmarks[0]!.to)).toBe('之后的文字')
  })

  it('matches quotes whose whitespace was normalized by readSelection', () => {
    const md = '公式 $a  +  b$ 后面有多个   空格。'
    const { doc, cmarks } = marksDecorations(md, 0, '$a + b$ 后面有多个 空格')
    expect(cmarks).toHaveLength(1)
    expect(doc.textBetween(cmarks[0]!.from, cmarks[0]!.to)).toBe('$a  +  b$ 后面有多个   空格')
  })
})
