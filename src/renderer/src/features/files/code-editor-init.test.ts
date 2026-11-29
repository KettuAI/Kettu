import { readFileSync } from 'node:fs'
import path from 'node:path'
import { Compartment, EditorState, StateEffect, Text, type Extension } from '@codemirror/state'
import { describe, expect, it, vi } from 'vitest'
import type { Buffer } from '@renderer/stores/files'
import {
  mountCodeEditorView,
  prepareBufferState,
  reconfigureEditorThemeIfNeeded,
} from './code-editor-init'

const RENDERER_ROOT = path.resolve(import.meta.dirname, '../../..')
const readRenderer = (rel: string): string => readFileSync(path.join(RENDERER_ROOT, rel), 'utf8')

function makeBuffer(doc: string, themeCompartment: Compartment, colors: Extension): Buffer {
  const state = EditorState.create({
    doc,
    extensions: [themeCompartment.of(colors)],
  })
  return {
    path: '/repo/package.json',
    version: '1',
    base: Text.of(doc.split('\n')),
    state,
    scroll: null,
    jumped: -1,
  }
}

describe('CodeEditor mount and theme reconfigure helpers', () => {
  it('initializes EditorView directly with a newly created buffer state and dispatches nothing', () => {
    const theme = new Compartment()
    const lightTheme: Extension = [EditorState.tabSize.of(2)]
    const saveBuffer = vi.fn()
    const dispatch = vi.fn()
    const createdStates: EditorState[] = []

    const { buffer, reused } = mountCodeEditorView({
      existingBuffer: undefined,
      createBuffer: () => makeBuffer('{"name":"kettu"}', theme, lightTheme),
      saveBuffer,
      themeCompartment: theme,
      colors: lightTheme,
      createView: (state) => {
        createdStates.push(state)
        return { state, dispatch }
      },
    })

    expect(reused).toBe(false)
    expect(saveBuffer).toHaveBeenCalledOnce()
    expect(createdStates).toHaveLength(1)
    expect(createdStates[0]).toBe(buffer.state)
    expect(createdStates[0]!.doc.toString()).toBe('{"name":"kettu"}')
    expect(theme.get(createdStates[0]!)).toBe(lightTheme)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('reuses a cached buffer state directly without redundant theme reconfigure when theme matches', () => {
    const theme = new Compartment()
    const darkTheme: Extension = [EditorState.tabSize.of(4)]
    const existing = makeBuffer('const a = 1', theme, darkTheme)
    const originalState = existing.state
    const scrollEffect = StateEffect.define<number>().of(120)
    const dispatch = vi.fn()
    const createdStates: EditorState[] = []

    const { reused } = mountCodeEditorView({
      existingBuffer: existing,
      createBuffer: () => {
        throw new Error('should not recreate buffer')
      },
      saveBuffer: vi.fn(),
      themeCompartment: theme,
      colors: darkTheme,
      scroll: scrollEffect,
      createView: (state) => {
        createdStates.push(state)
        return { state, dispatch }
      },
    })

    expect(reused).toBe(true)
    expect(createdStates[0]).toBe(originalState)
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatch).toHaveBeenCalledWith({ effects: [scrollEffect] })
  })

  it('reuses a cached buffer with zero dispatches when theme matches and no scroll snapshot exists', () => {
    const theme = new Compartment()
    const darkTheme: Extension = [EditorState.tabSize.of(4)]
    const existing = makeBuffer('const a = 1', theme, darkTheme)
    const dispatch = vi.fn()

    mountCodeEditorView({
      existingBuffer: existing,
      createBuffer: () => {
        throw new Error('should not recreate buffer')
      },
      saveBuffer: vi.fn(),
      themeCompartment: theme,
      colors: darkTheme,
      createView: (state) => ({ state, dispatch }),
    })

    expect(dispatch).not.toHaveBeenCalled()
  })

  it('updates a stale cached buffer theme before creating EditorView', () => {
    const theme = new Compartment()
    const lightTheme: Extension = [EditorState.tabSize.of(2)]
    const darkTheme: Extension = [EditorState.tabSize.of(4)]
    const existing = makeBuffer('hello world', theme, lightTheme)
    const dispatch = vi.fn()
    const createdStates: EditorState[] = []

    const prepared = prepareBufferState(existing, theme, darkTheme)
    expect(theme.get(prepared)).toBe(darkTheme)
    expect(existing.state).toBe(prepared)
    expect(prepared.doc.toString()).toBe('hello world')

    // Re-running prepareBufferState with the same theme is a no-op returning the same state.
    expect(prepareBufferState(existing, theme, darkTheme)).toBe(prepared)

    // Mounting an outdated cached buffer directly updates theme pre-mount with no theme dispatch.
    const stale = makeBuffer('stale doc', theme, lightTheme)
    mountCodeEditorView({
      existingBuffer: stale,
      createBuffer: () => {
        throw new Error('should not recreate buffer')
      },
      saveBuffer: vi.fn(),
      themeCompartment: theme,
      colors: darkTheme,
      createView: (state) => {
        createdStates.push(state)
        return { state, dispatch }
      },
    })

    expect(theme.get(createdStates[0]!)).toBe(darkTheme)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('skips theme reconfigure when active theme already matches and dispatches when it changes', () => {
    const theme = new Compartment()
    const lightTheme: Extension = [EditorState.tabSize.of(2)]
    const darkTheme: Extension = [EditorState.tabSize.of(4)]
    const state = EditorState.create({ doc: 'test', extensions: [theme.of(lightTheme)] })
    const dispatch = vi.fn()
    const fakeView = { state, dispatch }

    expect(reconfigureEditorThemeIfNeeded(null, theme, lightTheme)).toBe(false)
    expect(reconfigureEditorThemeIfNeeded(fakeView, theme, lightTheme)).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()

    expect(reconfigureEditorThemeIfNeeded(fakeView, theme, darkTheme)).toBe(true)
    expect(dispatch).toHaveBeenCalledOnce()
    const [arg] = dispatch.mock.calls[0]!
    expect(arg).toHaveProperty('effects')
  })

  it('wires CodeEditor to mount directly with state instead of creating an empty EditorView first', () => {
    const source = readRenderer('src/features/files/code-editor.tsx')
    expect(source).toContain('mountCodeEditorView')
    expect(source).toContain('reconfigureEditorThemeIfNeeded')
    expect(source).toContain('new EditorView({ parent, state })')
    expect(source).not.toContain('new EditorView({ parent: box.current! })')
  })
})
