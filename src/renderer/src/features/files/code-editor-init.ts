import type { Compartment, EditorState, Extension, StateEffect } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import type { Buffer } from '@renderer/stores/files'

export interface MountCodeEditorOptions<
  V extends { dispatch(spec: { effects: StateEffect<unknown>[] }): void },
> {
  existingBuffer: Buffer | undefined
  createBuffer(): Buffer
  saveBuffer(buffer: Buffer): void
  themeCompartment: Compartment
  colors: Extension
  scroll?: StateEffect<unknown>
  createView(state: EditorState): V
}

/**
 * Ensures a cached buffer state carries the active theme before attaching it to an EditorView,
 * avoiding a redundant post-mount `theme.reconfigure` transaction.
 */
export function prepareBufferState(
  buffer: Buffer,
  themeCompartment: Compartment,
  colors: Extension,
): EditorState {
  if (themeCompartment.get(buffer.state) === colors) return buffer.state
  const nextState = buffer.state.update({
    effects: themeCompartment.reconfigure(colors),
  }).state
  buffer.state = nextState
  return nextState
}

/**
 * Mounts an EditorView directly with its resolved EditorState (no empty initial EditorView +
 * subsequent `setState`), applying only a saved scroll snapshot when reusing a cached buffer.
 */
export function mountCodeEditorView<
  V extends { dispatch(spec: { effects: StateEffect<unknown>[] }): void },
>(options: MountCodeEditorOptions<V>): { view: V; buffer: Buffer; reused: boolean } {
  let buffer = options.existingBuffer
  let reused = true
  if (!buffer) {
    buffer = options.createBuffer()
    options.saveBuffer(buffer)
    reused = false
  }
  const state = reused
    ? prepareBufferState(buffer, options.themeCompartment, options.colors)
    : buffer.state
  const view = options.createView(state)
  if (reused && options.scroll) {
    view.dispatch({ effects: [options.scroll] })
  }
  return { view, buffer, reused }
}

/** Reconfigures the editor's theme compartment only when the active theme extension differs. */
export function reconfigureEditorThemeIfNeeded(
  view: Pick<EditorView, 'state' | 'dispatch'> | null,
  themeCompartment: Compartment,
  colors: Extension,
): boolean {
  if (!view) return false
  if (themeCompartment.get(view.state) === colors) return false
  view.dispatch({ effects: themeCompartment.reconfigure(colors) })
  return true
}
