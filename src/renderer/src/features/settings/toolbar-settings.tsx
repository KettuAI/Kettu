import { useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Bug01Icon,
  DragDropVerticalIcon,
  MoreHorizontalIcon,
  PuzzleIcon,
  SidebarLeftIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { isPluginSlotKey } from '@shared/plugin-slot-key'
import {
  DEFAULT_TOOLBAR_HIDDEN,
  DEFAULT_TOOLBAR_LEFT,
  DEFAULT_TOOLBAR_RIGHT,
  isDefaultToolbar,
  isKettuToolbarItem,
  type ToolbarHideableItem,
  type ToolbarItem,
} from '@shared/settings'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  activityDotToneClass,
  canCustomizeToolbarPin,
  TOOLBAR_ITEM_ICON,
  toolbarItemThere,
  toolbarRow,
  useToolbarStore,
} from '@renderer/features/shell/toolbar-model'
import {
  activityButtonTone,
  type ActivityBucket,
} from '@renderer/features/sidebar/activity-sessions'
import { SortableGroup, SortableList } from '@renderer/features/sidebar/sortable-list'
import { useActivityCounts } from '@renderer/features/sidebar/use-activity-sessions'
import type { PluginEntry } from '@renderer/features/slots/entry'
import { useToolbarEntries, withOffered } from '@renderer/features/slots/toolbar-slot'
import { isMac, isWeb } from '@renderer/lib/platform'
import {
  computeToolbarFold,
  reorderToolbarLists,
  TOOLBAR_RIGHT_DIVIDER,
  type ToolbarFoldItem,
  type ToolbarSortEntry,
} from '@renderer/lib/toolbar-fold'
import { cn } from '@renderer/lib/utils'
import { useWindowFullScreen } from '@renderer/lib/window-fullscreen'
import { useDebugStore } from '@renderer/stores/debug'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, SetButton, SettingSwitch } from './controls'
import { rowText, type RowDef } from './model'
import { RowGroup, RowShell } from './rows'
import { useApply } from './use-apply'

type Plugins = ReadonlyMap<ToolbarItem, PluginEntry>

const useAppearance = () => useHostScope().useSettingsStore((s) => s.settings.appearance)

function outerWidth(el: HTMLElement): number {
  const style = getComputedStyle(el)
  const left = parseFloat(style.marginLeft) || 0
  const right = parseFloat(style.marginRight) || 0
  return el.getBoundingClientRect().width + left + right
}

/**
 * Settings > Appearance > Toolbar: live preview at the current sidebar width, Left section
 * (fixed Sidebar toggle, fixed-position Back and Forward, movable left buttons), Right section
 * divider, movable right buttons, and Restore default. Dragging past the Right divider moves a
 * button across sides.
 */
