import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { CANVAS_SPLIT_NOTE } from '@shared/artifact-canvas'
import type { VersionSummary } from '@shared/artifacts'
import { artifactHost, errorMessage, host } from '@renderer/lib/host'
import { usePluginNames } from '@renderer/stores/plugin-names'
import { useSessionsStore } from '@renderer/stores/sessions'

/** Every version, newest first, read again whenever the latest changes. */
export function useVersions(
  id: string,
  head: number | null,
): {
  versions: VersionSummary[] | null
  error: string | null
} {
  const [read, setRead] = useState<{ versions: VersionSummary[] | null; error: string | null }>({
    versions: null,
    error: null,
  })
  const hostId = artifactHost(id)
  useEffect(() => {
    let live = true
    host('artifacts.versions', { id }).then(
      (versions) => live && setRead({ versions, error: null }),
      (error: unknown) => live && setRead((r) => ({ ...r, error: errorMessage(error) })),
    )
    return () => {
      live = false
    }
  }, [id, head, hostId])
  return read
}

/** Who wrote a version: a session's title, "You", a plugin, or a session no longer in the index. */
export function useAuthor(id: string): (author: string | null) => string {
  const { t } = useTranslation(['artifacts', 'common'])
  const byId = useSessionsStore((s) => s.byId)
  const pluginName = usePluginNames(artifactHost(id))
  return (author) => {
    if (author === null) return t('history.you')
    const session = byId[author]
    if (!session) return pluginName(author) ?? t('page.deletedSession')
    return session.title ?? t('common:untitledSession')
  }
}

/** A version's note as the interface says it: Kettu's own notes in words, an agent's as written. */
export function versionNote(note: string | null, t: TFunction<'artifacts'>): string | null {
  return note === CANVAS_SPLIT_NOTE ? t('history.converted') : note
}
