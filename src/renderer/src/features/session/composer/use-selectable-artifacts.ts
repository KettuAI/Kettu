import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { ArtifactSummary } from '@shared/artifacts'
import { artifactListShown, useArtifactsStore } from '@renderer/stores/artifacts'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import {
  selectableArtifacts,
  useDraftArtifactAttachments,
  type SelectableArtifactsResult,
} from './artifact-attachments'

export interface SelectableArtifactsNote {
  kind: 'loading' | 'failed' | 'offline' | 'empty'
  text: string
}

export interface SelectableArtifacts extends SelectableArtifactsResult {
  /** Why nothing is listed, or that the computer listed is offline; null when neither holds. */
  note: SelectableArtifactsNote | null
}

const NO_ARTIFACTS: readonly ArtifactSummary[] = []

/**
 * The artifacts a composer can attach, for its `+` picker and its `@` menu. Nothing is listed
 * unless `enabled`, and the lists are kept fresh while `refresh`.
 */
export function useSelectableArtifacts({
  enabled,
  refresh,
  draft,
  projectPath,
  noProject,
  hostId,
  query,
  titleOnly = false,
}: {
  enabled: boolean
  refresh: boolean
  draft: string
  projectPath: string | null
  noProject: boolean
  hostId: string | null
  query: string
  titleOnly?: boolean
}): SelectableArtifacts {
  const { t } = useTranslation('composer')
  const source = useArtifactsStore((s) => {
    if (!enabled) return null
    if (hostId === null || s.hostsRead.includes(hostId)) return s.list
    return s.awayLists[hostId] ?? null
  })
  const failed = useArtifactsStore(
    (s) =>
      enabled &&
      ((s.list === null && s.error !== null) ||
        (hostId !== null && s.hostsFailed.includes(hostId))),
  )
  const target = useOtherHost(hostId)
  const offline = target !== null && isAway(target.connection)
  const attached = useDraftArtifactAttachments(draft)

  useEffect(() => {
    if (!refresh) return
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [refresh])

  const selection = useMemo(
    () =>
      selectableArtifacts(source ?? NO_ARTIFACTS, {
        projectPath,
        noProject,
        hostId,
        attachedIds: new Set(attached.map((artifact) => artifact.id)),
        query,
        titleOnly,
      }),
    [source, projectPath, noProject, hostId, attached, query, titleOnly],
  )

  const hostName = target?.name?.trim()
  return useMemo(() => {
    const note = (): SelectableArtifactsNote | null => {
      if (offline) {
        const name = hostName || t('place.unknownHost')
        return { kind: 'offline', text: t('mentions.computerOfflineReason', { name }) }
      }
      if (source === null) {
        return failed
          ? { kind: 'failed', text: t('artifacts.failed') }
          : { kind: 'loading', text: t('artifacts.loading') }
      }
      if (selection.items.length > 0) return null
      const text =
        selection.scopeCount > 0 && selection.availableCount === 0
          ? t('artifacts.allAttached')
          : selection.scopeCount > 0
            ? t('artifacts.noMatch')
            : projectPath && !noProject
              ? t('artifacts.emptyProject')
              : t('artifacts.empty')
      return { kind: 'empty', text }
    }
    return { ...selection, note: note() }
  }, [offline, hostName, source, failed, selection, projectPath, noProject, t])
}
