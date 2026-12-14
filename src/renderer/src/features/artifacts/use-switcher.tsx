import { useMemo } from 'react'
import { PlusSignIcon, StackStarIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { buildArtifactSwitcherEntries, SWITCHER_MAX_SHOWN } from '@shared/artifact-switcher'
import type { ArtifactSummary } from '@shared/artifacts'
import { Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { openArtifact, openArtifacts } from '@renderer/stores/view'
import { askForArtifact } from './ask'
import { KIND_ICON } from './kinds'
import { artifactKind, latestArtifacts } from './model'

/**
 * The menu under the main area's title: the latest artifacts of the shown one's project, asking
 * an agent for a new one of its kind, and returning to the full Artifacts list. Null until the
 * artifact is known.
 */
export function useSwitcher(summary: ArtifactSummary | null, enabled: boolean): MenuItem[] | null {
  const { t } = useTranslation('artifacts')
  const project = enabled ? (summary?.project ?? null) : null
  const list = useArtifactsStore(
    useShallow((s) =>
      project === null ? [] : (s.list ?? []).filter((a) => a.project === project && !a.deletedAt),
    ),
  )
  const openedAt = useArtifactsStore((s) => s.openedAt)
  const id = summary?.id ?? null
  const kind = summary ? artifactKind(summary) : null
  return useMemo(() => {
    if (project === null || id === null || kind === null) return null
    const latest = latestArtifacts(list, openedAt, SWITCHER_MAX_SHOWN)
    const own = list.find((a) => a.id === id)
    const entries = buildArtifactSwitcherEntries({
      currentId: id,
      currentKind: kind,
      latest,
      own,
      limit: SWITCHER_MAX_SHOWN,
    })
    return entries.map((entry): MenuItem => {
      if (entry.kind === 'artifact') {
        const a = entry.artifact
        const aKind = artifactKind(a)
        return {
          label: a.title,
          logo: (
            <span className="avs-switcher__mark" data-kind={aKind}>
              <Icon icon={KIND_ICON[aKind]} size={13} />
            </span>
          ),
          shortcut: t('viewer.version', { version: a.version }),
          checked: entry.current,
          onSelect: entry.current ? undefined : () => openArtifact(a.id),
        }
      }
      if (entry.kind === 'ask') {
        return {
          label: t(`viewer.switcher.ask.${entry.artifactKind}`),
          icon: PlusSignIcon,
          divider: entry.divider,
          onSelect: () => askForArtifact(entry.artifactKind),
        }
      }
      return {
        label: t('viewer.switcher.allArtifacts'),
        icon: StackStarIcon,
        divider: entry.divider,
        onSelect: () => openArtifacts({ reset: true }),
      }
    })
  }, [project, id, kind, list, openedAt, t])
}
