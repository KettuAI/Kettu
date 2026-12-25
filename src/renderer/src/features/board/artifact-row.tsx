import { memo } from 'react'
import { ShapesIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { artifactModifiedAt } from '@shared/artifacts'
import { KIND_ICON } from '@renderer/features/artifacts/kinds'
import { artifactKind } from '@renderer/features/artifacts/model'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { hintArtifactHost, sessionHost } from '@renderer/lib/host'
import { useEntry } from '@renderer/features/session/use-thread'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { openArtifactTab } from '@renderer/stores/view'
import { Ago } from './row-parts'

/** An artifact the session wrote. A click shows it beside the thread, as its card there does. */
export const ArtifactRow = memo(function ArtifactRow({
  sessionId,
  entryId,
  artifactId,
}: {
  sessionId: string
  entryId: string
  artifactId: string
}) {
  const { t } = useTranslation('board')
  const sessionSummaryHost = useSessionsStore((s) => {
    const session = s.byId[sessionId]
    return session ? hostOfSession(session) : null
  })
  // Hint the session's remote host only when the artifact has no known owner yet.
  hintArtifactHost(artifactId, sessionHost(sessionId) ?? sessionSummaryHost)
  const entry = useEntry(sessionId, entryId, 'artifact')
  const summary = useArtifactsStore((s) => s.list?.find((a) => a.id === artifactId) ?? null)
  const kind = summary ? artifactKind(summary) : null
  const modifiedAt = summary ? artifactModifiedAt(summary) : null
  const title = summary?.title ?? entry?.title ?? ''
  const version = summary?.version ?? entry?.version ?? null

  return (
    <button
      type="button"
      className="kb-art"
      aria-label={t('actions.openTitle', { title })}
      onClick={() => openArtifactTab(sessionId, artifactId, { preview: true, fromPanel: true })}
      onDoubleClick={() => openArtifactTab(sessionId, artifactId, { fromPanel: true })}
    >
      <span className="kb-mark" data-kind={kind ?? undefined}>
        <PaneIcon icon={kind ? KIND_ICON[kind] : ShapesIcon} size={14} />
      </span>
      <span className="kb-art__name">{title}</span>
      <span className="kb-art__meta">
        {version !== null && t('artifact.version', { version })}
        {version !== null && modifiedAt !== null && ' · '}
        {modifiedAt !== null && <Ago at={modifiedAt} />}
      </span>
    </button>
  )
})
