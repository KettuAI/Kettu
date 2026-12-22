import { describe, expect, it } from 'vitest'
import { preprocessMarkdown } from '../renderer/src/features/session/markdown/preprocess'
import { validateDisplayTex } from '../renderer/src/features/session/markdown/tex-validate'
import { MAX_HIGHLIGHT_CHARS, MAX_HIGHLIGHT_LINES } from './code-highlight-limit'
import { fenceBareJson } from './markdown-bare-json'
import { fenceBareMath, fenceBareMathIncremental, isBareMathParagraph } from './markdown-bare-tex'

describe('bare TeX block formula detection (positive cases)', () => {
  it('wraps the canonical issue #7351 standalone bare TeX paragraph', () => {
    const input = 'Here is the result:\n\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n\nNext paragraph.'
    const output = fenceBareMath(input, false, validateDisplayTex)
    expect(output).toBe(
      'Here is the result:\n\n$$\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n$$\n\nNext paragraph.',
    )
  })

  it('wraps a standalone bare TeX paragraph at document start and end', () => {
    const formula = 'a = \\frac{b}{c},\\qquad d = \\sqrt{e}'
    expect(fenceBareMath(formula, false, validateDisplayTex)).toBe(`$$\n${formula}\n$$`)
  })

  it('wraps multi-line bare equation, aligned, cases, and matrix environments', () => {
    const cases = [
      [
        '\\begin{aligned}',
        '  a &= \\frac{b}{c} \\\\[4pt]',
        '  d &= \\sqrt{e}',
        '\\end{aligned}',
      ].join('\n'),
      ['\\begin{equation}', 'E = mc^2', '\\end{equation}'].join('\n'),
      ['\\begin{pmatrix}', '1 & 0 \\\\', '0 & 1', '\\end{pmatrix}'].join('\n'),
      [
        'f(x) = \\begin{cases}',
        'x^2, & \\text{if } x \\ge 0 \\\\',
        '-x, & \\text{otherwise}',
        '\\end{cases}',
      ].join('\n'),
      [
        '\\begin{align*}',
        'x_1 &= \\alpha + \\beta \\\\',
        'x_2 &= \\gamma - \\delta',
        '\\end{align*}',
      ].join('\n'),
    ]

    for (const block of cases) {
      expect(fenceBareMath(block, false, validateDisplayTex)).toBe(`$$\n${block}\n$$`)
    }
  })

  it('wraps integrals, summations, products, and limits with equality or bounds', () => {
    const formulas = [
      '\\int_{0}^{\\infty} e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}',
      '\\sum_{n=1}^{\\infty} \\frac{1}{n^2} = \\frac{\\pi^2}{6}',
      '\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1',
      '\\prod_{k=1}^{n} (1 + x_k) \\ge 1 + \\sum_{k=1}^{n} x_k',
    ]

    for (const formula of formulas) {
      expect(fenceBareMath(formula, false, validateDisplayTex)).toBe(`$$\n${formula}\n$$`)
    }
  })

  it('wraps Greek, operator, calculus, probability, and text-labeled equations', () => {
    const formulas = [
      '\\nabla \\cdot \\mathbf{E} = \\frac{\\rho}{\\varepsilon_0}',
      '\\alpha + \\beta \\leq \\gamma \\cdot \\delta',
      '\\theta^* = \\arg\\min_{\\theta \\in \\mathbb{R}^d} \\mathcal{L}(\\theta)',
      'P(A \\mid B) = \\frac{P(B \\mid A) P(A)}{P(B)}',
      '\\frac{\\partial u}{\\partial t} = \\alpha \\nabla^2 u',
      'e^{i\\pi} + 1 = 0',
      'V_{out} = \\frac{R_2}{R_1 + R_2} V_{in}',
      '\\text{MSE} = \\frac{1}{n} \\sum_{i=1}^{n} (y_i - \\hat{y}_i)^2',
      '\\text{\u51c6\u786e\u7387} = \\frac{\\text{TP} + \\text{TN}}{\\text{TP} + \\text{TN} + \\text{FP} + \\text{FN}}',
      'f:\\mathbb{R}\\to\\mathbb{R}, \\quad f(x) = \\sqrt{x^2 + 1}',
    ]

    for (const formula of formulas) {
      expect(fenceBareMath(formula, false, validateDisplayTex)).toBe(`$$\n${formula}\n$$`)
    }
  })

  it('preserves CRLF line endings and allows 1-3 spaces of paragraph indentation', () => {
    const input = 'Intro\r\n\r\n  a = \\frac{b}{c},\\qquad d = \\sqrt{e}\r\n\r\nOutro'
    const output = fenceBareMath(input, false, validateDisplayTex)
    expect(output).toBe(
      'Intro\r\n\r\n$$\n  a = \\frac{b}{c},\\qquad d = \\sqrt{e}\n$$\r\n\r\nOutro',
    )
  })
})

