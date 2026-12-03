import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { describe, expect, it, vi } from 'vitest'
import { focusOnContextMenu } from './editor-context-menu'
import {
  clampSelectionOffset,
  composerInitialStateConfig,
  composerInsertSuggestionSpec,
  composerReplaceSpec,
  mapCaretOffset,
  normalizeLineBreaks,
} from './editor-selection'

describe('focusOnContextMenu', () => {
  it('focuses an unfocused editable composer before the native context menu opens', () => {
    const focus = vi.fn()
    const state = EditorState.create({ extensions: [EditorView.editable.of(true)] })
    focusOnContextMenu({ hasFocus: false, focus, state })
    expect(focus).toHaveBeenCalledTimes(1)
  })

  it('does not refocus an already focused composer, preserving its selection', () => {
    const focus = vi.fn()
    const state = EditorState.create({ extensions: [EditorView.editable.of(true)] })
    focusOnContextMenu({ hasFocus: true, focus, state })
    expect(focus).not.toHaveBeenCalled()
  })

  it('does not focus a disabled composer or missing editor instance', () => {
    const focus = vi.fn()
    const disabledState = EditorState.create({ extensions: [EditorView.editable.of(false)] })
    focusOnContextMenu({ hasFocus: false, focus, state: disabledState })
    focusOnContextMenu(null)
    expect(focus).not.toHaveBeenCalled()
  })
})

