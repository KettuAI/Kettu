// The menu bar panel's root: F4 Kettu Ice Flat customizable 4-column bento panel with live-squeeze
// FLIP reordering, built-in 340px Add drawer, tooltips, keyboard shortcuts and auto-sizing.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import Cancel01Icon from '@hugeicons/core-free-icons/Cancel01Icon'
import PlusSignIcon from '@hugeicons/core-free-icons/PlusSignIcon'
import RefreshIcon from '@hugeicons/core-free-icons/RefreshIcon'
import SlidersHorizontalIcon from '@hugeicons/core-free-icons/SlidersHorizontalIcon'
import {
  cloneTrayWidgets,
  DEFAULT_TRAY_WIDGETS,
  TRAY_WIDGET_CATALOG,
  TRAY_WIDGET_PRESETS,
  widgetMetaOf,
  type TrayPanelApi,
  type TrayPresetId,
  type TrayWidgetItem,
  type TrayWidgetKind,
} from '@shared/tray'
import { Glyph } from '@renderer/features/shell/glyph'
import { useNow } from '@renderer/lib/use-now'
import { ControllerContext, PanelApiContext, TipContext } from './context'
import { WidgetGrid } from './drag-grid'
import { t } from './i18n'
import type { TrayUsageRange } from './model'
import { useTrayStore, type TrayController } from './store'
import { useThemeParts } from './theme-parts'
import { AddWidgetDrawer, HostDownBar, TrayWidgetView } from './widgets'

/** The panel's page: nothing until its settings and language are read. */
export function TrayRoot({ api, controller }: { api: TrayPanelApi; controller: TrayController }) {
  const ready = useTrayStore((s) => s.settings !== null)
  const language = useTrayStore((s) => s.language)
  const held = useThemeParts((s) => s.held)
  if (!ready || !language || held) return null
  return (
    <PanelApiContext.Provider value={api}>
      <ControllerContext.Provider value={controller}>
        <TrayPanel key={language} api={api} controller={controller} />
      </ControllerContext.Provider>
    </PanelApiContext.Provider>
  )
}

interface TipState {
  key: string
  anchor: DOMRect
  content: ReactNode
}

