// The tools at the foot of the artifact viewer, the same for every kind: what can be done at the
// middle, how large it looks at the right. Neither moves for a card. A kind says which tools it
// has; what does not fit goes into one menu at their end, and asking an agent is always the last.

import {
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import {
  MinusSignIcon,
  MoreHorizontalIcon,
  PlusSignIcon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { fitTools } from '@shared/artifact-dock-fit'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { ViewerSlot } from './viewer-shell'
import { DockAfterContext, EDGE, useShell } from './viewer-shell-context'

/** The gap kept between the tools and the zoom beside them. */
const ZOOM_GAP = 8
/** A hairline between two groups, with its margins and the gap after it. */
const RULE = 10

/** One tool at the foot. */
export interface DockTool {
  id: string
  /** Tools of one group stand together; a hairline parts it from the next. */
  group: string
  node: ReactNode
  /** One button in its place, tried before anything folds away. */
  compact?: ReactNode
  /** The same as items of the menu it folds into; a tool without them always stays. */
  more?: MenuItem[]
}

/** Asking an agent, about what is selected or the whole. */
export interface DockAsk {
  /** The agent's name; null while none is known. */
  agent: string | null
  /** Why nothing can be asked now, which turns the button off; null or absent when it can. */
  off?: string | null
  onAsk: () => void
}

/**
 * The tools at the foot's middle. `after` stands behind Ask, for what a round of comments adds
 * there.
 */
export function ViewerDock({
  tools,
  ask,
  after = null,
}: {
  tools: ReadonlyArray<DockTool | null | false>
  ask: DockAsk | null
  after?: ReactNode
}) {
  const { t } = useTranslation('artifacts')
  const commentDock = useContext(DockAfterContext)
  const inCommentMode = commentDock?.mode === 'comment'
  const commentHasDrafts = inCommentMode && commentDock.hasDrafts
  const trailing = after ?? commentDock?.control ?? null
  const { tier, width, targets } = useShell()
  const rawTools = tools.filter((tool): tool is DockTool => !!tool)
  const commentHintText =
    commentDock?.kind === 'document'
      ? t('comments.dockHint.document')
      : commentDock?.kind === 'sheet'
        ? t('comments.dockHint.sheet')
        : commentDock?.kind === 'diagram'
          ? t('comments.dockHint.diagram')
          : t('comments.dockHint.default')
  // In Comment mode, keep only the slide pager on Slides plus the one-line hint; all other kinds
  // show only the hint and the right-hand Ask / Hand-over button so nothing shifts horizontally.
  const all: DockTool[] = inCommentMode
    ? [
        ...(commentDock.kind === 'slides' ? rawTools.filter((tool) => tool.id === 'pager') : []),
        ...(!(commentHasDrafts && tier === 'narrow')
          ? [
              {
                id: 'comment-hint',
                group: 'comment-hint',
                node: <span className="avs-dock__hint">{commentHintText}</span>,
              },
            ]
          : []),
      ]
    : rawTools
  const showAsk = ask && !commentHasDrafts
  const row = useRef<HTMLDivElement>(null)
  const widths = useRef(new Map<string, number>())
  const [folded, setFolded] = useState<readonly string[]>([])
  const [compact, setCompact] = useState(false)
  const zoom = targets.zoom
  const groups = new Set(all.map((tool) => tool.group)).size
  const ids = all
    .map((tool) => `${tool.id}${tool.compact ? '~' : ''}${tool.more ? '' : '!'}`)
    .join(' ')

  useLayoutEffect(() => {
    const el = row.current
    if (!el || width === 0) return
    const fit = (): void => {
      // A folded tool is not laid out, so it keeps the width it had when it last stood here.
      let rest = 0
      for (const child of el.children) {
        const piece = child as HTMLElement
        const id = piece.dataset.tool
        if (piece.offsetWidth === 0) continue
        if (id) widths.current.set(piece.dataset.compact ? `${id}~` : id, piece.offsetWidth)
        else if (piece.dataset.fixed !== undefined) rest += piece.offsetWidth
      }
      const side = zoom && zoom.offsetWidth > 0 ? zoom.offsetWidth + ZOOM_GAP : 0
      const button = el.offsetHeight - 8
      const fold = (small: boolean): string[] =>
        fitTools({
          tools: ids
            .split(' ')
            .filter(Boolean)
            .map((key) => {
              const id = key.replace(/[~!]/g, '')
              const known = widths.current
              return {
                id,
                width:
                  small && key.includes('~')
                    ? (known.get(`${id}~`) ?? button)
                    : (known.get(id) ?? 0),
                stays: key.endsWith('!'),
              }
            }),
          room: width - 2 * (EDGE + side),
          rest: rest + groups * RULE + 8,
          more: el.offsetHeight + 16,
        })
      const whole = fold(false)
      const small = whole.length > 0 && ids.includes('~')
      const next = small ? fold(true) : whole
      setCompact(small)
      setFolded((was) => (was.join(' ') === next.join(' ') ? was : next))
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    if (zoom) observer.observe(zoom)
    return () => observer.disconnect()
  }, [width, ids, groups, zoom])

  const shown = all.filter((tool) => !folded.includes(tool.id))
  const less = all.filter((tool) => folded.includes(tool.id))
  const lessItems = less.flatMap((tool, i) =>
    (tool.more ?? []).map((item, at) =>
      at === 0 && i > 0 && less[i - 1]!.group !== tool.group ? { ...item, divider: true } : item,
    ),
  )
  if (all.length === 0 && !showAsk && !trailing) return null
  const askLabel = ask?.agent ? t('sheet.ask', { agent: ask.agent }) : t('ask.whole')
  return (
    <ViewerSlot slot="dock">
      <div
        ref={row}
        role="toolbar"
        aria-label={t('tools.label')}
        className="avs-dock"
        // A press on a tool keeps the selection it is about.
        onMouseDown={(event) => {
          if ((event.target as HTMLElement).closest('.avs-dock__btn')) event.preventDefault()
        }}
      >
        {all.map((tool) => {
          const at = shown.indexOf(tool)
          const hidden = at < 0
          const rule = at > 0 && shown[at - 1]!.group !== tool.group
          return (
            <Fragment key={tool.id}>
              {rule && <DockRule />}
              <span
                data-tool={tool.id}
                data-compact={(compact && !!tool.compact) || undefined}
                className="avs-dock__tool"
                hidden={hidden}
              >
                {compact && tool.compact ? tool.compact : tool.node}
              </span>
            </Fragment>
          )
        })}
        {lessItems.length > 0 && (
          <DockMenu
            label={t('tools.more')}
            icon={MoreHorizontalIcon}
            items={lessItems}
            align="end"
          />
        )}
        {showAsk && (
          <>
            {all.length > 0 && <DockRule />}
            <span data-fixed="" className="avs-dock__tool">
              <DockButton
                label={askLabel}
                icon={SparklesIcon}
                hint={ask.off ?? undefined}
                disabled={!!ask.off}
                onClick={ask.onAsk}
              >
                {tier === 'narrow'
                  ? null
                  : tier === 'wide' && ask.agent
                    ? askLabel
                    : t('ask.short')}
              </DockButton>
            </span>
          </>
        )}
        {trailing && (
          <>
            {!showAsk && all.length > 0 && <DockRule />}
            <span data-fixed="" className="avs-dock__tool">
              {trailing}
            </span>
          </>
        )}
      </div>
    </ViewerSlot>
  )
}

/**
 * How large the content looks, at the foot's right: smaller, the size with its menu, larger.
 * Below wide only the size stands there, and under 480 px it is in the bar's More.
 */
export function ViewerZoom({
  label,
  name,
  items,
  onStep,
  disabled = false,
}: {
  /** The size now, such as "100%". */
  label: string
  /** What it sizes, for a screen reader and More. */
  name: string
  items: MenuItem[]
  /** One size down or up; without it only the menu sizes. */
  onStep?: (direction: 1 | -1) => void
  disabled?: boolean
}) {
  const { t } = useTranslation('artifacts')
  const { tier, tight, setFoldedZoom } = useShell()
  const latest = useRef(items)
  useEffect(() => {
    latest.current = items
  })
  // The bar's More draws these: it hears of them only when what they say changes.
  const said = items.map((item) => `${item.label}\t${item.checked ? 1 : 0}`).join('\n')
  useEffect(() => {
    if (!tight || disabled) return
    setFoldedZoom({
      label: `${name} · ${label}`,
      items: latest.current.map((item, i) => ({
        ...item,
        onSelect: () => latest.current[i]?.onSelect?.(),
      })),
    })
    return () => setFoldedZoom(null)
  }, [tight, disabled, label, name, said, setFoldedZoom])
  if (tight) return null
  const wide = tier === 'wide'
  return (
    <ViewerSlot slot="zoom">
      <div role="group" aria-label={name} className="avs-dock">
        {wide && onStep && (
          <DockButton
            label={t('canvas.zoomOut')}
            icon={MinusSignIcon}
            disabled={disabled}
            onClick={() => onStep(-1)}
          />
        )}
        <DockMenu label={`${name}: ${label}`} items={items} align="end" disabled={disabled}>
          <span className="avs-dock__pct">{label}</span>
        </DockMenu>
        {wide && onStep && (
          <DockButton
            label={t('canvas.zoomIn')}
            icon={PlusSignIcon}
            disabled={disabled}
            onClick={() => onStep(1)}
          />
        )}
      </div>
    </ViewerSlot>
  )
}

/** A tool: an icon, with its words in a tooltip, or its words beside it. */
export function DockButton({
  label,
  hint,
  icon,
  pressed,
  disabled,
  children,
  onClick,
}: {
  label: string
  /** More than the label in its tooltip, such as how far it is scaled down. */
  hint?: string
  icon?: IconSvgElement
  pressed?: boolean
  disabled?: boolean
  /** Words shown beside the icon, where there is room. */
  children?: ReactNode
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-label={children ? undefined : label}
      title={hint ?? label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className="avs-dock__btn"
      data-text={children ? '' : undefined}
    >
      {icon && <Icon icon={icon} size={16} stroke={1.9} />}
      {children}
    </button>
  )
}

/** A tool that opens a menu over itself. */
export function DockMenu({
  label,
  icon,
  items,
  align = 'start',
  title,
  disabled,
  children,
}: {
  label: string
  icon?: IconSvgElement
  items: MenuItem[]
  align?: 'start' | 'end'
  title?: string
  disabled?: boolean
  children?: ReactNode
}) {
  return (
    <Dropdown
      side="top"
      align={align}
      items={items}
      title={title}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          aria-label={label}
          title={label}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={disabled}
          onClick={toggle}
          className="avs-dock__btn"
          data-text={children ? '' : undefined}
        >
          {icon && <Icon icon={icon} size={16} stroke={1.9} />}
          {children}
        </button>
      )}
    />
  )
}

/** A hairline between two groups of tools. */
export function DockRule() {
  return <span aria-hidden className="avs-dock__rule" />
}