export function ToolbarCard({ rows }: { rows: RowDef[] }) {
  const { t } = useTranslation('settings')
  const appearance = useAppearance()
  const plugins = useToolbarEntries()
  const { toolbarLeft, toolbarRight, toolbarHidden } = withOffered(appearance, plugins)
  const [apply, error] = useApply()
  const [dragPreview, setDragPreview] = useState<{ from: number; to: number } | null>(null)

  const rowById = new Map(rows.map((row) => [row.id, row]))
  const labelOf = (id: 'toggle' | ToolbarHideableItem): string => {
    const row = rowById.get(toolbarRow(id))
    if (row) return rowText(row).name
    return isPluginSlotKey(id) ? id : t(`appearance.toolbar.items.${id}`)
  }

  const keep = (item: ToolbarItem): boolean => toolbarItemThere(item, plugins)
  const visibleLeft = toolbarLeft.filter(keep)
  const visibleRight = toolbarRight.filter(keep)
  const entries: ToolbarSortEntry[] = [...visibleLeft, TOOLBAR_RIGHT_DIVIDER, ...visibleRight]

  const previewSides = dragPreview
    ? reorderToolbarLists(toolbarLeft, toolbarRight, dragPreview.from, dragPreview.to, keep)
    : { toolbarLeft, toolbarRight }

  const move = (from: number, to: number) => {
    const next = reorderToolbarLists(toolbarLeft, toolbarRight, from, to, keep)
    apply({ appearance: { ...next, toolbarHidden } })
  }

  const toggleItem = (id: ToolbarHideableItem, shown: boolean) => {
    // The first choice about a plugin's button puts it into the lists.
    const now = isPluginSlotKey(id) ? { toolbarLeft, toolbarRight, toolbarHidden } : appearance
    const others = now.toolbarHidden.filter((entry) => entry !== id)
    apply({
      appearance: {
        toolbarLeft: now.toolbarLeft,
        toolbarRight: now.toolbarRight,
        toolbarHidden: shown ? others : [...others, id],
      },
    })
  }

  const restore = () => {
    apply({
      appearance: {
        toolbarLeft: [...DEFAULT_TOOLBAR_LEFT],
        toolbarRight: [...DEFAULT_TOOLBAR_RIGHT],
        toolbarHidden: [...DEFAULT_TOOLBAR_HIDDEN],
      },
    })
  }

  const leftNote = t(
    isMac && !isWeb ? 'appearance.toolbar.leftNote' : 'appearance.toolbar.leftNoteBand',
  )
  const historyName = labelOf('history')
  const toggleName = labelOf('toggle')

  return (
    <RowGroup>
      <RowShell>
        <div className="ui-sg-row k-tb-preview-row">
          <ToolbarPreview
            left={previewSides.toolbarLeft}
            right={previewSides.toolbarRight}
            hidden={toolbarHidden}
            plugins={plugins}
          />
          <span className="k-tb-preview-note">{t('appearance.toolbar.previewNote')}</span>
        </div>
      </RowShell>
      <div className="flex shrink-0 flex-col k-sort-rows">
        <div className="k-sort-row k-tb-zone-row">
          <div className="k-row">
            <div className="ui-sg-row k-tb-zone">
              <b>{t('appearance.toolbar.left')}</b>
              <span>{leftNote}</span>
            </div>
          </div>
        </div>
        <div className="k-sort-row">
          <RowShell id={toolbarRow('toggle')}>
            <div className="ui-sg-row k-sort-line">
              <span className="k-sort-gap" aria-hidden />
              <span className="k-sort-icon" aria-hidden>
                <Icon icon={SidebarLeftIcon} size={16} />
              </span>
              <span className="ui-sg-label">
                <b>{toggleName}</b>
              </span>
              <span className="ui-sg-control">
                <span className="k-tb-always">{t('appearance.toolbar.alwaysShown')}</span>
              </span>
            </div>
          </RowShell>
        </div>
        <div className="k-sort-row">
          <RowShell id={toolbarRow('history')}>
            <div className="ui-sg-row k-sort-line">
              <span className="k-sort-gap" aria-hidden />
              <span className="k-sort-icon" aria-hidden>
                <span className="k-tb-pair">
                  <Icon icon={ArrowLeft01Icon} size={16} stroke={1.6} />
                  <Icon icon={ArrowRight01Icon} size={16} stroke={1.6} />
                </span>
              </span>
              <span className="ui-sg-label">
                <b>{historyName}</b>
              </span>
              <span className="ui-sg-control">
                <SettingSwitch
                  label={historyName}
                  checked={!toolbarHidden.includes('history')}
                  onChange={(shown) => toggleItem('history', shown)}
                />
              </span>
            </div>
          </RowShell>
        </div>
      </div>
      <SortableList className="k-sort-rows" onMove={move} onPreview={setDragPreview}>
        {entries.map((entry, index) => {
          if (entry === TOOLBAR_RIGHT_DIVIDER) {
            return (
              <SortableGroup
                key={TOOLBAR_RIGHT_DIVIDER}
                id={TOOLBAR_RIGHT_DIVIDER}
                index={index}
                disabled={{ draggable: true, droppable: false }}
                className="k-sort-row k-tb-zone-row"
              >
                {() => (
                  <div className="k-row">
                    <div className="ui-sg-row k-tb-zone">
                      <b>{t('appearance.toolbar.right')}</b>
                      <span>{t('appearance.toolbar.rightNote')}</span>
                    </div>
                  </div>
                )}
              </SortableGroup>
            )
          }
          const name = labelOf(entry)
          return (
            <SortableGroup
              key={entry}
              id={entry}
              index={index}
              disabled={false}
              className="k-sort-row"
            >
              {(handleRef) => (
                <RowShell id={toolbarRow(entry)}>
                  <ToolbarItemLine
                    icon={toolbarIcon(entry, plugins)}
                    name={name}
                    from={plugins.get(entry)?.plugin.title}
                    shown={!toolbarHidden.includes(entry)}
                    handleRef={handleRef}
                    onShow={(shown) => toggleItem(entry, shown)}
                  />
                </RowShell>
              )}
            </SortableGroup>
          )
        })}
      </SortableList>
      <RowShell>
        <div className="ui-sg-row k-sort-restore">
          <SetButton
            disabled={isDefaultToolbar(appearance, { includePin: canCustomizeToolbarPin })}
            onClick={restore}
          >
            {t('appearance.toolbar.restore')}
          </SetButton>
          <ControlError error={error} />
        </div>
      </RowShell>
    </RowGroup>
  )
}

