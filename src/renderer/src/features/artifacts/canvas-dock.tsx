// The floating controls and dock of the canvas editor: the bottom tools in View and Edit mode,
// zoom menu, single-frame action row, multi-selection floating bar, and agent writing flag.

import type { ReactNode } from 'react'
import {
  AiMagicIcon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowReloadHorizontalIcon,
  ArrowRight01Icon,
  Delete02Icon,
  Download04Icon,
  GridViewIcon,
  Link01Icon,
  MoreHorizontalIcon,
  PlayIcon,
  PlusSignIcon,
  Redo02Icon,
  SlidersHorizontalIcon,
  SparklesIcon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { artifactLink } from '@shared/artifact-links'
import type { Box, CanvasPage } from '@shared/canvas-doc'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Kbd } from '@renderer/components/ui/kbd'
import { toast } from '@renderer/components/ui/toast'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { copyOrTell } from '@renderer/lib/clipboard'
import { formatShortcut } from '@renderer/lib/platform'
import type { FitMode } from '@renderer/stores/artifact-viewer'
import { addFrameMenuItems, type FramePreset } from './canvas-arrange'
import { useCanvasState, type CanvasControls } from './canvas-controls'
import { compareTool, type CompareSwitch } from './compare-dock'
import { fitItems } from './fit-items'
import { type SaveState } from './tool-parts'
import { DockButton, DockMenu, ViewerDock, ViewerZoom, type DockAsk } from './viewer-dock'
import { useBarSave, useShell } from './viewer-shell-context'

/** The most room the selected frame's bar takes over the frame, in screen pixels: wide, narrow, up. */
const FBAR_WIDE = 380
const FBAR_NARROW = 220
const FBAR_RISE = 70

/** What a page's actions do, from the editor. */
export interface DocPageActions {
  download: ((page: CanvasPage) => void) | null
  present: (page: CanvasPage) => void
  handOff: (ids: string[]) => void
}

/** The bar over frames selected together: count, Tidy in Edit mode, and Ask. */
export function FrameBar({
  box,
  frames,
  readOnly,
  editMode,
  compact,
  controls,
  faulted,
  actions,
  agent = null,
  onTidy,
}: {
  box: Box
  frames: CanvasPage[]
  readOnly: boolean
  editMode: boolean
  /** Narrow: the bar is as short as it gets, so it fits over a frame in the side panel. */
  compact: boolean
  controls: CanvasControls
  /** The other frames that cannot show, whose marks the bar leaves in sight. */
  faulted: readonly Box[]
  actions: DocPageActions
  /** Name of the target agent, matching the bottom dock's Ask button wording. */
  agent?: string | null
  onTidy?: () => void
}) {
  const { t } = useTranslation('artifacts')
  const { zoom } = useCanvasState(controls)
  const askLabel = agent ? t('sheet.ask', { agent }) : t('ask.whole')
  const askWords = compact ? t('ask.short') : agent ? askLabel : t('ask.short')
  // Over the selection, the bar would cover a frame that cannot show: it goes under instead.
  const below = faulted.some(
    (p) =>
      p.x < box.x + (compact ? FBAR_NARROW : FBAR_WIDE) / zoom &&
      p.x + p.width > box.x &&
      p.y < box.y &&
      p.y + p.height > box.y - FBAR_RISE / zoom,
  )
  return (
    <div
      className="k-ce-fbar"
      onPointerDown={(event) => event.stopPropagation()}
      data-below={below ? '' : undefined}
      style={{
        left: box.x,
        top: below
          ? `calc(${box.y + box.height}px + 8px * var(--unscale))`
          : `calc(${box.y}px - 30px * var(--unscale))`,
      }}
    >
      <span className="k-ce-fbar__count">{t('frame.count', { count: frames.length })}</span>
      {editMode && !readOnly && onTidy && (
        <BarAct label={t('canvas.arrange.tidy')} icon={GridViewIcon} onClick={onTidy}>
          {t('canvas.arrange.tidy')}
        </BarAct>
      )}
      {!readOnly && (
        <BarAct
          label={askLabel}
          icon={SparklesIcon}
          onClick={() => actions.handOff(frames.map((f) => f.id))}
        >
          {askWords}
        </BarAct>
      )}
    </div>
  )
}

/**
 * A frame's actions at the end of its own name row while it is selected alone: Open, Present,
 * Copy link and the rest under More, so nothing floats over the frames around it.
 */
