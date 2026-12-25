import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useUiScale } from '@renderer/lib/ui-scale'
import { cn } from '@renderer/lib/utils'
import {
  extractAuthorInitials,
  markCommitAuthorAvatarFailed,
  pickAuthorPalette,
  useCommitAuthorAvatar,
} from '../commit-author-avatar'
import {
  formatCommitAuthorsList,
  formatCommitAuthorsSummary,
  type CommitAuthorPerson,
} from './commit-authors-model'

const SPREAD_GAP_PX = 4

interface CommitAuthorFaceProps {
  person: CommitAuthorPerson
  index: number
  zIndex: number
  size: 18 | 20
  projectPath?: string
  commitOid?: string
  onRemote?: boolean
  isGitHubRepo?: boolean
  lookupActive: boolean
}

const CommitAuthorFace = memo(function CommitAuthorFace({
  person,
  index,
  zIndex,
  size,
  projectPath,
  commitOid,
  onRemote,
  isGitHubRepo,
  lookupActive,
}: CommitAuthorFaceProps) {
  const { url, imageSrc } = useCommitAuthorAvatar(person.email, {
    projectPath,
    commitOid: person.commitOid ?? commitOid,
    onRemote: person.onRemote ?? onRemote,
    isGitHubRepo,
    active: lookupActive,
  })
  const initials = useMemo(
    () => extractAuthorInitials(person.name, person.email),
    [person.email, person.name],
  )
  const palette = useMemo(
    () => pickAuthorPalette(person.name, person.email),
    [person.email, person.name],
  )
  const handleError = useCallback(() => {
    markCommitAuthorAvatarFailed(url)
  }, [url])

  const showImage = imageSrc !== null
  const restOffset = index === 0 ? '0px' : index === 1 ? 'var(--kg-au-o1)' : 'var(--kg-au-o2)'

  const style = useMemo(
    () =>
      ({
        '--kg-au-i': index,
        '--kg-au-r': restOffset,
        zIndex,
        ...(showImage ? {} : { backgroundColor: palette.backgroundColor, color: palette.color }),
      }) as CSSProperties,
    [index, palette.backgroundColor, palette.color, restOffset, showImage, zIndex],
  )

  return (
    <span
      data-au-slot={index}
      data-author-avatar=""
      data-avatar-state={showImage ? 'image' : 'initials'}
      data-extra={index >= 3 ? '' : undefined}
      style={style}
      className={cn(
        'kg-au__face',
        size === 20 ? 'text-[calc(9px*var(--ui-scale))]' : 'text-[calc(8px*var(--ui-scale))]',
      )}
    >
      {showImage ? (
        <img
          src={imageSrc}
          alt=""
          draggable={false}
          decoding="async"
          onError={handleError}
          className="size-full object-cover"
        />
      ) : (
        <span className="kg-au__initials leading-none font-semibold tracking-[0.02em]">
          {initials}
        </span>
      )}
    </span>
  )
})

export interface CommitAuthorsProps {
  /** Primary author first, followed by co-authors in trailer order. */
  people: readonly CommitAuthorPerson[]
  /** 18 px in commit rows and tables; 20 px in commit details. Defaults to 18. */
  size?: 18 | 20
  /**
   * `'list'` renders only the primary author's name beside the stack (commit rows and tables).
   * `'details'` renders `"A and B"` / `"A and N others"` with a tooltip naming everyone.
   */
  mode?: 'list' | 'details'
  /** Optional repository context for host GitHub commit-author lookup on non-noreply e-mails. */
  projectPath?: string
  commitOid?: string
  /** False when the commit is local-only (skips redundant GitHub lookup). */
  onRemote?: boolean
  /** True when the repository has a GitHub remote. */
  isGitHubRepo?: boolean
  /** False for off-screen overscan rows so lookups only fire for rows in view. */
  lookupActive?: boolean
  /** Cutout ring color behind overlapping avatars (`'surface'` on lists/inline, `'bar'` on gray panels). */
  ringSurface?: 'surface' | 'bar'
  /** Allows keyboard focus on the stack itself (enable in details; keep false inside a row button). */
  focusable?: boolean
  className?: string
}