describe('ComposerEditor right-click hit-testing wiring', () => {
  const source = readFileSync(join(import.meta.dirname, 'editor.tsx'), 'utf8')

  it('keeps .cm-placeholder non-blocking for pointer hit-testing', () => {
    expect(source).toMatch(/['"]\.cm-placeholder['"]:\s*\{[\s\S]*?pointerEvents:\s*['"]none['"]/)
  })

  it('focuses on contextmenu capture without preventing the native context menu', () => {
    expect(source).toContain('onContextMenuCapture={() => focusOnContextMenu(view.current)}')
    expect(source).not.toMatch(/onContextMenu\w*=\{[^}]*preventDefault/)
  })
})

describe('ComposerEditor multiline Tab suggestion layout (#2874)', () => {
  const source = readFileSync(join(import.meta.dirname, 'editor.tsx'), 'utf8')

  it('keeps plain placeholders single-line truncated so ordinary placeholders stay compact', () => {
    expect(source).toMatch(
      /['"]\.cm-placeholder['"]:\s*\{[\s\S]*?overflow:\s*['"]hidden['"][\s\S]*?textOverflow:\s*['"]ellipsis['"][\s\S]*?whiteSpace:\s*['"]nowrap['"]/,
    )
  })

  it('renders Tab suggestions inline so long suggestions wrap without stretching empty caret height', () => {
    expect(source).toMatch(
      /['"]\.cm-placeholder:has\(\.cm-suggestion\)['"]:\s*\{[\s\S]*?display:\s*['"]inline['"][\s\S]*?whiteSpace:\s*['"]normal['"][\s\S]*?overflowWrap:\s*['"]anywhere['"]/,
    )
    expect(source).toMatch(/['"]\.cm-suggestion['"]:\s*\{\s*display:\s*['"]inline['"],?\s*\}/)
    expect(source).toMatch(
      /['"]\.cm-suggestion-text['"]:\s*\{[\s\S]*?display:\s*['"]inline['"][\s\S]*?whiteSpace:\s*['"]pre-wrap['"][\s\S]*?overflowWrap:\s*['"]anywhere['"]/,
    )
    // Inline-flex on `.cm-suggestion` turned the placeholder into a tall inline-block box that
    // stretched the empty editor's native caret across multiple lines.
    expect(source).not.toMatch(/['"]\.cm-suggestion['"]:\s*\{[\s\S]*?inline-flex/)
  })

  it('caps wrapped suggestions to a bounded number of lines and keeps the Tab keycap inline', () => {
    expect(source).toMatch(
      /['"]\.cm-line:has\(\.cm-suggestion\)['"]:\s*\{[\s\S]*?WebkitLineClamp:\s*['"]4['"][\s\S]*?overflow:\s*['"]hidden['"]/,
    )
    expect(source).toContain('cm-suggestion-key')
    expect(source).toContain('suggestionOf.of(suggestion)')
    expect(source).toContain('suggestionPreviewText(suggestion)')
  })

  it('reconfigures empty-box placeholder in useLayoutEffect and clears suggestions on send (#2903)', () => {
    expect(source).toMatch(
      /useLayoutEffect\(\(\) => \{\s*view\.current\?\.dispatch\(\{\s*effects:\s*parts\.placeholder\.reconfigure\(emptyBox\(placeholder,\s*suggestion\)\),\s*\}\)\s*\},\s*\[parts,\s*placeholder,\s*suggestion\]\)/,
    )
    const composerSource = readFileSync(join(import.meta.dirname, 'composer.tsx'), 'utf8')
    expect(composerSource).toContain('suppressSuggestion(sessionId)')
    expect(composerSource).toContain('unshow?.({ restoreSuggestion: true })')
  })
})

describe('ComposerEditor and PromptBox input-history guards (#2921)', () => {
  const editorSource = readFileSync(join(import.meta.dirname, 'editor.tsx'), 'utf8')
  const promptBoxSource = readFileSync(join(import.meta.dirname, 'prompt-box.tsx'), 'utf8')

  it('requires a single collapsed caret in atBoundary and short-circuits exact document edges', () => {
    expect(editorSource).toContain(
      'if (selection.ranges.length !== 1 || !selection.main.empty) return false',
    )
    expect(editorSource).toContain('if (selection.main.head === target) return true')
  })

  it('guards PromptBox history navigation against IME composition, popovers, and modifier keys', () => {
    expect(promptBoxSource).toContain("if (handling === 'block') return false")
    expect(promptBoxSource).toMatch(
      /if\s*\(\s*!open\s*&&\s*!modified\s*&&\s*\(event\.key === 'ArrowUp' \|\| event\.key === 'ArrowDown'\)\s*&&\s*box\.moveHistory\(event\.key === 'ArrowDown'\)\s*\)/,
    )
  })
})

describe('ComposerEditor selection and CRLF bounds guards (#3887)', () => {
  it('creates initial EditorState without out-of-bounds selection on CRLF and CR drafts', () => {
    const raw = 'line one\r\nline two\rline three\r\n'
    const state = EditorState.create(composerInitialStateConfig(raw))
    expect(state.doc.toString()).toBe('line one\nline two\nline three\n')
    expect(state.selection.main.anchor).toBe(state.doc.length)
    expect(state.selection.main.head).toBe(state.doc.length)
  })

  it('replaces text with CRLF and clamps negative, oversized, NaN, and mid-CRLF carets', () => {
    let state = EditorState.create({ doc: 'existing text' })

    const crlf = 'hello\r\nworld\r\n!'
    state = state.update(composerReplaceSpec(state, crlf)).state
    expect(state.doc.toString()).toBe('hello\nworld\n!')
    expect(state.selection.main.anchor).toBe(state.doc.length)

    // Caret positioned right after the first CRLF maps to right after the first LF.
    state = state.update(composerReplaceSpec(state, crlf, 7)).state
    expect(state.selection.main.anchor).toBe(6)

    // Caret positioned between CR and LF stays valid and maps past the line break.
    state = state.update(composerReplaceSpec(state, crlf, 6)).state
    expect(state.selection.main.anchor).toBe(6)

    // Out-of-bounds, negative, and NaN carets clamp cleanly instead of throwing RangeError.
    state = state.update(composerReplaceSpec(state, 'short', 999)).state
    expect(state.selection.main.anchor).toBe(5)

    state = state.update(composerReplaceSpec(state, 'short', -10)).state
    expect(state.selection.main.anchor).toBe(0)

    state = state.update(composerReplaceSpec(state, 'short', Number.NaN)).state
    expect(state.selection.main.anchor).toBe(5)

    state = state.update(composerReplaceSpec(state, '', 4)).state
    expect(state.selection.main.anchor).toBe(0)
  })

  it('accepts multi-line CRLF suggestions without exceeding inserted document length', () => {
    const empty = EditorState.create({ doc: '' })
    const next = empty.update(
      composerInsertSuggestionSpec(empty, 'Step 1\r\nStep 2\r\nStep 3'),
    ).state
    expect(next.doc.toString()).toBe('Step 1\nStep 2\nStep 3')
    expect(next.selection.main.anchor).toBe(next.doc.length)
  })

  it('normalizes line breaks and clamps offsets across edge numeric values', () => {
    expect(normalizeLineBreaks('a\r\nb\rc\nd')).toBe('a\nb\nc\nd')
    expect(clampSelectionOffset(-Infinity, 4)).toBe(0)
    expect(clampSelectionOffset(Infinity, 4)).toBe(4)
    expect(clampSelectionOffset(Number.NaN, 4)).toBe(4)
    expect(clampSelectionOffset(2.9, 4)).toBe(2)
    expect(mapCaretOffset('a\r\nb', undefined, 3)).toBe(3)
    expect(mapCaretOffset('a\r\nb', 4, 3)).toBe(3)
  })
})
