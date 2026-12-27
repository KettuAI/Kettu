import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { arrange } from '@shared/theme-components/layout'
import { useThemeLayout } from '@renderer/features/theme-components/hooks'
import { attachGlideFill, supportsFineHover } from '@renderer/lib/glide-fill'
import { PaneIcon } from './panel-button'
import { pluginRow, surfaceRow } from './surface-list-rows'
import { SurfacePicture, type PictureId } from './surface-pictures'
import {
  MENU_ITEM,
  pluginPaneKey,
  startPluginPane,
  startSurface,
  takePendingSurfaceListFocus,
  usePluginPaneChoices,
  useSurfaceRows,
  type SurfaceRow,
} from './surface-rows'
import './surface-cards.css'

const CARDS: readonly PictureId[] = ['terminal', 'browser', 'files', 'git', 'artifacts', 'devices']

const isCard = (row: SurfaceRow): row is SurfaceRow & { id: PictureId } =>
  CARDS.some((id) => id === row.id)

/** Where a row stands before a theme arranges them: the cards, then what is in use, then the rest. */
function place(row: SurfaceRow): number {
  if (isCard(row)) return CARDS.indexOf(row.id)
  return CARDS.length + (row.id === 'computer' ? 0 : 1)
}

/** The nearest item in the next line up or down, keeping to the column. */
function inNextLine(
  items: readonly HTMLElement[],
  from: HTMLElement,
  step: 1 | -1,
): HTMLElement | null {
  const start = from.getBoundingClientRect()
  let best: { item: HTMLElement; line: number; aside: number } | null = null
  for (const item of items) {
    const box = item.getBoundingClientRect()
    const line = step === 1 ? box.top - start.bottom : start.top - box.bottom
    if (line < -1) continue
    const aside = Math.abs(box.left - start.left)
    if (!best || line < best.line - 1 || (line < best.line + 1 && aside < best.aside)) {
      best = { item, line, aside }
    }
  }
  return best?.item ?? null
}

/**
 * What the side panel can show, while it has no tab: a card with a small picture for each kind
 * most sessions use, then the other kinds and the plugins' panes as rows. Computer is here only
 * while an agent uses it.
 */
export function SurfaceCards({
  panel,
  projectPath,
}: {
  panel: string
  projectPath: string | null
}) {
  const { t } = useTranslation('shell')
  const layout = useThemeLayout('panel.launcher')
  const all = useSurfaceRows(panel, projectPath)
    .filter((row) => row.id !== 'computer' || row.live)
    .sort((a, b) => place(a) - place(b))
  const shown = arrange(all, (row) => row.id, layout)
  const panes = arrange(usePluginPaneChoices(panel, projectPath), pluginPaneKey, layout)
  const cards = shown.filter(isCard)
  const rows = shown.filter((row) => !isCard(row))
  const onHover = (id: string) => (layout?.hover?.includes(id) ? '' : undefined)
  const pick = (row: SurfaceRow) => startSurface(panel, projectPath, row.id)
  const ref = useRef<HTMLDivElement>(null)
  const rowsRef = useRef<HTMLDivElement>(null)
  const hasRows = rows.length + panes.length > 0

  useEffect(() => takePendingSurfaceListFocus(panel), [panel])
  useLayoutEffect(() => {
    const list = rowsRef.current
    if (!list || !supportsFineHover()) return
    return attachGlideFill(list, {
      resolve: (target) => {
        const row = target.closest('[role="menuitem"]')
        if (!row || !list.contains(row)) return undefined
        return row.getAttribute('aria-disabled') === 'true' ? null : row
      },
      followFocus: true,
    })
  }, [hasRows])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
    const items = [...(ref.current?.querySelectorAll<HTMLElement>(MENU_ITEM) ?? [])]
    const from = document.activeElement as HTMLElement
    const at = items.indexOf(from)
    const forward = event.key === 'ArrowDown' || event.key === 'ArrowRight'
    if (forward || event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault()
      const step = forward ? 1 : -1
      const next = items[(at + step + items.length) % items.length]
      const upOrDown = event.key === 'ArrowDown' || event.key === 'ArrowUp'
      // Past the last line it starts over at the other end, as a menu does.
      const line = upOrDown && at >= 0 ? inNextLine(items, from, step) : next
      ;(line ?? (step === 1 ? items[0] : items.at(-1)))?.focus()
      return
    }
    const row = shown.find((other) => other.key?.toLowerCase() === event.key.toLowerCase())
    if (row && !row.off) {
      event.preventDefault()
      pick(row)
    }
  }

  return (
    <div className="ksc">
      <div
        ref={ref}
        role="menu"
        aria-label={t('surfaces.empty.title')}
        data-surface-list={panel}
        onKeyDown={onKeyDown}
        className="ksc-list"
      >
        {cards.length > 0 && (
          <div role="group" className="ksc-cards">
            {cards.map((row) => (
              <button
                key={row.id}
                type="button"
                role="menuitem"
                aria-disabled={row.off ? true : undefined}
                tabIndex={row.off ? -1 : 0}
                title={row.off ?? undefined}
                data-theme-hover={onHover(row.id)}
                onClick={row.off ? undefined : () => pick(row)}
                className="ksc-card"
              >
                <SurfacePicture
                  id={row.id}
                  off={!!row.off}
                  panel={panel}
                  projectPath={projectPath}
                />
                <span className="ksc-foot">
                  <PaneIcon icon={row.icon} size={16} />
                  <span className="ksc-foot__name">{row.label}</span>
                  {row.off ? (
                    <span className="ksc-foot__why">{row.offShort}</span>
                  ) : (
                    <kbd>{row.key}</kbd>
                  )}
                </span>
              </button>
            ))}
          </div>
        )}
        {hasRows && (
          <div ref={rowsRef} role="group" className="ksc-rows">
            {rows.map((row) => surfaceRow(row, () => pick(row), t, onHover(row.id)))}
            {panes.map((pane) =>
              pluginRow(pane, () => startPluginPane(panel, pane), t, onHover(pluginPaneKey(pane))),
            )}
          </div>
        )}
      </div>
    </div>
  )
}