describe('bare TeX negative cases (must remain untouched raw text)', () => {
  it('preserves already-delimited $, $$, \\(...\\), and \\[...\\] formulas unchanged', () => {
    const inputs = [
      '$a = \\frac{b}{c}$',
      '$$a = \\frac{b}{c}$$',
      '$$\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n$$',
      '$$\na = \\frac{b}{c}\n\nd = \\sqrt{e}\n$$',
      '\\(a = \\frac{b}{c}\\)',
      '\\[a = \\frac{b}{c}\\]',
      '$a = \\frac{b}{c}$ and d = \\sqrt{e}',
    ]

    for (const input of inputs) {
      expect(fenceBareMath(input, false, validateDisplayTex)).toBe(input)
    }
  })

  it('skips fenced code blocks, indented code blocks, and inline code spans', () => {
    const inputs = [
      '```tex\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n```',
      '```\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n```',
      '~~~latex\n\\begin{aligned}\na &= \\frac{b}{c}\n\\end{aligned}\n~~~',
      '    a = \\frac{b}{c},\\qquad d = \\sqrt{e}',
      '\ta = \\frac{b}{c},\\qquad d = \\sqrt{e}',
      '`a = \\frac{b}{c},\\qquad d = \\sqrt{e}`',
      'Use `\\frac{a}{b}` or \\frac in LaTeX tutorials',
    ]

    for (const input of inputs) {
      expect(fenceBareMath(input, false, validateDisplayTex)).toBe(input)
    }
  })

  it('skips Windows drive paths and UNC paths', () => {
    const inputs = [
      'C:\\Users\\name\\frac_test',
      'C:\\Users\\alice\\Documents\\sum_2026 = 10',
      'D:\\dev\\alpha\\beta = \\gamma',
      '\\\\server\\share\\file',
      '\\\\fileserver\\math\\frac_1 = 2',
      'c:\\temp\\frac = \\sqrt{2}',
    ]

    for (const input of inputs) {
      expect(fenceBareMath(input, false, validateDisplayTex)).toBe(input)
    }
  })

  it('skips prose sentences mentioning LaTeX commands in English or CJK', () => {
    const inputs = [
      'Use \\frac{a}{b} or \\frac in LaTeX tutorials',
      'Use \\frac{a}{b} or \\sqrt{x} in LaTeX tutorials.',
      'In LaTeX, \\frac{a}{b} = c renders a fraction.',
      'For example, \\sum_{i=1}^n x_i = 0 represents the sum.',
      'Note: \\frac{1}{2} + \\frac{1}{2} = 1 is a simple identity.',
      'a = \\frac{b}{c} where c \\neq 0',
      '\u516c\u5f0f a = \\frac{b}{c} \u8868\u793a\u6bd4\u503c\u3002',
      'a = \\frac{b}{c}\uff0c\u5176\u4e2d c \\neq 0',
      'Here \\alpha = 0.05 and \\beta = 0.2.',
      'What is \\frac{1}{2} + \\frac{1}{3}?',
    ]

    for (const input of inputs) {
      expect(fenceBareMath(input, false, validateDisplayTex)).toBe(input)
    }
  })

  it('skips LaTeX document preambles, non-math environments, and untrusted commands', () => {
    const inputs = [
      '\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\na = \\frac{b}{c}\n\\end{document}',
      '\\begin{itemize}\n\\item a = \\frac{b}{c}\n\\end{itemize}',
      '\\newcommand{\\R}{\\mathbb{R}}',
      '\\href{https://example.com}{\\frac{a}{b}} = 1',
      '\\includegraphics{plot.png}',
      '\\htmlClass{x}{\\frac{a}{b}} = 1',
    ]

    for (const input of inputs) {
      expect(fenceBareMath(input, false, validateDisplayTex)).toBe(input)
    }
  })

  it('falls back silently to original text on invalid, unbalanced, or truncated TeX', () => {
    const invalidInputs = [
      'a = \\frac{b}{c',
      'a = \\frac{b}',
      '\\begin{aligned}\na &= \\frac{b}{c}',
      '\\begin{aligned}\na &= \\frac{b}{c}\n\\end{equation}',
      'a = \\frac{b}{c} + \\notarealcommand{d}',
      '\\left( a + \\frac{b}{c}',
      '\\frac{1}{2} + \\frac{1}{3} = \\frac{5}{6',
    ]

    for (const input of invalidInputs) {
      expect(fenceBareMath(input, false, validateDisplayTex)).toBe(input)
    }
  })

  it('never triggers on single backslashes, lone commands, code, JSON, URLs, or Markdown blocks', () => {
    const inputs = [
      'a \\ b',
      'a \\ b = c',
      '\\alpha',
      'x = \\alpha',
      'a = b + c',
      'foo_bar = \\alpha',
      'totalCount = \\alpha + \\beta',
      'const x = \\frac{1}{2}',
      '{"formula": "a = \\\\frac{b}{c}"}',
      'https://example.com/?a=\\frac{b}{c}',
      '# a = \\frac{b}{c},\\qquad d = \\sqrt{e}',
      '> a = \\frac{b}{c},\\qquad d = \\sqrt{e}',
      '- a = \\frac{b}{c},\\qquad d = \\sqrt{e}',
      '1. a = \\frac{b}{c},\\qquad d = \\sqrt{e}',
      '- item 1\n\n  a = \\frac{b}{c},\\qquad d = \\sqrt{e}',
      '| Formula | Value |\n| --- | --- |\n| \\frac{a}{b} = c | 1 |',
      '<div>a = \\frac{b}{c},\\qquad d = \\sqrt{e}</div>',
      '<!--\n\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n\n-->',
      '<pre>\n\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n\n</pre>',
      'Intro line without blank line\na = \\frac{b}{c},\\qquad d = \\sqrt{e}',
      'a = \\frac{b}{c},\\qquad d = \\sqrt{e}\n```js\nconst x = 1\n```',
      'a = \\frac{b}{c}\n---',
    ]

    for (const input of inputs) {
      expect(fenceBareMath(input, false, validateDisplayTex)).toBe(input)
    }
  })

  it('rejects text-only commands without mathematical signals', () => {
    expect(isBareMathParagraph('\\text{Hello} = \\text{World}')).toBe(false)
    expect(isBareMathParagraph('\\text{Hello world}')).toBe(false)
  })
})