function TrayPanel({ api, controller }: { api: TrayPanelApi; controller: TrayController }) {
  const shown = useTrayStore((s) => s.shown)
  const connection = useTrayStore((s) => s.connection)
  const silent = useTrayStore((s) => s.silent)
  const storedWidgets = useTrayStore((s) => s.settings!.appearance.trayWidgets)
  const items: readonly TrayWidgetItem[] = storedWidgets ?? DEFAULT_TRAY_WIDGETS

  const [prevShown, setPrevShown] = useState(shown)
  const [editing, setEditing] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [usageRange, setUsageRange] = useState<TrayUsageRange>('today')
  const [tip, setTip] = useState<TipState | null>(null)

  // Drop edit mode, Add drawer and tooltip whenever the panel hides.
  if (prevShown !== shown) {
    setPrevShown(shown)
    if (!shown) {
      setEditing(false)
      setDrawerOpen(false)
      setTip(null)
    }
  }

  const rootRef = useRef<HTMLDivElement | null>(null)
  const now = useNow()

  // Refresh usage when the local day rolls over while the panel stays open.
  useEffect(() => {
    controller.syncClock(now)
  }, [controller, now])

  // Keyboard shortcuts while the panel has focus.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.key === 'Escape') {
        event.preventDefault()
        if (drawerOpen) {
          setDrawerOpen(false)
        } else if (editing) {
          setEditing(false)
        } else {
          api.tray.hide()
        }
        return
      }
      if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      const key = event.key.toLowerCase()
      if (key === 'n') {
        event.preventDefault()
        api.tray.open({ kind: 'new-session' })
      } else if (key === 'o') {
        event.preventDefault()
        api.tray.open({ kind: 'app' })
      } else if (key === ',') {
        event.preventDefault()
        api.tray.open({ kind: 'settings' })
      } else if (key === 'q') {
        event.preventDefault()
        api.tray.quit()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [api, editing, drawerOpen])

  // Report the panel's real height to main so the NSPanel hugs its content seamlessly.
  useLayoutEffect(() => {
    const el = rootRef.current
    if (!el || !shown) return
    let last = -1
    const report = () => {
      const h = Math.ceil(el.getBoundingClientRect().height)
      if (h > 0 && h !== last) {
        last = h
        api.tray.resize(h)
      }
    }
    report()
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [api, shown, items, editing, drawerOpen, connection, silent])

  const showTip = useCallback((key: string, element: HTMLElement, content: ReactNode) => {
    setTip({ key, anchor: element.getBoundingClientRect(), content })
  }, [])

  const hideTip = useCallback((key: string) => {
    setTip((cur) => (cur?.key === key ? null : cur))
  }, [])

  const handleSave = useCallback(
    (next: TrayWidgetItem[]) => {
      controller.saveWidgets(next)
    },
    [controller],
  )

  const handleAddWidget = useCallback(
    (kind: TrayWidgetKind) => {
      if (items.some((x) => x.kind === kind)) return
      const meta = widgetMetaOf(kind)
      controller.saveWidgets([...items, { kind, size: meta.defaultSize }])
    },
    [controller, items],
  )

  const handlePreset = useCallback(
    (preset: TrayPresetId) => {
      controller.saveWidgets(cloneTrayWidgets(TRAY_WIDGET_PRESETS[preset]))
    },
    [controller],
  )

  const handleReset = useCallback(() => {
    controller.saveWidgets(cloneTrayWidgets(DEFAULT_TRAY_WIDGETS))
  }, [controller])

  const tiles = useTrayStore((s) => s.tiles)
  const availCount = [
    ...TRAY_WIDGET_CATALOG.map(({ kind }) => kind),
    ...tiles.map(({ key }) => key),
  ].filter((kind) => !items.some((item) => item.kind === kind)).length

  return (
    <TipContext.Provider value={{ show: showTip, hide: hideTip }}>
      <div
        ref={rootRef}
        data-kettu-region="tray"
        className={editing ? 'tray-root is-editing' : 'tray-root'}
        aria-label={t('label')}
      >
        {(connection === 'failed' || silent) && <HostDownBar silent={silent} />}

        <WidgetGrid
          items={items}
          editing={editing}
          onChange={handleSave}
          renderWidget={(item) => (
            <TrayWidgetView
              item={item}
              editing={editing}
              usageRange={usageRange}
              onUsageRange={setUsageRange}
              now={now}
            />
          )}
        />

        {editing && drawerOpen && (
          <AddWidgetDrawer items={items} onAdd={handleAddWidget} onPreset={handlePreset} />
        )}

        <footer className="tray-footer">
          {editing ? (
            <>
              <button
                type="button"
                className={drawerOpen ? 'tray-footer-add is-open' : 'tray-footer-add'}
                onClick={() => setDrawerOpen((v) => !v)}
              >
                <Glyph icon={drawerOpen ? Cancel01Icon : PlusSignIcon} size={11} />
                {drawerOpen ? (
                  t('edit.close')
                ) : (
                  <>
                    {t('edit.add')}
                    {availCount > 0 && <span className="tray-footer-count">({availCount})</span>}
                  </>
                )}
              </button>
              <div className="tray-footer-group">
                <button type="button" className="tray-footer-btn" onClick={handleReset}>
                  <Glyph icon={RefreshIcon} size={12} />
                  {t('edit.reset')}
                </button>
                <button
                  type="button"
                  className="tray-footer-done"
                  onClick={() => {
                    setDrawerOpen(false)
                    setEditing(false)
                  }}
                >
                  {t('edit.done')}
                </button>
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                className="tray-footer-btn"
                onClick={() => api.tray.open({ kind: 'settings' })}
              >
                {t('settings')}
                <span className="tray-kbd">⌘,</span>
              </button>
              <div className="tray-footer-group">
                <button
                  type="button"
                  className="tray-footer-btn"
                  onClick={() => {
                    setTip(null)
                    setEditing(true)
                  }}
                >
                  <Glyph icon={SlidersHorizontalIcon} size={12} />
                  {t('edit.button')}
                </button>
                <button
                  type="button"
                  className="tray-footer-btn"
                  onClick={() => api.tray.restart()}
                >
                  {t('restartShort')}
                </button>
                <button type="button" className="tray-footer-btn" onClick={() => api.tray.quit()}>
                  {t('quitShort')}
                  <span className="tray-kbd">⌘Q</span>
                </button>
              </div>
            </>
          )}
        </footer>
      </div>

      {tip && !editing && <TipPopover tip={tip} />}
    </TipContext.Provider>
  )
}

function TipPopover({ tip }: { tip: TipState }) {
  const ref = useRef<HTMLDivElement | null>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const margin = 8
    const panelWidth = document.documentElement.clientWidth || 340
    const panelHeight = document.documentElement.clientHeight || 0
    el.style.left = '0px'
    el.style.top = '0px'
    el.style.transform = ''
    const { width, height } = el.getBoundingClientRect()
    const left = Math.max(
      margin,
      Math.min(panelWidth - width - margin, tip.anchor.left + tip.anchor.width / 2 - width / 2),
    )
    const spaceAbove = tip.anchor.top - margin
    const spaceBelow = panelHeight > 0 ? panelHeight - tip.anchor.bottom - margin : Infinity
    const above = spaceAbove >= height + margin || (spaceAbove > spaceBelow && tip.anchor.top > 92)
    const top = above
      ? Math.max(margin + height, tip.anchor.top - margin)
      : panelHeight > 0
        ? Math.min(Math.max(margin, panelHeight - height - margin), tip.anchor.bottom + margin)
        : tip.anchor.bottom + margin
    el.style.left = `${left}px`
    el.style.top = `${top}px`
    el.style.transform = above ? 'translateY(-100%)' : ''
  }, [tip])

  return (
    <div ref={ref} role="tooltip" className="tray-tip">
      {tip.content}
    </div>
  )
}
