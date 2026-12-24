// Which of the ways to show a file is on. Kettu's own stays the first choice for a file it can show;
// one it cannot, for its kind or its size, opens in a plugin's.

import { create } from 'zustand'
import type { FileContent } from '@shared/files'
import { isTooLargeToShow } from '@shared/media'
import { fileFacts } from '@shared/plugin-slots'
import { hostOfPath } from '@renderer/lib/host-paths'
import { readJson, writeJson } from '@renderer/lib/storage'
import type { OpenFile } from '@renderer/stores/files'
import type { PluginEntry } from './entry'
import { usePluginEntries } from './use-entries'

/** Kettu's own way of showing a file. */
export const KETTU = 'kettu'

const CHOICES_KEY = 'files-preview-choices'
const MAX_KINDS = 200

/** What the user last chose for files of a kind. */
interface Chosen {
  /** The plugin's entry chosen last, kept when Kettu's own is chosen after it. */
  plugin: string | null
  /** Kettu's own was chosen since: for the files it can show, or on one it cannot, for every one. */
  own: 'shown' | 'every' | null
}

const NOTHING: Chosen = { plugin: null, own: null }

type Choices = ReadonlyMap<string, Chosen>

function savedChoices(): Choices {
  const saved = readJson<unknown>(CHOICES_KEY, [])
  const choices = new Map<string, Chosen>()
  for (const item of Array.isArray(saved) ? (saved as unknown[]) : []) {
    if (!Array.isArray(item)) continue
    const [kind, plugin, own] = item as unknown[]
    if (typeof kind !== 'string') continue
    choices.set(kind, {
      plugin: typeof plugin === 'string' ? plugin : null,
      own: own === 'shown' || own === 'every' ? own : null,
    })
  }
  return choices
}

/** The choices by the files' extension, the latest first. */
const useChoices = create<{ choices: Choices }>()(() => ({ choices: savedChoices() }))

function save(kind: string, chosen: Chosen): void {
  // Another window may have saved a choice since this one read them.
  const others = [...savedChoices()].filter(([other]) => other !== kind)
  const latest = [[kind, chosen] as const, ...others].slice(0, MAX_KINDS)
  useChoices.setState({ choices: new Map(latest) })
  writeJson(
    CHOICES_KEY,
    latest.map(([key, { plugin, own }]) => [key, plugin, own]),
  )
}

/** Whether Kettu can show the file itself; one still being read counts as shown. */
function canShow(content: FileContent | null | undefined): boolean {
  if (content?.kind === 'media') return !isTooLargeToShow(content.grant)
  return content?.kind !== 'binary' && content?.kind !== 'too-large'
}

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
  const chosen = useChoices((s) => s.choices.get(kind)) ?? NOTHING
  const showable = canShow(content)
  const last = entries.find(({ key }) => key === chosen.plugin)
  const shown = showable
    ? chosen.own === null && last
    : chosen.own !== 'every' && (last ?? entries[0])
  return {
    entries,
    shown: shown || null,
    choose: (key) =>
      save(
        kind,
        key === KETTU
          ? { plugin: chosen.plugin, own: showable ? 'shown' : 'every' }
          : { plugin: key, own: null },
      ),
  }
}