export function FrameActs({
  artifactId,
  frame,
  readOnly,
  editMode,
  tweaks,
  actions,
  onRetry,
  onOpen,
  onTweak,
  onDelete,
}: {
  artifactId: string
  frame: CanvasPage
  readOnly: boolean
  editMode: boolean
  tweaks: boolean
  actions: DocPageActions
  /** Loads the frame again, when it could not show. */
  onRetry: (() => void) | null
  onOpen: () => void
  onTweak: () => void
  onDelete?: () => void
}) {
  const { t } = useTranslation('artifacts')
  const copyLink = () => {
    void copyOrTell(artifactLink(artifactId, { kind: 'frame', id: frame.id }), () =>
      toast(t('frame.linkCopied', { name: frame.name })),
    )
  }
  const more: MenuItem[] = [
    ...(onRetry
      ? [{ label: t('viewer.retry'), icon: ArrowReloadHorizontalIcon, onSelect: onRetry }]
      : []),
    ...(editMode && !readOnly
      ? [{ label: t('canvas.presentFrom'), icon: PlayIcon, onSelect: () => actions.present(frame) }]
      : []),
    ...(!readOnly
      ? [{ label: t('frame.ask'), icon: AiMagicIcon, onSelect: () => actions.handOff([frame.id]) }]
      : []),
    ...(!readOnly && !editMode && tweaks
      ? [{ label: t('board.page.tweak'), icon: SlidersHorizontalIcon, onSelect: onTweak }]
      : []),
    ...(actions.download
      ? [
          {
            label: t('canvas.downloadPng'),
            icon: Download04Icon,
            onSelect: () => actions.download?.(frame),
          },
        ]
      : []),
    ...(editMode && !readOnly && onDelete
      ? [
          {
            label: t('canvas.arrange.delete'),
            icon: Delete02Icon,
            danger: true,
            divider: true,
            shortcut: '⌫',
            onSelect: onDelete,
          },
        ]
      : []),
  ]
  return (
    <span className="k-ce-acts" onPointerDown={(event) => event.stopPropagation()}>
      <button
        type="button"
        className="k-ce-acts__btn"
        data-primary=""
        title={t('frame.open')}
        onClick={onOpen}
      >
        {t('frame.open')}
        <kbd className="k-ce-acts__kbd" aria-hidden>
          ↵
        </kbd>
      </button>
      {editMode && !readOnly ? (
        <button
          type="button"
          className="k-ce-acts__btn"
          aria-label={t('canvas.props.title')}
          title={t('canvas.props.title')}
          onClick={onTweak}
        >
          <HugeiconsIcon icon={SlidersHorizontalIcon} size={16} strokeWidth={1.9} />
        </button>
      ) : (
        <button
          type="button"
          className="k-ce-acts__btn"
          aria-label={t('canvas.presentFrom')}
          title={t('canvas.presentFrom')}
          onClick={() => actions.present(frame)}
        >
          <HugeiconsIcon icon={PlayIcon} size={16} strokeWidth={1.9} />
        </button>
      )}
      <button
        type="button"
        className="k-ce-acts__btn"
        aria-label={t('frame.copyLink')}
        title={t('frame.copyLink')}
        onClick={copyLink}
      >
        <HugeiconsIcon icon={Link01Icon} size={16} strokeWidth={1.9} />
      </button>
      {more.length > 0 && (
        <Dropdown
          side="bottom"
          align="end"
          items={more}
          trigger={({ open, toggle }) => (
            <button
              type="button"
              className="k-ce-acts__btn"
              aria-label={t('frame.more', { name: frame.name })}
              title={t('viewer.more')}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={toggle}
            >
              <HugeiconsIcon icon={MoreHorizontalIcon} size={16} strokeWidth={1.9} />
            </button>
          )}
        />
      )}
    </span>
  )
}

function BarAct({
  label,
  icon,
  primary,
  children,
  onClick,
}: {
  label: string
  icon?: IconSvgElement
  primary?: boolean
  children?: ReactNode
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="k-ce-fbar__btn"
      data-primary={primary ? '' : undefined}
      aria-label={children ? undefined : label}
      title={label}
      onClick={onClick}
    >
      {icon && <HugeiconsIcon icon={icon} size={16} strokeWidth={1.9} />}
      {children}
    </button>
  )
}

export interface CanvasArrangeDock {
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  save: SaveState | null
  onRetrySave: () => void
  onAddFrame: (preset: FramePreset) => void
  canTidy: boolean
  onTidy: () => void
}