const toolbarIcon = (item: ToolbarItem, plugins: Plugins): IconSvgElement =>
  isKettuToolbarItem(item) ? TOOLBAR_ITEM_ICON[item] : (plugins.get(item)?.icon ?? PuzzleIcon)

function ToolbarItemLine({
  icon,
  name,
  from,
  shown,
  handleRef,
  onShow,
}: {
  icon: IconSvgElement
  name: string
  /** The plugin whose button it is. */
  from?: string
  shown: boolean
  handleRef: (element: Element | null) => void
  onShow: (shown: boolean) => void
}) {
  const { t } = useTranslation('settings')
  const moveLabel = t('appearance.toolbar.move', { name })
  return (
    <div className="ui-sg-row k-sort-line">
      <button
        ref={handleRef}
        type="button"
        className="k-sort-handle"
        aria-label={moveLabel}
        title={moveLabel}
      >
        <Icon icon={DragDropVerticalIcon} size={16} />
      </button>
      <span className="k-sort-icon" aria-hidden>
        <Icon icon={icon} size={16} />
      </span>
      <span className="ui-sg-label">
        <b>{name}</b>
        {from && <small>{from}</small>}
      </span>
      <span className="ui-sg-control">
        <SettingSwitch label={name} checked={shown} onChange={onShow} />
      </span>
    </div>
  )
}

/**
 * Live 1:1 preview of the toolbar row at the user's current sidebar width, running the same fold
 * computation so overflowing configurations show the More button here too.
 */
