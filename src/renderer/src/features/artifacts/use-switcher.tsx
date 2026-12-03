import { useMemo } from 'react'
import { PlusSignIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { ArtifactSummary } from '@shared/artifacts'
import { Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { openArtifact } from '@renderer/stores/view'
import { askForArtifact } from './ask'
import { KIND_ICON } from './kinds'
import { artifactKind, latestArtifacts } from './model'

/** How many of the project's artifacts the title's menu lists. */
const SHOWN = 8

/**
 * The menu under the main area's title: the latest artifacts of the shown one's project, then
 * asking an agent for a new one of its kind. Null until the artifact is known.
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
    const latest = latestArtifacts(list, openedAt, SHOWN)
    // The shown one stays listed, checked, even when it is not among the latest.
    const own = list.find((a) => a.id === id)
    const rows = own && !latest.includes(own) ? [own, ...latest.slice(0, SHOWN - 1)] : latest
    return [
      ...rows.map((a) => {
        const aKind = artifactKind(a)
        return {
          label: a.title,
          logo: (
            <span className="avs-switcher__mark" data-kind={aKind}>
              <Icon icon={KIND_ICON[aKind]} size={13} />
            </span>
          ),
          shortcut: t('viewer.version', { version: a.version }),
          checked: a.id === id,
          onSelect: a.id === id ? undefined : () => openArtifact(a.id),
        }
      }),
      {
        label: t(`viewer.switcher.ask.${kind}`),
        icon: PlusSignIcon,
        divider: rows.length > 0,
        onSelect: () => askForArtifact(kind),
      },
    ]
  }, [project, id, kind, list, openedAt, t])
}
