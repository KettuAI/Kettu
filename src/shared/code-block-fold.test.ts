import { describe, expect, it } from 'vitest'
import {
  FOLD_OVER,
  FOLDED_LINES,
  foldLines,
  inspectCodeLines,
  nextCodeBlockFoldOverride,
  resolveCodeBlockFold,
} from './code-block-fold'

function makeLines(count: number, trailingNewline = true): string {
  const body = Array.from({ length: count }, (_, i) => `const line${i + 1} = ${i + 1}`).join('\n')
  return trailingNewline ? `${body}\n` : body
}

describe('code-block-fold', () => {
  it('auto-collapses finished code blocks longer than 20 lines when defaultExpand is false', () => {
    const code = makeLines(30)
    const state = resolveCodeBlockFold({
      code,
      defaultExpand: false,
      foldedOverride: null,
      isIncomplete: false,
    })

    expect(state.lineCount).toBe(30)
    expect(state.foldable).toBe(true)
    expect(state.folded).toBe(true)
    expect(state.hidden).toBe(30 - FOLDED_LINES)
    expect(state.shown.split('\n')).toEqual(
      Array.from({ length: FOLDED_LINES }, (_, i) => `const line${i + 1} = ${i + 1}`),
    )
  })

  it('enforces the exact 20-line threshold with and without trailing newlines', () => {
    for (const trailing of [true, false]) {
      const atLimit = resolveCodeBlockFold({
        code: makeLines(FOLD_OVER, trailing),
        defaultExpand: false,
        foldedOverride: null,
        isIncomplete: false,
      })
      expect(atLimit.lineCount).toBe(FOLD_OVER)
      expect(atLimit.foldable).toBe(false)
      expect(atLimit.folded).toBe(false)
      expect(atLimit.hidden).toBe(0)
      expect(atLimit.shown).toBe(makeLines(FOLD_OVER, trailing))

      const overLimit = resolveCodeBlockFold({
        code: makeLines(FOLD_OVER + 1, trailing),
        defaultExpand: false,
        foldedOverride: null,
        isIncomplete: false,
      })
      expect(overLimit.lineCount).toBe(FOLD_OVER + 1)
      expect(overLimit.foldable).toBe(true)
      expect(overLimit.folded).toBe(true)
      expect(overLimit.hidden).toBe(FOLD_OVER + 1 - FOLDED_LINES)
      expect(overLimit.shown.split('\n')).toHaveLength(FOLDED_LINES)
    }
  })

  it('stays expanded while streaming an incomplete fence, then collapses once the fence closes when defaultExpand is false', () => {
    const code = makeLines(30)

    const streaming = resolveCodeBlockFold({
      code,
      defaultExpand: false,
      foldedOverride: null,
      isIncomplete: true,
    })
    expect(streaming.lineCount).toBe(30)
    expect(streaming.foldable).toBe(false)
    expect(streaming.folded).toBe(false)
    expect(streaming.hidden).toBe(0)
    expect(streaming.shown).toBe(code)

    const finished = resolveCodeBlockFold({
      code,
      defaultExpand: false,
      foldedOverride: null,
      isIncomplete: false,
    })
    expect(finished.foldable).toBe(true)
    expect(finished.folded).toBe(true)
    expect(finished.hidden).toBe(23)
    expect(finished.shown.split('\n')).toHaveLength(FOLDED_LINES)
  })

  it('expands >20-line blocks when defaultExpand is toggled on and re-collapses them when toggled off', () => {
    const code = makeLines(25)

    const collapsed = resolveCodeBlockFold({
      code,
      defaultExpand: false,
      foldedOverride: null,
      isIncomplete: false,
    })
    expect(collapsed.folded).toBe(true)
    expect(collapsed.shown.split('\n')).toHaveLength(FOLDED_LINES)
    expect(collapsed.hidden).toBe(18)

    const expanded = resolveCodeBlockFold({
      code,
      defaultExpand: true,
      foldedOverride: null,
      isIncomplete: false,
    })
    expect(expanded.foldable).toBe(true)
    expect(expanded.folded).toBe(false)
    expect(expanded.shown).toBe(code)
    expect(expanded.hidden).toBe(0)

    const reCollapsed = resolveCodeBlockFold({
      code,
      defaultExpand: false,
      foldedOverride: null,
      isIncomplete: false,
    })
    expect(reCollapsed.folded).toBe(true)
    expect(reCollapsed.shown.split('\n')).toHaveLength(FOLDED_LINES)
    expect(reCollapsed.hidden).toBe(18)
  })

  it('preserves explicit per-block toggles across setting changes and clears the override when returning to default', () => {
    const code = makeLines(28)

    // With defaultExpand = false, manually expanding creates an override that survives setting flips.
    let override = nextCodeBlockFoldOverride(true, false)
    expect(override).toBe(false)

    expect(
      resolveCodeBlockFold({
        code,
        defaultExpand: true,
        foldedOverride: override,
        isIncomplete: false,
      }).folded,
    ).toBe(false)
    expect(
      resolveCodeBlockFold({
        code,
        defaultExpand: false,
        foldedOverride: override,
        isIncomplete: false,
      }).folded,
    ).toBe(false)

    // Manually collapsing back while defaultExpand = false clears the override to null.
    override = nextCodeBlockFoldOverride(false, false)
    expect(override).toBeNull()
    expect(
      resolveCodeBlockFold({
        code,
        defaultExpand: true,
        foldedOverride: override,
        isIncomplete: false,
      }).folded,
    ).toBe(false)

    // With defaultExpand = true, manually collapsing keeps the block collapsed across setting flips.
    override = nextCodeBlockFoldOverride(false, true)
    expect(override).toBe(true)
    expect(
      resolveCodeBlockFold({
        code,
        defaultExpand: false,
        foldedOverride: override,
        isIncomplete: false,
      }).folded,
    ).toBe(true)
    expect(
      resolveCodeBlockFold({
        code,
        defaultExpand: true,
        foldedOverride: override,
        isIncomplete: false,
      }).folded,
    ).toBe(true)

    // Manually expanding back while defaultExpand = true clears the override to null.
    override = nextCodeBlockFoldOverride(true, true)
    expect(override).toBeNull()
    expect(
      resolveCodeBlockFold({
        code,
        defaultExpand: false,
        foldedOverride: override,
        isIncomplete: false,
      }).folded,
    ).toBe(true)
  })

  it('inspectCodeLines and foldLines handle empty, single-line, and unfolded inputs', () => {
    expect(inspectCodeLines('', true)).toEqual({ lineCount: 1, shown: '', hidden: 0 })
    expect(inspectCodeLines('single\n', true)).toEqual({
      lineCount: 1,
      shown: 'single\n',
      hidden: 0,
    })
    const longCode = makeLines(24)
    expect(foldLines(longCode, false)).toEqual({ shown: longCode, hidden: 0 })
    expect(foldLines(longCode, true)).toEqual({
      shown: makeLines(FOLDED_LINES, false),
      hidden: 24 - FOLDED_LINES,
    })
  })
})
