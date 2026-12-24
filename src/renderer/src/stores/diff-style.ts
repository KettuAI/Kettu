import { create } from 'zustand'
import { readJson, writeJson } from '@renderer/lib/storage'

// Whether diffs show one column or the old and new file side by side, kept on this device in
// localStorage. Conversation diffs default to unified; full-file Git diff tabs default to split.

export type DiffStyle = 'unified' | 'split'

const KEY = 'diff-style'
const FILE_KEY = 'file-diff-style'

export const useDiffStyle = create<{ style: DiffStyle }>(() => ({
  style: readJson<unknown>(KEY, 'unified') === 'split' ? 'split' : 'unified',
}))

export function setDiffStyle(style: DiffStyle): void {
  useDiffStyle.setState({ style })
  writeJson(KEY, style)
}

export const useFileDiffStyle = create<{ style: DiffStyle }>(() => ({
  style: readJson<unknown>(FILE_KEY, 'split') === 'unified' ? 'unified' : 'split',
}))

export function setFileDiffStyle(style: DiffStyle): void {
  useFileDiffStyle.setState({ style })
  writeJson(FILE_KEY, style)
}