/**
 * Reusable Git commit author and co-author avatar stack with pointer hover spread (0.22 s,
 * 4 px gaps over the name without shifting sibling layout), overflow `+n` pill when wider than
 * the row, per-avatar name tooltip, reduced-motion instant spread, and accessible labels.
 */
export const CommitAuthors = memo(function CommitAuthors({
  people,
  size = 18,
  mode = 'list',
  projectPath,
  commitOid,
  onRemote,
  isGitHubRepo = false,
  lookupActive = true,
  ringSurface = 'surface',
  focusable = false,
  className,
}: CommitAuthorsProps) {
  const { t } = useTranslation('git')
  const scale = useUiScale()
  const containerRef = useRef<HTMLSpanElement | null>(null)
  const stackRef = useRef<HTMLSpanElement | null>(null)
  const [containerWidth, setContainerWidth] = useState(0)
  const [hoveredSlot, setHoveredSlot] = useState<number | null>(null)

  const count = people.length
  const isMulti = count > 1
  const needsWidthMeasure = count > 3

  useEffect(() => {
    if (!needsWidthMeasure) return
    const el = containerRef.current
    if (!el) return
    const measure = () => {
      const width = el.clientWidth
      if (width > 0) setContainerWidth(width)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [needsWidthMeasure])

  const diameter = size * scale
  const gap = SPREAD_GAP_PX * scale
  const step = diameter + gap

  const maxSlots = useMemo(() => {
    if (count <= 3 || containerWidth <= 0) return count
    return Math.max(3, Math.floor((containerWidth + gap) / step))
  }, [containerWidth, count, gap, step])

  const overflowCount = count > maxSlots ? count - (maxSlots - 1) : 0
  const visibleCount = overflowCount > 0 ? maxSlots - 1 : count
  const slotCount = overflowCount > 0 ? visibleCount + 1 : visibleCount
  const visiblePeople = useMemo(() => people.slice(0, visibleCount), [people, visibleCount])
  const overflowPeople = useMemo(
    () => (overflowCount > 0 ? people.slice(visibleCount) : []),
    [overflowCount, people, visibleCount],
  )

  const separator = t('pane.history.authors.separator')
  const allNames = useMemo(() => formatCommitAuthorsList(people, separator), [people, separator])
  const overflowNames = useMemo(
    () => formatCommitAuthorsList(overflowPeople, separator),
    [overflowPeople, separator],
  )
  const primaryName = people[0]?.name ?? ''
  const primaryEmail = people[0]?.email ?? ''
  const displayName = mode === 'details' ? formatCommitAuthorsSummary(people, t) : primaryName

  const restWidthVar = count <= 1 ? '0px' : count === 2 ? 'var(--kg-au-o1)' : 'var(--kg-au-o2)'

  const rootStyle = useMemo(
    () =>
      ({
        '--kg-au-n': slotCount,
        '--kg-au-w': restWidthVar,
        '--kg-au-spread-w': `calc(var(--kg-au-s) + ${Math.max(0, slotCount - 1)} * var(--kg-au-g) + ${overflowCount > 0 ? '10px * var(--ui-scale)' : '0px'})`,
      }) as CSSProperties,
    [overflowCount, restWidthVar, slotCount],
  )

  const handleStackPointerMove = useCallback(
    (event: PointerEvent<HTMLSpanElement>) => {
      if (needsWidthMeasure && containerRef.current) {
        const width = containerRef.current.clientWidth
        if (width > 0 && width !== containerWidth) setContainerWidth(width)
      }
      const face = event.target instanceof Element ? event.target.closest('[data-au-slot]') : null
      if (!face) {
        setHoveredSlot(null)
        return
      }
      const parsed = Number(face.getAttribute('data-au-slot'))
      setHoveredSlot(Number.isInteger(parsed) && parsed >= 0 ? parsed : null)
    },
    [containerWidth, needsWidthMeasure],
  )

  const handleStackPointerLeave = useCallback(() => {
    setHoveredSlot(null)
  }, [])

  const handleStackPointerDown = useCallback(() => {
    setHoveredSlot(null)
  }, [])

  const hoveredTooltipText = useMemo(() => {
    if (hoveredSlot === null) return null
    if (hoveredSlot < visiblePeople.length) {
      return visiblePeople[hoveredSlot]?.name ?? null
    }
    if (overflowCount > 0 && hoveredSlot === visiblePeople.length) {
      return overflowNames || null
    }
    return null
  }, [hoveredSlot, overflowCount, overflowNames, visiblePeople])

  // Position the avatar tooltip directly above the avatar's spread center so it stays steady
  // throughout the 0.22 s slide transition instead of jumping mid-frame.
  const hoveredAnchor = useMemo(() => {
    if (hoveredSlot === null) return undefined
    const slot = hoveredSlot
    return {
      getBoundingClientRect: () => {
        const stack = stackRef.current
        if (!stack) return new DOMRect(0, 0, 0, 0)
        const rect = stack.getBoundingClientRect()
        const left = rect.left + (isMulti ? slot * step : 0)
        const faceEl = stack.querySelector<HTMLElement>(`[data-au-slot="${slot}"]`)
        const width = faceEl?.offsetWidth || diameter
        return new DOMRect(left, rect.top, width, diameter)
      },
    }
  }, [diameter, hoveredSlot, isMulti, step])

  const detailsTooltipText =
    count > 1 ? allNames : primaryEmail ? `${primaryName} <${primaryEmail}>` : primaryName

  return (
    <span
      ref={containerRef}
      data-commit-authors=""
      data-size={size}
      data-ring={ringSurface}
      data-author-count={count}
      style={rootStyle}
      className={cn('kg-au', className)}
    >
      <span
        ref={stackRef}
        data-multi={isMulti ? '' : undefined}
        tabIndex={focusable ? 0 : undefined}
        aria-hidden={focusable ? undefined : true}
        aria-label={focusable ? allNames : undefined}
        onPointerMove={handleStackPointerMove}
        onPointerLeave={handleStackPointerLeave}
        onPointerDown={handleStackPointerDown}
        className="kg-au__stack"
      >
        {visiblePeople.map((person, index) => (
          <CommitAuthorFace
            key={`${person.email.toLowerCase() || person.name}:${index}`}
            person={person}
            index={index}
            zIndex={slotCount - index + 1}
            size={size}
            projectPath={projectPath}
            commitOid={commitOid}
            onRemote={onRemote}
            isGitHubRepo={isGitHubRepo}
            lookupActive={lookupActive}
          />
        ))}
        {overflowCount > 0 && (
          <span
            data-au-slot={visiblePeople.length}
            data-extra=""
            data-author-overflow={overflowCount}
            style={
              {
                '--kg-au-i': visiblePeople.length,
                '--kg-au-r': 'var(--kg-au-o2)',
                zIndex: 1,
              } as CSSProperties
            }
            className="kg-au__face kg-au__more"
          >
            +{overflowCount}
          </span>
        )}
      </span>

      <Tooltip open={hoveredTooltipText !== null}>
        <TooltipContent anchor={hoveredAnchor} side="top" sideOffset={6}>
          {hoveredTooltipText}
        </TooltipContent>
      </Tooltip>

      {mode === 'details' ? (
        <Tooltip>
          <TooltipTrigger render={<span className="kg-au__name" />}>{displayName}</TooltipTrigger>
          <TooltipContent>{detailsTooltipText}</TooltipContent>
        </Tooltip>
      ) : (
        <span className="kg-au__name">{displayName}</span>
      )}
    </span>
  )
})
