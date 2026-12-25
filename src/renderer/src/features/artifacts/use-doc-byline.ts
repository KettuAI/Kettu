import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { ArtifactSummary, VersionSummary } from '@shared/artifacts'
import { basename } from '@renderer/lib/format'
import { hostOfPath } from '@renderer/lib/host-paths'
import { agentName } from '@renderer/stores/agents'
import { usePluginNames } from '@renderer/stores/plugin-names'
import { useSessionsStore } from '@renderer/stores/sessions'

/**
 * Under a document's title: who wrote the version shown, its project, its day and its number.
 * Nothing while `version` is null.
 */
export function useDocByline(
  version: number | null,
  summary: ArtifactSummary | null,
  versions: readonly VersionSummary[] | null,
  hostId: string | null,
): string[] {
  const { t, i18n } = useTranslation('artifacts')
  const entry = version === null ? undefined : versions?.find((v) => v.version === version)
  const session = useSessionsStore((s) => (entry?.author ? (s.byId[entry.author] ?? null) : null))
  const plugin = usePluginNames(hostId)(entry?.author ?? null)
  return useMemo(() => {
    if (version === null || !summary) return []
    const parts: string[] = []
    if (entry?.author === null) parts.push(t('doc.byline.you'))
    else if (session) parts.push(agentName(session.agentId, hostOfPath(session.projectPath)))
    else if (plugin !== null) parts.push(plugin)
    if (!summary.scratch) parts.push(basename(summary.project))
    if (entry) {
      const day = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium' })
      parts.push(day.format(entry.createdAt))
    }
    parts.push(t('viewer.version', { version }))
    if (summary.projectFile) parts.push(t('doc.byline.synced', { path: summary.projectFile }))
    return parts
  }, [version, summary, entry, session, plugin, t, i18n.language])
}
