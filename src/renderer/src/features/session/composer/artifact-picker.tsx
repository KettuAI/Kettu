import { useEffect, useMemo } from 'react'
import { Cancel01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { KIND_ICON } from '@renderer/features/artifacts/kinds'
import { artifactKind } from '@renderer/features/artifacts/model'
import { resolveSessionSidePanel } from '@renderer/features/shell/session-side-panel'
import { artifactListShown, artifactStanding, useArtifactsStore } from '@renderer/stores/artifacts'
import { openArtifact, openArtifactTab } from '@renderer/stores/view'
import {
  removeAttachedArtifact,
  useDraftArtifactAttachments,
  type AttachedArtifact,
} from './artifact-attachments'

/**
 * Removable chips for project artifacts attached to a composer draft, rendered above the input
 * matching the styling of existing selection and attachment chips.
 */
export function AttachedArtifactChips({
  draft,
  sessionId,
  onLeave,
}: {
  draft: string
  sessionId: string | null
  onLeave: () => void
}) {
  const { t } = useTranslation(['composer', 'artifacts'])
  const attached = useDraftArtifactAttachments(draft)
  const list = useArtifactsStore((s) => s.list)
  const hidden = useArtifactsStore((s) => s.hidden)
  const hasAttached = attached.length > 0

  useEffect(() => {
    if (!hasAttached) return
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [hasAttached])

  const visible = useMemo(
    () => attached.filter((artifact) => !hidden.has(artifact.id)),
    [attached, hidden],
  )

  if (visible.length === 0) return null

  const open = (artifact: AttachedArtifact) => {
    if (artifactStanding(useArtifactsStore.getState(), artifact.id) === 'hidden') return
    const panel = resolveSessionSidePanel(sessionId)
    if (panel) {
      openArtifactTab(panel, artifact.id, { preview: true })
    } else {
      openArtifact(artifact.id)
    }
  }

  return (
    <div
      role="list"
      aria-label={t('composer:artifacts.attachedLabel')}
      data-composer-own=""
      data-attached-artifacts=""
      className="flex w-full flex-wrap items-center gap-1.5 pb-1.5"
    >
      {visible.map((artifact) => {
        const live = list?.find((item) => item.id === artifact.id)
        const title = live?.title ?? artifact.title
        const kind = live ? artifactKind(live) : artifact.kind
        const kindLabel = t(`artifacts:page.kinds.${kind}`)
        return (
          <div
            key={artifact.id}
            role="listitem"
            className="flex h-6.5 max-w-60 min-w-0 animate-in items-center gap-1 rounded-lg bg-subtle pr-0.5 pl-2 text-small text-secondary shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)] transition-shadow duration-(--duration-fast) fade-in animation-duration-(--duration-fast) hover:shadow-[inset_0_0_0_var(--hairline)_var(--border-strong)]"
          >
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={t('composer:artifacts.open', { title })}
                    onClick={() => open(artifact)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left outline-none transition-colors duration-(--duration-fast) hover:text-primary focus-ring"
                  />
                }
              >
                <HugeiconsIcon
                  aria-hidden
                  icon={KIND_ICON[kind]}
                  strokeWidth={1.9}
                  className="size-3.25 shrink-0 text-tertiary"
                />
                <span className="min-w-0 truncate">{title}</span>
              </TooltipTrigger>
              <TooltipContent>
                {title} · {kindLabel}
              </TooltipContent>
            </Tooltip>
            <button
              type="button"
              aria-label={t('composer:artifacts.remove', { title })}
              onClick={() => {
                removeAttachedArtifact(draft, artifact.id)
                onLeave()
              }}
              className="flex size-5.5 shrink-0 items-center justify-center rounded-md text-tertiary outline-none transition-colors duration-(--duration-fast) hover:bg-hover hover:text-secondary focus-ring"
            >
              <HugeiconsIcon
                aria-hidden
                icon={Cancel01Icon}
                strokeWidth={1.9}
                className="size-3.5"
              />
            </button>
          </div>
        )
      })}
    </div>
  )
}