describe('streaming safety, fail-closed validation, and pipeline integration', () => {
  it('stays fail-closed when no validator is loaded yet and signals needsValidator', () => {
    const md = 'Intro\n\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n\nOutro'
    const withoutValidator = fenceBareMathIncremental(md, false)
    expect(withoutValidator.output).toBe(md)
    expect(withoutValidator.needsValidator).toBe(true)

    const withValidator = fenceBareMathIncremental(
      md,
      false,
      withoutValidator,
      true,
      validateDisplayTex,
    )
    expect(withValidator.needsValidator).toBe(false)
    expect(withValidator.output).toBe(
      'Intro\n\n$$\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n$$\n\nOutro',
    )
  })

  it('never wraps an unclosed trailing paragraph while streaming until a blank line or completion', () => {
    const p1 = 'Intro\n\na = \\frac{b}{c'
    const s1 = fenceBareMathIncremental(p1, true, undefined, false, validateDisplayTex)
    expect(s1.output).toBe(p1)

    const p2 = 'Intro\n\na = \\frac{b}{c},\\qquad d = \\sqrt{e}'
    const s2 = fenceBareMathIncremental(p2, true, s1, true, validateDisplayTex)
    expect(s2.output).toBe(p2)

    // Trailing spaces without a newline do not close a blank line yet.
    const p2Spaces = p2 + '\n   '
    const s2Spaces = fenceBareMathIncremental(p2Spaces, true, s2, true, validateDisplayTex)
    expect(s2Spaces.output).toBe(p2Spaces)

    // Once a complete blank line arrives during streaming, the paragraph converts and settles.
    const p3 = p2 + '\n\nNext '
    const s3 = fenceBareMathIncremental(p3, true, s2, true, validateDisplayTex)
    expect(s3.output).toBe('Intro\n\n$$\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n$$\n\nNext ')
    expect(s3.settledOutput).toContain('$$\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n$$')

    // If a trailing bare TeX paragraph has no blank line, it converts cleanly once streaming finishes.
    const finalOnly = fenceBareMathIncremental(p2, false, s2, true, validateDisplayTex)
    expect(finalOnly.output).toBe('Intro\n\n$$\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n$$')
  })

  it('handles untrusted mid-text rewrites without serving stale settled prefixes', () => {
    const base = 'Paragraph 1\n\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n\nParagraph 2\n'
    const m0 = fenceBareMathIncremental(base, true, undefined, false, validateDisplayTex)
    expect(m0.output).toContain('$$\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n$$')

    const rewritten = base.replace('Paragraph 1', 'UPDATED_1') + 'more\n'
    const m1 = fenceBareMathIncremental(rewritten, true, m0, false, validateDisplayTex)
    expect(m1.output).toContain('UPDATED_1')
    expect(m1.output).not.toContain('Paragraph 1')
    expect(m1.output).toContain('$$\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n$$')
  })

  it('integrates cleanly in preprocessMarkdown alongside inline SVG and \\[...\\] blocks without mutating input', () => {
    const raw = [
      '<svg width="10" height="10"></svg>',
      '',
      '\\[',
      'x^2 + y^2 = z^2',
      '\\]',
      '',
      'a = \\frac{b}{c},\\qquad d = \\sqrt{e}',
      '',
      'C:\\Users\\name\\frac_test',
    ].join('\n')
    const snapshot = raw

    const result = preprocessMarkdown(raw, false, undefined, false, validateDisplayTex)
    expect(raw).toBe(snapshot)
    expect(result.output).toContain('```svg\n<svg width="10" height="10"></svg>\n```')
    expect(result.output).toContain('$$\nx^2 + y^2 = z^2\n$$')
    expect(result.output).toContain('$$\na = \\frac{b}{c},\\qquad d = \\sqrt{e}\n$$')
    expect(result.output).toContain('\nC:\\Users\\name\\frac_test')
    expect(result.output).not.toContain('$$\nC:\\Users\\name\\frac_test')
  })

  it('fails closed if the validator throws unexpectedly', () => {
    const input = 'a = \\frac{b}{c},\\qquad d = \\sqrt{e}'
    const throwingValidator = () => {
      throw new Error('boom')
    }
    expect(fenceBareMath(input, false, throwingValidator)).toBe(input)
  })
})

