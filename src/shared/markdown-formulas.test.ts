import { defineLanguageFacet, ensureSyntaxTree, Language } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { GFM, parser } from '@lezer/markdown'
import { createRequire } from 'node:module'
import remarkMath from 'remark-math'
import { defaultRemarkPlugins } from 'streamdown'
import { describe, expect, it } from 'vitest'
import { FormulaParser, outsideFormulas } from '../renderer/src/features/session/composer/formulas'
import { fenceBracketMath, replyMath } from '../renderer/src/features/session/markdown/maths'
import { preprocessMarkdown } from '../renderer/src/features/session/markdown/preprocess'
import { findFormulas } from './markdown-formulas'

interface MdastNode {
  type: string
  value?: string
  lang?: string
  children?: MdastNode[]
}

interface UnifiedProcessor {
  use(plugin: unknown, ...args: unknown[]): UnifiedProcessor
  parse(input: string): MdastNode
}

const requireFromStreamdown = createRequire(import.meta.resolve('streamdown'))
const { unified } = requireFromStreamdown('unified') as { unified(): UnifiedProcessor }
const remarkParse = requireFromStreamdown('remark-parse') as { default?: unknown }
const processor = unified()
  .use(remarkParse.default ?? remarkParse)
  .use(Object.values(defaultRemarkPlugins))
  .use(remarkMath, { singleDollarTextMath: false })
  .use(replyMath)

/** What each formula of a reply with this text holds. */
function inReply(text: string): string[] {
  const found: string[] = []
  const visit = (node: MdastNode): void => {
    if (
      /^(?:math|inlineMath)$/.test(node.type) ||
      (node.type === 'code' && node.lang === 'math' && node.value!.trim() !== '')
    )
      found.push(node.value!.trim())
    node.children?.forEach(visit)
  }
  visit(processor.parse(preprocessMarkdown(text, false).output))
  return found
}

const held = (text: string): string[] =>
  findFormulas(text).map(({ from, to, code }) => {
    const source = text.slice(from, to)
    if (code) return source.split('\n').slice(1, -1).join('\n')
    const size = source[0] === '\\' ? 2 : /^\$+/.exec(source)![0].length
    return source.slice(size, -size).trim()
  })

const language = (read: 'formulas' | 'plain') => {
  const markdown = parser.configure([GFM])
  return new Language(
    defineLanguageFacet(),
    read === 'formulas' ? new FormulaParser(markdown) : markdown,
    [],
    'markdown',
  ).extension
}