/** The tools under a canvas: arrange tools in Edit mode, or frame pager and tweaks in View mode. */
export function CanvasTools({
  opened,
  frames,
  arrange,
  tweaks,
  compare,
  ask,
}: {
  opened: {
    where: string
    first: boolean
    last: boolean
    onStep: (step: 1 | -1) => void
    onBack: () => void
  } | null
  /** The whole page's frames, walked one by one; `at` is the only one selected, from 0. */
  frames: { count: number; at: number | null; onStep: (step: 1 | -1) => void } | null
  /** Present on the whole page in Edit mode: Undo, Redo, SaveChip, Add frame, Tidy. */
  arrange: CanvasArrangeDock | null
  tweaks: { open: boolean; toggle: () => void; label?: string } | null
  compare: CompareSwitch | null
  ask: DockAsk | null
}) {
  const { t } = useTranslation('artifacts')
  const { tier } = useShell()
  useBarSave(arrange?.save ?? null, () => arrange?.onRetrySave())
  const addItems = arrange ? addFrameMenuItems(t, arrange.onAddFrame) : []
  const undoShortcut = formatShortcut('Mod+Z')
  const redoShortcut = formatShortcut('Mod+Shift+Z')
  const undoLabel = `${t('board.undo')} ${undoShortcut}`
  const redoLabel = `${t('board.redo')} ${redoShortcut}`
  const propsLabel = tweaks?.label ?? t('board.top.tweaks')

  return (
    <ViewerDock
      ask={ask}
      tools={[
        ...(arrange
          ? [
              {
                id: 'undo',
                group: 'save',
                node: (
                  <DockButton
                    label={t('board.undo')}
                    hint={undoLabel}
                    icon={Undo02Icon}
                    disabled={!arrange.canUndo}
                    onClick={arrange.onUndo}
                  />
                ),
                more: [
                  {
                    label: t('board.undo'),
                    icon: Undo02Icon,
                    disabled: !arrange.canUndo,
                    shortcut: undoShortcut,
                    onSelect: arrange.onUndo,
                  },
                ],
              },
              {
                id: 'redo',
                group: 'save',
                node: (
                  <DockButton
                    label={t('board.redo')}
                    hint={redoLabel}
                    icon={Redo02Icon}
                    disabled={!arrange.canRedo}
                    onClick={arrange.onRedo}
                  />
                ),
                more: [
                  {
                    label: t('board.redo'),
                    icon: Redo02Icon,
                    disabled: !arrange.canRedo,
                    shortcut: redoShortcut,
                    onSelect: arrange.onRedo,
                  },
                ],
              },
              {
                id: 'addFrame',
                group: 'arrange',
                node: (
                  <DockMenu
                    label={t('canvas.arrange.addFrame')}
                    icon={PlusSignIcon}
                    items={addItems}
                  >
                    {tier === 'wide' ? (
                      <>
                        {t('canvas.arrange.addFrame')}
                        <Icon icon={ArrowDown01Icon} size={12} />
                      </>
                    ) : null}
                  </DockMenu>
                ),
                compact: (
                  <DockMenu
                    label={t('canvas.arrange.addFrame')}
                    icon={PlusSignIcon}
                    items={addItems}
                  />
                ),
                more: [
                  {
                    label: t('canvas.arrange.addFrame'),
                    icon: PlusSignIcon,
                    submenu: addItems,
                  },
                ],
              },
              {
                id: 'tidy',
                group: 'arrange',
                node: (
                  <DockButton
                    label={t('canvas.arrange.tidy')}
                    icon={GridViewIcon}
                    disabled={!arrange.canTidy}
                    onClick={arrange.onTidy}
                  >
                    {tier === 'wide' ? t('canvas.arrange.tidy') : null}
                  </DockButton>
                ),
                compact: (
                  <DockButton
                    label={t('canvas.arrange.tidy')}
                    icon={GridViewIcon}
                    disabled={!arrange.canTidy}
                    onClick={arrange.onTidy}
                  />
                ),
                more: [
                  {
                    label: t('canvas.arrange.tidy'),
                    icon: GridViewIcon,
                    disabled: !arrange.canTidy,
                    onSelect: arrange.onTidy,
                  },
                ],
              },
            ]
          : []),
        !arrange &&
          frames && {
            id: 'frames',
            group: 'pager',
            node: (
              <>
                <DockButton
                  label={t('canvas.previousFrame')}
                  icon={ArrowLeft01Icon}
                  disabled={frames.at === 0}
                  onClick={() => frames.onStep(-1)}
                />
                {/* As wide as the longer of the two, so walking the frames moves nothing. */}
                <span className="avs-dock__count avs-dock__either" aria-live="polite">
                  <span hidden={frames.at !== null}>
                    {t('pages.frames', { count: frames.count })}
                  </span>
                  <span hidden={frames.at === null}>
                    {t('canvas.counter', { number: (frames.at ?? 0) + 1, count: frames.count })}
                  </span>
                </span>
                <DockButton
                  label={t('canvas.nextFrame')}
                  icon={ArrowRight01Icon}
                  disabled={frames.at === frames.count - 1}
                  onClick={() => frames.onStep(1)}
                />
              </>
            ),
          },
        opened && {
          id: 'pager',
          group: 'pager',
          node: (
            <>
              <DockButton
                label={t('canvas.previous')}
                icon={ArrowLeft01Icon}
                disabled={opened.first}
                onClick={() => opened.onStep(-1)}
              />
              <span className="avs-dock__count">{opened.where}</span>
              <DockButton
                label={t('canvas.next')}
                icon={ArrowRight01Icon}
                disabled={opened.last}
                onClick={() => opened.onStep(1)}
              />
            </>
          ),
        },
        opened && {
          id: 'back',
          group: 'back',
          node: (
            <DockButton label={t('frame.back')} onClick={opened.onBack}>
              {tier === 'narrow' ? t('frame.backShort') : t('frame.back')}
              {tier === 'wide' && <Kbd>Esc</Kbd>}
            </DockButton>
          ),
        },
        compare && compareTool(compare, t),
        tweaks && {
          id: 'tweaks',
          group: arrange ? 'arrange' : 'tweaks',
          node: (
            <DockButton
              label={propsLabel}
              icon={SlidersHorizontalIcon}
              pressed={tweaks.open}
              onClick={tweaks.toggle}
            >
              {arrange && tier === 'wide' ? propsLabel : null}
            </DockButton>
          ),
          ...(arrange
            ? {
                compact: (
                  <DockButton
                    label={propsLabel}
                    icon={SlidersHorizontalIcon}
                    pressed={tweaks.open}
                    onClick={tweaks.toggle}
                  />
                ),
              }
            : {}),
          more: [
            {
              label: propsLabel,
              icon: SlidersHorizontalIcon,
              checked: tweaks.open || undefined,
              onSelect: tweaks.toggle,
            },
          ],
        },
      ]}
    />
  )
}

