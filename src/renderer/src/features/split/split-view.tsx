import {
  Fragment,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@renderer/components/ui/resizable'
import { RowEndContext } from '@renderer/features/shell/corner'
import { SHEET_BELOW, SHEET_PANEL } from '@renderer/features/shell/sheet'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { cn } from '@renderer/lib/utils'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { setSplitShares, setVisiblePanes, useViewStore } from '@renderer/stores/view'
import {
  allPanes,
  cornerPane,
  isSplit,
  resolveSplitShownPanes,
  shownLayout,
  shownMinLength,
  type Layout,
  type PaneView,
  type ShownNode,
  type Size,
} from './layout'
import { Pane as PaneFrame } from './pane'
import { PaneContent } from './pane-content'
import { SplitRestingContext } from './pane-context'
import { DropHint } from './session-drag'
import { registerSplitBox } from './session-drag-model'

/**
 * The main area while sessions show: the split's tree of panes, folded to the room it has, with
 * the drop hint over the room a dragged session will take.
 */
// 跨视图切换缓存最近一次测得的非零分屏容器尺寸，切回会话视图时首帧即可直接定位可见窗格，消除白屏空帧。
let lastSplitSize: Size | null = null

export const SplitView = memo(function SplitView({
  layout: passedLayout,
  visiblePanes: passedVisiblePanes,
  selected: passedSelected,
}: {
  /** Optional deferred layout supplied by MainArea so session switches yield the click frame. */
  layout?: Layout
  visiblePanes?: string[]
  /** Optional deferred project path matching `layout`. */
  selected?: string | null
} = {}) {
  const storeLayout = useViewStore((s) => (passedLayout === undefined ? s.layout : undefined))
  const storeVisiblePanes = useViewStore((s) =>
    passedVisiblePanes === undefined ? s.visiblePanes : undefined,
  )
  const layout = passedLayout ?? storeLayout!
  const visiblePanes = passedVisiblePanes ?? storeVisiblePanes!
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<Size | null>(() => lastSplitSize)
  const split = isSplit(layout)
  const paneCount = allPanes(layout).length

  // Behind a page it takes no drops, and its size says nothing.
  const resting = useContext(SplitRestingContext)
  useEffect(() => {
    if (resting) return
    registerSplitBox(box.current)
    return () => registerSplitBox(null)
  }, [resting])

  // The split measures its own box, which lies beside the side panel when that is open.
  useLayoutEffect(() => {
    const element = box.current
    if (!element || resting) return
    const apply = (width: number, height: number) => {
      if (width <= 0 || height <= 0) return
      const next: Size = { width, height }
      lastSplitSize = next
      setSize((prev) => {
        const { layout: curLayout, visiblePanes: curVisible } = useViewStore.getState()
        if (!isSplit(curLayout)) return prev
        if (prev === null) return next
        const beforeKey = resolveSplitShownPanes(curLayout, prev, curVisible).join(',')
        const afterKey = resolveSplitShownPanes(curLayout, next, curVisible).join(',')
        return beforeKey === afterKey ? prev : next
      })
    }
    // 仅在冷启动即为多分屏且尚无历史尺寸时同步测量一次，普通单窗格或切页回挂绝不触发强制同步回流。
    if (lastSplitSize === null && isSplit(useViewStore.getState().layout)) {
      const rect = element.getBoundingClientRect()
      apply(rect.width, rect.height)
    }
    const resizeDefer = createShellResizeDeferrer(element, () => {
      apply(element.clientWidth, element.clientHeight)
    })
    const observer = new ResizeObserver(([entry]) => {
      if (resizeDefer.defer()) return
      const rect = entry?.contentRect
      if (rect) apply(rect.width, rect.height)
    })
    observer.observe(element)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [resting])

  // 单窗格缩放期间跳过 setSize 重渲；当布局切换或扩展为多分屏时，同步最新的容器实测尺寸。
  useLayoutEffect(() => {
    if (!split || !lastSplitSize) return
    const latest = lastSplitSize
    const syncLatest = () => {
      setSize((prev) => {
        if (prev && prev.width === latest.width && prev.height === latest.height) return prev
        const { layout: curLayout, visiblePanes: curVisible } = useViewStore.getState()
        if (
          prev &&
          resolveSplitShownPanes(curLayout, prev, curVisible).join(',') ===
            resolveSplitShownPanes(curLayout, latest, curVisible).join(',')
        ) {
          return prev
        }
        return latest
      })
    }
    syncLatest()
  }, [layout, split])

  // What showed last is kept, while it still fits around the focus. The size decides only which
  // panes fit, so a resize that keeps them, as every sidebar toggle does, keeps the tree and the
  // panes are not rendered again.
  const shown = useMemo(
    () => resolveSplitShownPanes(layout, size, visiblePanes).join(','),
    [layout, size, visiblePanes],
  )
  const visible = useMemo(() => shownLayout(layout, new Set(shown.split(','))), [layout, shown])

  useEffect(() => {
    if (!resting) setVisiblePanes(shown.split(','))
  }, [shown, resting])

  const parts = useMemo(
    () => (
      <>
        <Part
          node={visible.root}
          focus={layout.focus}
          split={split}
          corner={cornerPane(visible.root)}
          panes={paneCount}
          selected={passedSelected}
        />
        <DropHint />
      </>
    ),
    [visible, layout.focus, split, paneCount, passedSelected],
  )

  return (
    <div ref={box} data-split-root="" className="relative h-full min-h-0 w-full">
      {parts}
    </div>
  )
})

/** A shown part of the split: a pane, or a group of parts with the desk between two to resize. */
function Part({
  node,
  focus,
  split,
  corner,
  panes,
  selected,
}: {
  node: ShownNode
  focus: string
  split: boolean
  /** The pane at the top left, which leaves room for the traffic lights. */
  corner: string
  panes: number
  selected?: string | null
}) {
  const end = useContext(RowEndContext)
  const resting = useContext(SplitRestingContext)
  if (node.kind === 'pane') {
    return (
      <Frame
        paneId={node.pane.id}
        view={node.pane.view}
        focused={node.pane.id === focus}
        split={split}
        cornered={node.pane.id === corner}
        panes={panes}
        selected={selected}
      />
    )
  }
  const row = node.direction === 'row'
  return (
    <ResizablePanelGroup
      // The same group while its parts fold and come back, so the parts in view stay mounted; it
      // takes the default layout for each new set of parts.
      key={`split:${node.id}`}
      orientation={row ? 'horizontal' : 'vertical'}
      defaultLayout={Object.fromEntries(node.children.map((child) => [child.slot, child.size]))}
      onLayoutChanged={(sizes) => setSplitShares(node.id, sizes)}
      className="h-full min-h-0"
      style={SHEET_PANEL}
    >
      {node.children.map((child, index) => (
        <Fragment key={child.slot}>
          {index > 0 && (
            <ResizableHandle
              withHandle
              inert={resting}
              // The handle lies on the desk, which drags the window. The handle's own height for a
              // stacked split is set under the same variant.
              className={`app-region-no-drag ${row ? 'w-(--sheet-gap)' : 'aria-[orientation=horizontal]:h-(--sheet-gap)'}`}
            />
          )}
          <ResizablePanel
            id={child.slot}
            minSize={`${shownMinLength(child, node.direction)}px`}
            style={SHEET_PANEL}
            className={cn('min-w-0', !row && index > 0 && SHEET_BELOW)}
          >
            <RowEndContext value={end && (row ? index === node.children.length - 1 : index === 0)}>
              <Part
                node={child}
                focus={focus}
                split={split}
                corner={corner}
                panes={panes}
                selected={selected}
              />
            </RowEndContext>
          </ResizablePanel>
        </Fragment>
      ))}
    </ResizablePanelGroup>
  )
}

const Frame = memo(function Frame({
  paneId,
  view,
  focused,
  split,
  cornered,
  panes,
  selected,
}: {
  paneId: string
  view: PaneView
  focused: boolean
  split: boolean
  cornered: boolean
  panes: number
  selected?: string | null
}) {
  const name = usePaneName(view)
  return (
    <PaneFrame
      paneId={paneId}
      view={view}
      name={name}
      focused={focused}
      split={split}
      cornered={cornered}
    >
      <PaneContent paneId={paneId} view={view} panes={panes} selected={selected} />
    </PaneFrame>
  )
})

/** A pane's name for assistive technology: its session's title, or New session. */
function usePaneName(view: PaneView): string {
  const { t } = useTranslation('session')
  const title = useSessionsStore((s) => {
    if (view.kind !== 'session') return undefined
    const summary = s.byId[view.sessionId]
    return summary ? (summary.title ?? '') : undefined
  })
  if (view.kind === 'new' || title === undefined) return t('newSession.title')
  return sessionTitle({ title })
}
