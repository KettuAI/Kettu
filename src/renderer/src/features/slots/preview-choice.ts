// Which of the ways to show a file is on. Kettu's own stays the first choice for a file it can show;
// one it cannot opens in a plugin's.

import { create } from 'zustand'
import { fileFacts } from '@shared/plugin-slots'
import { hostOfPath } from '@renderer/lib/host-paths'
import type { OpenFile } from '@renderer/stores/files'
import type { PluginEntry } from './entry'
import { usePluginEntries } from './use-entries'

/** Kettu's own way of showing a file. */
export const KETTU = 'kettu'

/** What the user last chose for files of a kind, by their extension; kept while the window is open. */
const useChosen = create<Record<string, string>>()(() => ({}))

export interface PreviewChoice {
  entries: readonly PluginEntry[]
  /** The plugin's entry that shows the file; null while Kettu does. */
  shown: PluginEntry | null
  choose: (key: string) => void
}

export function usePreviewChoice(
  root: string,
  path: string,
  { agent, content }: OpenFile,
): PreviewChoice {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const kind = name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : name
  // An agent's own files are read through its session, which no plugin is given.
  const facts = agent || !content ? null : fileFacts(name)
  const entries = usePluginEntries('file.preview', hostOfPath(root), facts).filter(
    ({ plugin }) => plugin.surface.missing.length === 0,
  )
  const chosen = useChosen((s) => s[kind])
  const first = content?.kind === 'binary' ? entries[0] : undefined
  const shown = chosen === KETTU ? null : (entries.find(({ key }) => key === chosen) ?? first)
  return {
    entries,
    shown: shown ?? null,
    choose: (key) => useChosen.setState({ [kind]: key }),
  }
}