function ToolbarPreview({
  left,
  right,
  hidden,
  plugins,
}: {
  left: readonly ToolbarItem[]
  right: readonly ToolbarItem[]
  hidden: readonly ToolbarHideableItem[]
  plugins: Plugins
}) {
  const sidebarWidth = useToolbarStore((s) => s.sidebarWidth)
  const pinned = useAppearance().alwaysOnTop
  const zoom = useAppearance().zoom
  const debug = useDebugStore((s) => s.status.on)
  const fullScreen = useWindowFullScreen()
  const counts = useActivityCounts()
  const activityTone = activityButtonTone(counts)

  const hiddenSet = new Set<ToolbarHideableItem>(hidden)
  const showHistory = !hiddenSet.has('history')
  const shows = (id: ToolbarItem) => toolbarItemThere(id, plugins) && !hiddenSet.has(id)
  const activeLeft = left.filter(shows)
  const activeRight = right.filter(shows)
  const leftKey = activeLeft.join(',')
  const rightKey = activeRight.join(',')

  const [folded, setFolded] = useState<readonly ToolbarItem[]>([])
  const rootRef = useRef<HTMLDivElement>(null)
  const widthCacheRef = useRef(new Map<string, number>())
  const moreWidthRef = useRef(0)
  const lastZoomRef = useRef(zoom)
  const unfoldedKeyRef = useRef<string | null>(null)

  useLayoutEffect(() => {
    if (lastZoomRef.current !== zoom) {
      lastZoomRef.current = zoom
      widthCacheRef.current.clear()
      moreWidthRef.current = 0
      unfoldedKeyRef.current = null
    }
  }, [zoom])

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const side = root.querySelector<HTMLElement>('.k-tb-preview__side')
    const tools = root.querySelector<HTMLElement>('.ui-as-corner__tools')
    const head = root.querySelector<HTMLElement>('.k-tb-preview__head')
    const acts = head?.querySelector<HTMLElement>('.kettu-side-head-actions') ?? null
    if (!side || !tools || !head) return

    const leftIds = leftKey ? (leftKey.split(',') as ToolbarItem[]) : []
    const rightIds = rightKey ? (rightKey.split(',') as ToolbarItem[]) : []
    const cache = widthCacheRef.current

    let fixedLeftWidth = 0
    for (const child of Array.from(tools.children)) {
      if (!(child instanceof HTMLElement)) continue
      const id = child.dataset.toolbarItem
      const w = outerWidth(child)
      if (w <= 0) continue
      if (id) cache.set(`left:${id}`, w)
      else fixedLeftWidth += w
    }

    if (acts) {
      for (const child of Array.from(acts.children)) {
        if (!(child instanceof HTMLElement)) continue
        const w = child.getBoundingClientRect().width
        if (w <= 0) continue
        if (child.hasAttribute('data-toolbar-more')) moreWidthRef.current = w
        else if (child.dataset.toolbarItem) cache.set(`right:${child.dataset.toolbarItem}`, w)
      }
    }

    if (moreWidthRef.current <= 0) {
      const toggle = tools.querySelector<HTMLElement>('[data-sidebar-toggle]')
      const fallback = toggle?.getBoundingClientRect().width ?? 0
      if (fallback > 0) moreWidthRef.current = fallback
    }

    const configKey = `${leftKey}|${rightKey}|${showHistory ? 1 : 0}|${zoom}|${sidebarWidth}`
    const missing =
      leftIds.some((id) => !cache.has(`left:${id}`)) ||
      rightIds.some((id) => !cache.has(`right:${id}`))
    if (missing && folded.length > 0 && unfoldedKeyRef.current !== configKey) {
      unfoldedKeyRef.current = configKey
      setFolded([])
      return
    }

    const moreWidth = moreWidthRef.current
    if (moreWidth <= 0) return

    const sidePadRight = parseFloat(getComputedStyle(side).paddingRight) || 0
    const headPadRight = parseFloat(getComputedStyle(head).paddingRight) || 0
    const rightGap = acts ? parseFloat(getComputedStyle(acts).columnGap) || 0 : 0
    const toolsLeft = tools.getBoundingClientRect().left - side.getBoundingClientRect().left
    const availableWidth = sidebarWidth - sidePadRight - headPadRight - toolsLeft

    const leftItems: ToolbarFoldItem[] = leftIds.map((id) => ({
      id,
      width: cache.get(`left:${id}`) ?? moreWidth,
    }))
    const rightItems: ToolbarFoldItem[] = rightIds.map((id) => ({
      id,
      width: cache.get(`right:${id}`) ?? moreWidth,
    }))

    const result = computeToolbarFold({
      availableWidth,
      fixedLeftWidth,
      leftItems,
      rightItems,
      moreWidth,
      rightGap,
      previousFolded: null,
      active: true,
    })

    setFolded((current) =>
      current.length === result.folded.length &&
      current.every((item, i) => item === result.folded[i])
        ? current
        : result.folded,
    )
  }, [sidebarWidth, leftKey, rightKey, showHistory, zoom, debug, fullScreen, folded.length])

  const foldedSet = new Set(folded)
  const shownLeft = activeLeft.filter((id) => !foldedSet.has(id))
  const shownRight = activeRight.filter((id) => !foldedSet.has(id))
  const showLights = isMac && !isWeb && !fullScreen

  return (
    <div
      ref={rootRef}
      aria-hidden
      className="k-tb-preview"
      style={{ width: `${sidebarWidth + 68}px` }}
    >
      <div className="k-tb-preview__side" style={{ width: `${sidebarWidth}px` }}>
        <div className="k-tb-preview__corner">
          {showLights && (
            <span className="ui-as-lights k-tb-preview__lights">
              <i />
              <i />
              <i />
            </span>
          )}
          <span className="ui-as-corner__tools">
            <span data-sidebar-toggle="" className="ui-as-icon-btn">
              <Icon icon={SidebarLeftIcon} size={16} />
            </span>
            {showHistory && (
              <>
                <span data-history="back" className="ui-as-icon-btn">
                  <Icon icon={ArrowLeft01Icon} size={19} stroke={1.6} />
                </span>
                <span data-history="forward" className="ui-as-icon-btn">
                  <Icon icon={ArrowRight01Icon} size={19} stroke={1.6} />
                </span>
              </>
            )}
            {shownLeft.map((item) => (
              <PreviewGlyph
                key={item}
                item={item}
                icon={toolbarIcon(item, plugins)}
                pinned={pinned}
                activityTone={activityTone}
              />
            ))}
            {debug && (
              <span data-debug-marker="" className="ui-as-icon-btn">
                <Icon icon={Bug01Icon} size={16} />
              </span>
            )}
          </span>
        </div>
        <div className="k-tb-preview__head">
          <div className="kettu-side-head-actions">
            {folded.length > 0 && (
              <span data-toolbar-more="" className="ui-as-icon-btn relative">
                <Icon icon={MoreHorizontalIcon} size={16} />
                {foldedSet.has('activity') && activityTone && (
                  <span
                    data-activity-dot={activityTone}
                    className={cn(
                      'pointer-events-none absolute top-1.25 right-1.25 size-1.5 rounded-full shadow-[0_0_0_1.5px_var(--bg-sidebar)]',
                      activityDotToneClass(activityTone),
                    )}
                  />
                )}
              </span>
            )}
            {shownRight.map((item) => (
              <PreviewGlyph
                key={item}
                item={item}
                icon={toolbarIcon(item, plugins)}
                pinned={pinned}
                activityTone={activityTone}
              />
            ))}
          </div>
        </div>
      </div>
      <div className="k-tb-preview__main">
        <div className="k-tb-preview__sheet" />
      </div>
    </div>
  )
}

function PreviewGlyph({
  item,
  icon,
  pinned,
  activityTone,
}: {
  item: ToolbarItem
  icon: IconSvgElement
  pinned: boolean
  activityTone: ActivityBucket | null
}) {
  return (
    <span
      data-toolbar-item={item}
      data-pin-window={item === 'pin' ? '' : undefined}
      aria-pressed={item === 'pin' ? pinned : undefined}
      className="ui-as-icon-btn relative"
    >
      <Icon icon={icon} size={16} />
      {item === 'activity' && activityTone && (
        <span
          data-activity-dot={activityTone}
          className={cn(
            'pointer-events-none absolute top-1.25 right-1.25 size-1.5 rounded-full shadow-[0_0_0_1.5px_var(--bg-sidebar)]',
            activityDotToneClass(activityTone),
          )}
        />
      )}
    </span>
  )
}
