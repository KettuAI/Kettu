import { useTranslation } from 'react-i18next'
import type { ReleaseNotesRange } from '@shared/updates'
import { Button } from '@renderer/components/ui/button'
import { DialogNote } from '@renderer/components/ui/dialog-parts'
import { Spinner } from '@renderer/components/ui/spinner'
import { cn } from '@renderer/lib/utils'

/** More missing versions than this are counted, not named. */
const MAX_NAMED = 5

/**
 * Says which versions between the installed and the new one the notes leave out, if any, and
 * offers to read them again when some could not be loaded.
 */
export function ReleaseNotesRangeNote({
  range,
  retrying = false,
  onRetry,
}: {
  range: ReleaseNotesRange
  retrying?: boolean
  onRetry: () => void
}) {
  const { t, i18n } = useTranslation('updates')
  const oldest = range.releases.at(-1)?.version
  const missing = range.missing ?? []
  const incomplete = missing.length > 0 || range.partial === true || range.releases.length === 0
  const lines: string[] = []
  if (missing.length > MAX_NAMED && range.fromVersion) {
    lines.push(
      t('releaseNotes.missingCount', {
        count: missing.length,
        from: range.fromVersion,
        to: range.toVersion,
      }),
    )
  } else if (missing.length > 0) {
    const versions = new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(missing)
    lines.push(t('releaseNotes.missingVersions', { versions }))
  } else if (incomplete && range.fromVersion) {
    lines.push(t('releaseNotes.missingSome', { from: range.fromVersion, to: range.toVersion }))
  } else if (incomplete) {
    lines.push(t('releaseNotes.missingVersions', { versions: range.toVersion }))
  }
  if (range.truncated && oldest) {
    lines.push(t('releaseNotes.olderNotShown', { version: oldest }))
  }
  if (lines.length === 0) return null
  return (
    <DialogNote tone="info" className={cn('shrink-0', incomplete && 'items-center')}>
      <span className="flex items-center gap-3">
        <span className="min-w-0 flex-1">
          {lines.map((line) => (
            <span key={line} className="block">
              {line}
            </span>
          ))}
        </span>
        {incomplete && (
          <Button variant="outline" size="md" disabled={retrying} onClick={onRetry}>
            {retrying && <Spinner />}
            {t('releaseNotes.retry')}
          </Button>
        )}
      </span>
    </DialogNote>
  )
}
