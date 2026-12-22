import { Spinner } from '@renderer/components/ui/spinner'
import { cn } from '@renderer/lib/utils'
import type { SelectableArtifactsNote } from './use-selectable-artifacts'

/** What an artifact list says of itself: that it loads, failed, is empty, or its computer is away. */
export function ArtifactsNote({
  note,
  className,
}: {
  note: SelectableArtifactsNote
  className?: string
}) {
  return (
    <p
      data-artifacts-note={note.kind}
      className={cn(
        'flex shrink-0 items-center gap-2 text-small',
        note.kind === 'failed' ? 'text-danger' : 'text-tertiary',
        className,
      )}
    >
      {note.kind === 'loading' && <Spinner className="size-3.5" />}
      <span className="min-w-0">{note.text}</span>
    </p>
  )
}