/** The canvas's zoom; an opened frame has the ways it can fit the view instead. */
export function CanvasZoom({
  controls,
  fit,
  onFit,
  onZoom,
  onWidth,
  onScale,
}: {
  controls: CanvasControls
  /** How the opened frame fits; null while none is open. */
  fit: FitMode | null
  onFit: (fit: FitMode) => void
  onZoom: (direction: 1 | -1) => void
  onWidth: () => void
  onScale: (zoom: number) => void
}) {
  const { t } = useTranslation('artifacts')
  const { zoom } = useCanvasState(controls)
  const label = t('canvas.zoom', { percent: Math.round(zoom * 100) })
  if (fit !== null) {
    return (
      <ViewerZoom label={label} name={t('reading.fit.label')} items={fitItems(fit, onFit, t)} />
    )
  }
  return (
    <ViewerZoom
      label={label}
      name={t('tools.zoom')}
      onStep={onZoom}
      items={[
        { label: t('canvas.fitWidth'), onSelect: onWidth },
        ...[0.5, 1, 2].map((z, i) => ({
          label: t('canvas.zoom', { percent: z * 100 }),
          divider: i === 0,
          checked: Math.round(zoom * 100) === z * 100,
          onSelect: () => onScale(z),
        })),
      ]}
    />
  )
}

/**
 * The name flag of the agent writing a frame, on the frame's top right edge after its label's
 * marks: the turn's dots while its call writes the frame, its mark and name.
 */
export function FrameFlag({
  writer,
  live,
}: {
  writer: { name: string; mark: ReactNode }
  live: boolean
}) {
  return (
    <span className="k-agf-flag k-ce-label__flag" data-idle={live ? undefined : ''}>
      {live && <TurnDots phase="working" className="text-(--on-fill)" />}
      <span aria-hidden className="k-agf-mark">
        {writer.mark}
      </span>
      {writer.name}
    </span>
  )
}
