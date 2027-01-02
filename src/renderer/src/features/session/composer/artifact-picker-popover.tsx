import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { Popover } from '@base-ui/react/popover'
import { Cancel01Icon, Search01Icon, StackStarIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { artifactModifiedAt, type ArtifactSummary } from '@shared/artifacts'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { KIND_ICON } from '@renderer/features/artifacts/kinds'
import { artifactKind } from '@renderer/features/artifacts/model'
import { basename, mediumAgo } from '@renderer/lib/format'
import { menuCollisionPadding } from '@renderer/lib/platform'
import { useLiveHighlight } from '@renderer/lib/use-live-highlight'
import { useNow } from '@renderer/lib/use-now'
import { useBackLayer } from '@renderer/stores/back-layers'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { useProjectsStore } from '@renderer/stores/projects'
import { attachArtifactToDraft, toAttachedArtifact } from './artifact-attachments'
import { ArtifactsNote } from './artifacts-note'
import { moveHighlight } from './mentions'
import { useSelectableArtifacts } from './use-selectable-artifacts'

const VIEWPORT_BOUNDARY: Element[] = []

/**
 * Searchable popover for picking an existing project artifact from the composer's `+` menu.
 * Lists non-deleted artifacts for the target host and project (newest first), excluding ones
 * already attached to the draft.
 */
export function ArtifactPickerPopover({
  open,
  onOpenChange,
  anchor,
  draft,
  projectPath,
  noProject = false,
  hostId,
  onPicked,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  anchor: RefObject<HTMLDivElement | null>
  draft: string
  projectPath: string | null
  noProject?: boolean
  hostId: string | null
  onPicked: () => void
}) {
  const { t } = useTranslation(['composer', 'artifacts'])
  const projects = useProjectsStore((s) => s.projects)
  const now = useNow()

  const [query, setQuery] = useState('')
  const [wasOpen, setWasOpen] = useState(open)
  if (wasOpen !== open) {
    setWasOpen(open)
    if (open) setQuery('')
  }
  const searchInput = useRef<HTMLInputElement>(null)
  const listId = useId()

  useOverlayPresence(open, { dismissible: true })
  useBackLayer(open, () => onOpenChange(false))

  // Focus the search field once the popover opens after the '+' menu closes.
  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => searchInput.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [open])

  const { items: rows, note } = useSelectableArtifacts({
    // What it listed stays while it fades out.
    enabled: true,
    refresh: open,
    draft,
    projectPath,
    noProject,
    hostId,
    query,
  })

  const { active, highlight, takeLost } = useLiveHighlight({
    list: `${open}\0${query}`,
    keys: rows.map((artifact) => artifact.id),
  })
  const optionId = (index: number) => `${listId}-${index}`

  useLayoutEffect(() => {
    if (open && active >= 0) {
      document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' })
    }
  }, [open, active, listId])

  const scopeLabel = noProject
    ? t('composer:artifacts.noProject')
    : projectPath
      ? (projects.find((p) => p.path === projectPath)?.name ?? basename(projectPath))
      : t('composer:artifacts.allProjects')

  const showProjectTag = !noProject && projectPath === null

  const choose = (artifact: ArtifactSummary) => {
    attachArtifactToDraft(draft, toAttachedArtifact(artifact, hostId))
    onOpenChange(false)
    onPicked()
  }

  const close = () => {
    onOpenChange(false)
    onPicked()
  }

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (rows.length > 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      highlight(moveHighlight(active, rows.length, event.key))
      return
    }
    if (event.key === 'Enter' && active >= 0 && rows[active]) {
      event.preventDefault()
      if (takeLost()) return
      choose(rows[active]!)
    }
  }

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next)
        if (!next) onPicked()
      }}
    >
      <Popover.Portal>
        <HostPopoverTopLayer>
          <Popover.Positioner
            anchor={anchor}
            side="top"
            align="start"
            sideOffset={10}
            collisionBoundary={VIEWPORT_BOUNDARY}
            collisionPadding={menuCollisionPadding}
            className="isolate z-(--layer-menu) outline-none app-region-no-drag"
          >
            <Popover.Popup
              data-kettu-slot="popover"
              data-overlay-layer=""
              data-artifact-picker=""
              initialFocus={searchInput}
              finalFocus={false}
              className="flex max-h-[min(var(--available-height),340px)] w-(--anchor-width) max-w-(--available-width) origin-(--transform-origin) flex-col overflow-hidden rounded-2xl bg-popover p-1.5 text-popover-foreground shadow-menu outline-none [animation-duration:calc(100ms*var(--motion-scale))] data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95"
            >
              <div className="flex items-center justify-between gap-2 px-2 pt-0.5 pb-1.5">
                <span className="flex min-w-0 items-center gap-1.5 text-small font-medium text-secondary">
                  <HugeiconsIcon
                    aria-hidden
                    icon={StackStarIcon}
                    strokeWidth={1.9}
                    className="size-3.5 shrink-0 text-tertiary"
                  />
                  <span className="truncate">{t('composer:artifacts.pickerTitle')}</span>
                </span>
                <span className="max-w-40 truncate text-caption text-tertiary" title={scopeLabel}>
                  {scopeLabel}
                </span>
              </div>

              <div className="relative mb-1.5 flex items-center px-1">
                <HugeiconsIcon
                  aria-hidden
                  icon={Search01Icon}
                  strokeWidth={1.9}
                  className="pointer-events-none absolute left-3 size-3.5 text-tertiary"
                />
                <input
                  ref={searchInput}
                  type="text"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={onSearchKeyDown}
                  placeholder={t('composer:artifacts.searchPlaceholder')}
                  aria-label={t('composer:artifacts.searchPlaceholder')}
                  aria-controls={listId}
                  aria-activedescendant={active >= 0 ? optionId(active) : undefined}
                  className="h-7.5 w-full rounded-lg bg-subtle pr-7 pl-7.5 text-menu text-primary shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)] outline-none placeholder:text-tertiary focus:shadow-[inset_0_0_0_var(--hairline)_var(--border-strong)]"
                />
                {query && (
                  <button
                    type="button"
                    aria-label={t('artifacts:page.clearFilter')}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => setQuery('')}
                    className="absolute right-2.5 flex size-5 items-center justify-center rounded-sm text-tertiary hover:text-primary"
                  >
                    <HugeiconsIcon
                      aria-hidden
                      icon={Cancel01Icon}
                      strokeWidth={1.9}
                      className="size-3"
                    />
                  </button>
                )}
              </div>

              {note && (
                <ArtifactsNote
                  note={note}
                  className={rows.length > 0 ? 'px-2.5 pb-1.5' : 'px-2.5 py-4'}
                />
              )}
              {rows.length > 0 && (
                <div
                  role="listbox"
                  id={listId}
                  aria-label={t('composer:artifacts.pickerTitle')}
                  className="relative isolate min-h-0 flex-1 scroll-fade-y scrollbar-gutter-stable overflow-y-auto overscroll-contain pointer-fine:-mr-1.5"
                >
                  <GlideHighlight className="-z-1" />
                  {rows.map((artifact, index) => {
                    const kind = artifactKind(artifact)
                    const modifiedAt = artifactModifiedAt(artifact)
                    const highlighted = index === active
                    const projectName = showProjectTag
                      ? artifact.scratch
                        ? t('composer:artifacts.noProject')
                        : (projects.find((p) => p.path === artifact.project)?.name ??
                          basename(artifact.project))
                      : null
                    return (
                      <div
                        key={artifact.id}
                        role="option"
                        id={optionId(index)}
                        aria-selected={highlighted}
                        data-highlighted={highlighted ? '' : undefined}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseMove={() => highlight(index)}
                        onClick={() => choose(artifact)}
                        className="flex min-h-8.5 cursor-default items-center gap-2 rounded-lg px-2 py-1.25 text-menu outline-none select-none"
                      >
                        <HugeiconsIcon
                          aria-hidden
                          icon={KIND_ICON[kind]}
                          strokeWidth={1.9}
                          className="size-3.75 shrink-0 text-tertiary"
                        />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate font-medium text-primary">
                            {artifact.title}
                          </span>
                          {projectName && (
                            <span className="truncate text-caption text-tertiary">
                              {projectName}
                            </span>
                          )}
                        </span>
                        {modifiedAt !== null && (
                          <span className="shrink-0 text-caption tabular text-tertiary">
                            {mediumAgo(modifiedAt, now)}
                          </span>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </Popover.Popup>
          </Popover.Positioner>
        </HostPopoverTopLayer>
      </Popover.Portal>
    </Popover.Root>
  )
}