describe('findFormulas', () => {
  it.each([
    'Let $a_1 + b_2$ be $x * y * z$.',
    '$$a_{ij} = b_{kl}$$ and \\(a_1 b_1\\) and \\[c * d\\]',
    '$a\nb$ over two lines',
    'before\n$$\na_1\n\n- b_1\n$$\nafter $c$',
    '\\[\na_1\n+ b_1\n\\]',
    '- item $a$\n- $$\n  b\n  $$\n- c',
    '```math\na_1 $b$\n```\n$c$',
    '# $a$\n$b$',
    '\\$a$ b$ and \\$$c$',
    '$a \\$ b$',
    '`$a$` and ``x ` $b$`` and $c$',
    '```sh\necho $a$\n```\n\n    $b$\n\n$c$',
    '$$$a $$ b$$$ $$c$ d$$',
  ])('finds what a reply shows as a formula in %j', (text) => {
    expect(held(text)).toEqual(inReply(text))
    expect(held(text).length).toBeGreaterThan(0)
  })

  it.each([
    'It costs $5 to $10, or $20.',
    '买杯咖啡花 $5 和 $10 就够了',
    'echo $HOME and $PATH, then $VAR',
    'Shell 变量：$HOME、$PATH、$USER、${KUBECONFIG}',
    '路径 $HOME/$USER 和 $PATH:$GOPATH，列表 $HOME,$PATH;$USER，拼接 $HOME$PATH',
    '$a$5 or $ b$',
    '- $a\n- b$',
    '$a\n\nb$',
    '\\(a and \\[b',
    '`$a` $b `c$`',
    '$$ $$',
    '\\( \\)',
    '\\[ \\]',
    '$$$$',
    '$$\n$$',
    '$$\n   \n$$',
    '\\[\n\\]',
    '\\[\n   \n\\]',
    '```math\n```',
    '```math\n   \n```',
  ])('leaves %j as text, as a reply does', (text) => {
    expect(findFormulas(text)).toEqual([])
    expect(inReply(text)).toEqual([])
  })

  it('does not let empty $$ $$ swallow prose before a later formula', () => {
    const text = '空公式 $$ $$、空括号 \\( \\)、四个美元 $$$$、正常公式 $$x+y$$ 结束'
    expect(findFormulas(text)).toHaveLength(1)
    expect(held(text)).toEqual(['x+y'])
    expect(inReply(text)).toEqual(['x+y'])
  })

  it('takes no unclosed block for a formula', () => {
    expect(findFormulas('$$\na_1\n\n*b*')).toEqual([])
    expect(inReply('$$\na_1\n\n*b*')).toEqual([])
    expect(inReply('before\n\n$$\n\\frac{a}{b')).toEqual([])
    expect(inReply('before\n$$\n\\frac{a}{b')).toEqual([])
    expect(findFormulas('```math\na_1')).toEqual([])
    // Unclosed \[ stays verbatim while streaming instead of opening a half-typed $$ block.
    expect(fenceBracketMath('before\n\\[\n\\frac{a}{b', true)).toBe('before\n\\[\n\\frac{a}{b')
    expect(fenceBracketMath('\\[\n   \n\\]', false)).toBe('\\[\n   \n\\]')
  })

  it('reads a long text without an end to its formulas in one pass', { timeout: 20_000 }, () => {
    const signs = ['\\(', '\\[\n', '$a ', '$$x ', '$$ x\n', '> $$ x\n', '- $$\n', '`$', '- ', '>']
    const started = performance.now()
    for (const sign of signs) findFormulas(`${sign.repeat(100_000)} $a$`)
    // Read again from each sign, one of these alone takes minutes.
    expect(performance.now() - started).toBeLessThan(10_000)
  })
})

describe('the text of the message box', () => {
  const tree = (state: EditorState) => ensureSyntaxTree(state, state.doc.length, 5000)!.toString()

  it('pairs no mark in a formula, and the marks around it as before', () => {
    const extensions = language('formulas')
    const parsed = (doc: string) => tree(EditorState.create({ doc, extensions }))
    expect(parsed('$a_1 + b_2$ $x * y * z$ \\(a*b*c\\)')).not.toContain('Emphasis')
    expect(parsed('*see $a*b$ here*')).toBe(
      'Document(Paragraph(Emphasis(EmphasisMark,EmphasisMark)))',
    )
    expect(parsed('$5 *or* $10')).toContain('Emphasis')
  })

  it('parses what is typed as it parses the whole text', () => {
    const extensions = language('formulas')
    const text = 'One *a* $b_1 c_1$\n\n> \\[\n> d*e*f\n> \\]\n\n$$\n# g\n$$\n\n*h* $i*j*$ `$`'
    let state = EditorState.create({ doc: '*k* l$\n\nm *n*', extensions })
    for (const [index, insert] of [...text].entries()) {
      state = state.update({ changes: { from: index, insert } }).state
      expect(tree(state)).toBe(tree(EditorState.create({ doc: state.doc, extensions })))
    }
    while (state.doc.length > 0) {
      state = state.update({ changes: { from: 0, to: 1 } }).state
      expect(tree(state)).toBe(tree(EditorState.create({ doc: state.doc, extensions })))
    }
  })

  it('keeps the chips outside its formulas only', () => {
    const text = '#1 $#2 @a$ #3'
    const chips = ['#1', '#2', '@a', '#3'].map((label) => ({ label, from: text.indexOf(label) }))
    expect(outsideFormulas(chips, text).map((chip) => chip.label)).toEqual(['#1', '#3'])
  })
})
