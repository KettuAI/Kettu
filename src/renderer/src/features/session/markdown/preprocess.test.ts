import { describe, expect, it } from 'vitest'
import { fenceInlineSvg } from './inline-svg'
import { fenceBracketMath } from './maths'
import { preprocessMarkdown, type PreprocessedMarkdown } from './preprocess'

function fullPreprocess(markdown: string, live: boolean): string {
  return fenceBracketMath(fenceInlineSvg(markdown, live), live)
}

function assertStreamingParity(document: string, step = 1): PreprocessedMarkdown | undefined {
  let state: PreprocessedMarkdown | undefined
  for (let end = 0; end <= document.length; end += step) {
    const prefix = document.slice(0, end)
    state = preprocessMarkdown(prefix, true, state)
    expect(state.output, `live parity failed at offset ${end}`).toBe(fullPreprocess(prefix, true))
  }
  if (state?.markdown !== document) {
    state = preprocessMarkdown(document, true, state)
    expect(state.output).toBe(fullPreprocess(document, true))
  }
  // Verify transition from live=true to live=false preserves exact parity.
  const settled = preprocessMarkdown(document, false, state)
  expect(settled.output).toBe(fullPreprocess(document, false))
  return settled
}

describe('incremental markdown preprocessing', () => {
  it('matches full-string processing character-by-character across inline SVGs and bracket math', () => {
    const doc = [
      'Intro paragraph before any special blocks.',
      '',
      '<svg width="10" height="10">',
      '  <svg><circle cx="5" cy="5" r="4" /></svg>',
      '</svg> trailing text',
      '',
      'Math block:',
      '\\[',
      'f(x) = \\sum_{k=0}^{n} a_k',
      '\\]',
      '',
      'Inline bracket math on one line:',
      '\\[ x^2 + 1 \\] followed by prose',
      '',
      'Single-line display bracket math:',
      '\\[ a + b \\]',
      '',
      '> \\[',
      '> y = mx + b',
      '> \\]',
      '',
      '1. List item:',
      '   \\[',
      '   z = 1',
      '   \\]',
      '',
      'Plain text after list.',
      '',
      '    \\[',
      '    indented_code_block()',
      '    \\]',
      '',
      '```html',
      '<svg><rect /></svg>',
      '\\[',
      'not_math',
      '\\]',
      '```',
      '',
      '~~~tex',
      '\\[',
      'also_code',
      '\\]',
      '~~~',
      '',
      '<svg viewBox="0 0 2 2"><text>```backticks```</text></svg>',
      '',
      'Final paragraph.',
    ].join('\n')

    const final = assertStreamingParity(doc, 1)
    expect(final?.svg.active).toBe(true)
    expect(final?.math.active).toBe(true)
    expect(final?.svg.settledInput.length).toBeGreaterThan(doc.length - 30)
    expect(final?.math.settledInput.length).toBeGreaterThan(doc.length - 30)
  })

  it('handles unclosed SVG and unclosed bracket math across live streaming and completion', () => {
    assertStreamingParity('Before\n<svg width="20">\n<rect width="10" />\nstill streaming', 1)
    assertStreamingParity('Before\n\\[\nx + y\nstill open', 1)
    assertStreamingParity('Line 1\r\n\\[\r\na + b\r\n\\]\r\nLine 2\r\n', 1)
    assertStreamingParity('Text\n\\[\na\n\\] not a block because of trailing text', 1)
  })

  it('catches `<svg>` and `\\[` split across chunk boundaries after plain-text fast path', () => {
    // `<sv` then `g>` split right across the boundary.
    let state = preprocessMarkdown('Plain intro\n<sv', true)
    expect(state.svg.active).toBe(false)
    state = preprocessMarkdown('Plain intro\n<svg><circle/></svg>\nDone\n', true, state)
    expect(state.svg.active).toBe(true)
    expect(state.output).toBe(fullPreprocess('Plain intro\n<svg><circle/></svg>\nDone\n', true))

    // `\` then `[` split right across the boundary.
    let mathState = preprocessMarkdown('Plain intro\n\\', true)
    expect(mathState.math.active).toBe(false)
    mathState = preprocessMarkdown('Plain intro\n\\[\nx^2\n\\]\n', true, mathState)
    expect(mathState.math.active).toBe(true)
    expect(mathState.output).toBe(fullPreprocess('Plain intro\n\\[\nx^2\n\\]\n', true))
  })

  it('advances settled prefixes so long trailing prose does not re-scan earlier blocks', () => {
    const prefix = '<svg><rect /></svg>\n\\[\nx^2\n\\]\n'
    let state = preprocessMarkdown(prefix, true)
    const initialSvgSettled = state.svg.settledInput.length
    const initialMathSettled = state.math.settledInput.length
    expect(initialSvgSettled).toBe(prefix.length)
    expect(initialMathSettled).toBeGreaterThan(0)

    let text = prefix
    for (let i = 0; i < 20; i++) {
      text += `Paragraph line ${i} with ordinary prose.\n`
      state = preprocessMarkdown(text, true, state)
      expect(state.output).toBe(fullPreprocess(text, true))
    }
    expect(state.svg.settledInput.length).toBe(text.length)
    expect(state.math.settledInput.length).toBe(state.svg.output.length)
  })

  it('falls back cleanly when markdown is edited non-monotonically', () => {
    const first = preprocessMarkdown('A\n\\[\nx\n\\]\nB\n', true)
    const edited = preprocessMarkdown('Edited\n<svg><path/></svg>\n', false, first)
    expect(edited.output).toBe(fullPreprocess('Edited\n<svg><path/></svg>\n', false))
  })

  it('does not let leading multi-backtick inline code swallow subsequent SVGs or bracket math', () => {
    const svg = '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>'
    const doc = ['```inline code```', '', svg, '', '\\[', 'x^2', '\\]', ''].join('\n')
    const expected = [
      '```inline code```',
      '',
      '```svg',
      svg,
      '```',
      '',
      '$$',
      'x^2',
      '$$',
      '',
    ].join('\n')

    expect(fullPreprocess(doc, false)).toBe(expected)

    const settled = assertStreamingParity(doc, 1)
    expect(settled?.output).toBe(expected)
    expect(settled?.svg.fence).toBeNull()
    expect(settled?.math.fence).toBeNull()

    // Also verify when incremental scanners are already active before the inline code line arrives.
    const activeDoc = [
      '<svg><rect/></svg>',
      '',
      '\\[',
      'a',
      '\\]',
      '',
      '````inline ```code````',
      '',
      svg,
      '',
      '\\[',
      'b',
      '\\]',
      '',
    ].join('\n')

    const activeSettled = assertStreamingParity(activeDoc, 1)
    expect(activeSettled?.svg.fence).toBeNull()
    expect(activeSettled?.math.fence).toBeNull()
    expect(activeSettled?.output).toContain(`\`\`\`svg\n${svg}\n\`\`\`\n`)
    expect(activeSettled?.output).toContain('$$\nb\n$$\n')
  })

  it('keeps tilde fences whose info strings contain backticks protected across streaming', () => {
    const doc = [
      '~~~ ```info```',
      '<svg><circle/></svg>',
      '\\[',
      'not_math',
      '\\]',
      '~~~',
      '',
      '<svg><rect/></svg>',
      '',
      '\\[',
      'x^2',
      '\\]',
      '',
    ].join('\n')

    const expected = [
      '~~~ ```info```',
      '<svg><circle/></svg>',
      '\\[',
      'not_math',
      '\\]',
      '~~~',
      '',
      '```svg',
      '<svg><rect/></svg>',
      '```',
      '',
      '$$',
      'x^2',
      '$$',
      '',
    ].join('\n')

    const settled = assertStreamingParity(doc, 1)
    expect(settled?.output).toBe(expected)
    expect(settled?.svg.fence).toBeNull()
    expect(settled?.math.fence).toBeNull()
  })
})