describe('bare JSON replies', () => {
  const block = (json: string): string => `\`\`\`json\n${json}\n\`\`\``

  it('fences an object or an array over several lines, exactly as it was sent', () => {
    const cases = [
      '{\n  "ok": true\n}',
      '[\n  {\n    "refs": [["a", 1]]\n  }\n]',
      // Numbers past what a double holds, a trailing zero, key order, a repeated key and escapes.
      '{\n  "z": 12345678901234567890,\n  "a": 1.50,\n  "a": 1e2,\n  "u": "\\u4e2d"\n}',
      '{\n  "md": "*a* _b_ ~~c~~ <tag> a|b [d](https://example.com) $x$ ```js"\n}',
      '{\r\n  "ok": true\r\n}',
      '{"a": 1,\n"b": 2}',
    ]
    for (const json of cases) expect(fenceBareJson(json)).toBe(block(json))
    expect(fenceBareJson('\n \n  [\n    1\n  ]\n\n')).toBe(block('  [\n    1\n  ]'))
  })

  it('leaves the fenced JSON alone in the other steps', () => {
    const fenced = fenceBareJson(
      '{\n  "a": "<svg></svg>",\n  "b": "\\\\[ x \\\\]",\n  "c": "| $a|b$ | \\\\frac{a}{b} |"\n}',
    )!
    expect(preprocessMarkdown(fenced, false, undefined, false, validateDisplayTex).output).toBe(
      fenced,
    )
  })

  it('leaves everything else as it is', () => {
    const cases = [
      '',
      'Plain text',
      '[1]',
      '{"ok": true}',
      '\n{"ok": true}\n',
      '"one\ntwo"',
      '12\n',
      'null\n',
      'Here it is:\n{\n  "ok": true\n}',
      '{\n  "ok": true\n}\nDone.',
      '{\n  "ok": true,\n}',
      '{\n  // note\n  "ok": true\n}',
      '{\n  "ok": true\n',
      '{"a": 1}\n{"a": 2}',
      '```json\n{\n  "ok": true\n}\n```',
      '[link]\n[other]',
    ]
    for (const text of cases) expect(fenceBareJson(text), text).toBeNull()
  })

  it('stops at the limit past which a code block is not highlighted', () => {
    const lines = (count: number): string => `[\n${'1,\n'.repeat(count - 3)}1\n]`
    expect(fenceBareJson(lines(MAX_HIGHLIGHT_LINES))).not.toBeNull()
    expect(fenceBareJson(lines(MAX_HIGHLIGHT_LINES + 1))).toBeNull()
    const chars = (count: number): string => `[\n"${'a'.repeat(count - 6)}"\n]`
    expect(chars(MAX_HIGHLIGHT_CHARS)).toHaveLength(MAX_HIGHLIGHT_CHARS)
    expect(fenceBareJson(chars(MAX_HIGHLIGHT_CHARS))).not.toBeNull()
    expect(fenceBareJson(chars(MAX_HIGHLIGHT_CHARS + 1))).toBeNull()
  })
})
