// Formats plugins add to the exports of a conversation and an artifact: the text goes to the
// plugin's script, what it gives becomes one file, and the user says where that is saved.

import type { PluginSlotExportResult } from '@shared/plugin-slot-content'
import { MAX_SAFE_NAME_BYTES, safeName } from '@shared/file-name'
import { savedVersion, type VersionTaken } from '@renderer/features/artifacts/saved-version'
import { exportWith } from '@renderer/features/artifacts/menu-entries'
import { openPluginPage } from '@renderer/features/marketplace/plugin-landing'
import { artifactHost, hostAt } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { clickFailed } from './answer'
import type { PluginEntry, SlotEntry } from './entry'
import { usePluginEntries } from './use-entries'

/** What an export hands over, made once the user picked the format. */
export interface Exported {
  of: 'conversation' | 'artifact'
  title: string
  type?: string
  text: () => Promise<string>
}

/** Leave room for `.txt` so `safeName` stays idempotent when main and web sanitize again. */
const STEM_MAX_BYTES = MAX_SAFE_NAME_BYTES - 4

/** The file's name when the plugin gives none. */
function titleName(title: string): string {
  return `${safeName(title, 'export', STEM_MAX_BYTES)}.txt`
}

/** The pieces of a file in one buffer. */
function joined(
  content: Extract<PluginSlotExportResult, { ok: true }>['content'],
): Promise<ArrayBuffer> {
  return new Blob(
    content.map((piece) =>
      'text' in piece
        ? piece.text
        : Uint8Array.from(atob(piece.base64), (char) => char.charCodeAt(0)),
    ),
  ).arrayBuffer()
}

/** Makes the file and saves it, with a toast that says how it went. */
export function exportInFormat(entry: PluginEntry, { of, title, type, text }: Exported): void {
  const { hostId, surface } = entry.plugin
  const { pluginId } = surface
  if (surface.missing.length > 0) return openPluginPage(pluginId, { setup: true, hostId })
  exportWith(title, async () => {
    const made = await hostAt(hostId, 'plugins.slotExport', {
      pluginId,
      entryId: entry.id,
      of,
      title,
      ...(type === undefined ? {} : { type }),
      text: await text(),
      locale: currentLocale(),
    })
    if (!made.ok) {
      clickFailed({ hostId, pluginId, label: entry.label }, made.error)
      return false
    }
    return window.kettu.dialogs.exportFile(
      made.name ?? titleName(title),
      await joined(made.content),
    )
  })
}

interface ExportedArtifact extends VersionTaken {
  title: string
  /** `document`, `sheet` or `page`; any other, and null, has no text to make a file of. */
  type: string | null
  /** The workbook's sheet shown, from 0. */
  sheet?: number
}

const EXPORTED_AS: Record<string, 'md' | 'csv'> = { document: 'md', sheet: 'csv' }

/** An artifact as text: a document's Markdown, a sheet's CSV, a page's HTML. */
async function artifactText(
  hostId: string | null,
  { type, sheet, ...taken }: ExportedArtifact,
): Promise<string> {
  const { id } = taken
  const version = await savedVersion(taken)
  const format = EXPORTED_AS[type ?? '']
  if (!format) return (await hostAt(hostId, 'artifacts.read', { id, version })).html
  const { files } = await hostAt(hostId, 'artifacts.export', {
    id,
    version,
    format,
    ...(format === 'csv' && sheet !== undefined ? { sheet } : {}),
  })
  const file = files.find((item) => item.path.endsWith(`.${format}`)) ?? files[0]
  return file ? new TextDecoder().decode(file.bytes) : ''
}

/** The formats plugins add to an artifact's own; null for one that is gone. */
export function useArtifactFormats(
  artifact: ExportedArtifact | null,
): readonly (PluginEntry & Pick<SlotEntry, 'open'>)[] {
  const hostId = artifact ? artifactHost(artifact.id) : null
  const type = artifact?.type ?? null
  const has = type === 'page' || (type !== null && Object.hasOwn(EXPORTED_AS, type))
  const facts = has ? ({ of: 'artifact', types: type } as const) : null
  const entries = usePluginEntries('export.format', hostId, facts)
  if (!artifact || type === null) return []
  const { title } = artifact
  return entries.map((entry) => ({
    ...entry,
    open: () =>
      exportInFormat(entry, {
        of: 'artifact',
        title,
        type,
        text: () => artifactText(hostId, artifact),
      }),
  }))
}
