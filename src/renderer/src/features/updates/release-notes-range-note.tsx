import { useTranslation } from 'react-i18next'
import type { ReleaseNotesRange } from '@shared/updates'
import { DialogNote } from '@renderer/components/ui/dialog-parts'

/** Says which versions between the installed and the new one the notes leave out, if any. */
export function ReleaseNotesRangeNote({ range }: { range: ReleaseNotesRange }) {
  const { t, i18n } = useTranslation('updates')
  const oldest = range.releases.at(-1)?.version
  const lines: string[] = []
  if (range.missing && range.missing.length > 0) {
    const versions = new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(
      range.missing,
    )
    lines.push(t('releaseNotes.missingVersions', { versions }))
  } else if (range.partial && range.fromVersion) {
    lines.push(t('releaseNotes.missingSome', { from: range.fromVersion, to: range.toVersion }))
  }
  if (range.truncated && oldest) {
    lines.push(t('releaseNotes.olderNotShown', { version: oldest }))
  }
  if (lines.length === 0) return null
  return (
    <DialogNote tone="info" className="shrink-0">
      {lines.map((line) => (
        <span key={line} className="block">
          {line}
        </span>
      ))}
    </DialogNote>
  )
}
