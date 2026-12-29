import { useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEvent } from 'react'
import { Chatting01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { arrange } from '@shared/theme-components/layout'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { openSideInPanel, sideName } from '@renderer/features/side-window/side-actions'
import { useAskedSides } from '@renderer/features/side-window/use-sides'
import { TerminalFolderRow } from '@renderer/features/terminal/terminal-folder-menu'
import {
  openTerminalForFolder,
  type TerminalFolderOption,
} from '@renderer/features/terminal/terminal-folders'
import { useThemeLayout } from '@renderer/features/theme-components/hooks'
import { clockTime, daysBefore, resetDay } from '@renderer/lib/format'
import { attachGlideFill, supportsFineHover } from '@renderer/lib/glide-fill'
import { useSessionBotWorkReadOnly } from '@renderer/stores/bots'
import { useTerminalAllowed } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { hasSideChats, useSidesStore } from '@renderer/stores/sides'
import {
  finishSurfaceRestore,
  replaceSurfaceKey,
  stageSurfaceKeys,
  surfaceKey,
} from '@renderer/stores/surface-tabs'
import { NEW_TAB_KEY, panelSession, useViewStore } from '@renderer/stores/view'
import { PaneIcon } from './panel-button'
import { pluginRow, ROW_ON, surfaceRow } from './surface-list-rows'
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

const CARDS: readonly PictureId[] = [
  'terminal',
  'browser',
  'side',
  'files',
  'git',
  'artifacts',
  'requests',
  'devices',
]

/** Maximum number of recently collapsed side chats offered at the bottom of the blank tab. */
const RESUME_SIDE_LIMIT = 3

const isCard = (row: SurfaceRow): row is SurfaceRow & { id: PictureId } =>
  CARDS.some((id) => id === row.id)

/** Where a row stands before a theme arranges them: the cards, then Computer in use, then the rest. */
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
 * The blank tab of the side panel: up to eight cards in a fixed two-column grid, then the
 * remaining kinds, multi-folder terminal picker, plugin panes, and recently hidden side chats.
 */
export function SurfaceCards({
  panel,
  projectPath,
}: {
  panel: string
  projectPath: string | null
}) {
  const { t } = useTranslation(['shell', 'session', 'common'])
  const layout = useThemeLayout('panel.launcher')
  const sessionId = panelSession(panel)
  const readOnly = useSessionBotWorkReadOnly(sessionId)
  const terminalAllowed = useTerminalAllowed(projectPath)
  const all = useSurfaceRows(panel, projectPath)
    .filter((row) => row.id !== 'computer' || row.live)
    .sort((a, b) => place(a) - place(b))
  const shown = arrange(all, (row) => row.id, layout)
  const panes = arrange(usePluginPaneChoices(panel, projectPath), pluginPaneKey, layout)
  const cards = shown.filter(isCard)
  const rows = shown.filter((row) => !isCard(row))
  const onHover = (id: string) => (layout?.hover?.includes(id) ? '' : undefined)
  const pick = (row: SurfaceRow) => startSurface(panel, projectPath, row.id)

  const canSideChat = useSessionsStore((s) => sessionId !== null && hasSideChats(s.byId[sessionId]))
  const askedSides = useAskedSides(sessionId ?? '')
  const openPanelSides = useViewStore((s) => s.sideDocs[panel])
  const openFloatState = useSidesStore((s) => (sessionId ? s.bySession[sessionId] : undefined))
  const pastSides = useMemo(() => {
    if (!canSideChat || askedSides.length === 0) return []
    const open = new Set<string>()
    for (const doc of openPanelSides ?? []) {
      if (doc.kind === 'side') open.add(doc.id)
    }
    if (openFloatState) {
      if ('floats' in openFloatState && Array.isArray(openFloatState.floats)) {
        for (const id of openFloatState.floats as readonly string[]) open.add(id)
      } else if (openFloatState.open && openFloatState.shown) {
        open.add(openFloatState.shown)
      }
    }
    return askedSides.filter((side) => !open.has(side.id)).slice(0, RESUME_SIDE_LIMIT)
  }, [canSideChat, askedSides, openPanelSides, openFloatState])

  const showFolderTerminal = projectPath !== null && terminalAllowed && !readOnly
  const hasBelow = rows.length + panes.length + pastSides.length > 0 || showFolderTerminal

  const ref = useRef<HTMLDivElement>(null)
  const rowsRef = useRef<HTMLDivElement>(null)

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
  }, [hasBelow])

  const pickTerminalFolder = (option: TerminalFolderOption) => {
    if (!projectPath) return
    const fromBlank = useViewStore.getState().sidePane[panel] === 'surfaces'
    const staged = fromBlank ? stageSurfaceKeys(panel, [NEW_TAB_KEY]) : []
    void openTerminalForFolder(option, projectPath, panel).then((info) => {
      const id =
        info && typeof info === 'object' && 'id' in info && typeof info.id === 'string'
          ? info.id
          : null
      if (id && staged[0]) replaceSurfaceKey(panel, staged[0], surfaceKey('terminal', id))
      finishSurfaceRestore(panel, staged)
    })
  }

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
        aria-label={t('shell:surfaces.empty.title')}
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
                  ) : row.open ? (
                    <span className="ksc-foot__why">{t('shell:surfaces.list.open')}</span>
                  ) : (
                    <kbd>{row.key}</kbd>
                  )}
                </span>
              </button>
            ))}
          </div>
        )}
        {hasBelow && (
          <div ref={rowsRef} role="group" className="ksc-rows">
            {rows.map((row) => surfaceRow(row, () => pick(row), t, onHover(row.id)))}
            {showFolderTerminal && (
              <TerminalFolderRow
                projectPath={projectPath}
                panel={panel}
                onPick={pickTerminalFolder}
              />
            )}
            {panes.map((pane) =>
              pluginRow(pane, () => startPluginPane(panel, pane), t, onHover(pluginPaneKey(pane))),
            )}
            {pastSides.length > 0 && sessionId && (
              <>
                <div className="ksc-lab">{t('shell:surfaces.cards.resumeSide')}</div>
                {pastSides.map((side) => {
                  const waiting = side.status === 'awaiting_permission'
                  const running = side.status === 'running' || side.status === 'starting'
                  const note = waiting
                    ? t('session:side.waiting')
                    : running
                      ? t('session:side.replying')
                      : daysBefore(side.updatedAt) === 0
                        ? clockTime(side.updatedAt)
                        : daysBefore(side.updatedAt) === 1
                          ? t('common:time.yesterdayTitle')
                          : resetDay(side.updatedAt)
                  return (
                    <button
                      key={side.id}
                      type="button"
                      role="menuitem"
                      onClick={() => openSideInPanel(sessionId, side.id)}
                      className={ROW_ON}
                    >
                      <span className="grid size-4 shrink-0 place-items-center text-(--icon-default)">
                        {running ? (
                          <TurnDots phase="working" className="size-3.5 text-(--control-on)" />
                        ) : waiting ? (
                          <span className="ksc-side-dot" />
                        ) : (
                          <PaneIcon icon={Chatting01Icon} size={15} />
                        )}
                      </span>
                      <span className="flex-1 truncate">{sideName(side)}</span>
                      <span className={waiting ? 'ksc-side-note ksc-side-note--wait' : 'ksc-side-note'}>
                        {note}
                      </span>
                    </button>
                  )
                })}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
