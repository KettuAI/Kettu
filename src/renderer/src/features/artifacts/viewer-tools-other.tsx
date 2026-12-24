// The tools of what has no kind of its own to bring them: a canvas of one file, and an artifact
// whose content has not come yet.

import { ArrowLeft01Icon, ArrowRight01Icon, ArrowShrink01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useCanvasState, type CanvasControls } from './canvas-controls'
import { DockButton, ViewerDock, ViewerZoom, type DockAsk } from './viewer-dock'

/** A canvas of one file: the pages around the one in focus, and the zoom. */
export function LegacyCanvasTools({
  controls,
  ask,
}: {
  controls: CanvasControls
  ask: DockAsk | null
}) {
  const { t } = useTranslation('artifacts')
  const state = useCanvasState(controls)
  const commands = controls.commands
  const focused = state.focused
  return (
    <>
      <ViewerDock
        ask={ask}
        tools={[
          focused !== null && {
            id: 'pager',
            group: 'pager',
            node: (
              <>
                <DockButton
                  label={t('canvas.previous')}
                  icon={ArrowLeft01Icon}
                  disabled={focused === 0}
                  onClick={() => commands?.focus(focused - 1)}
                />
                <span className="avs-dock__count">
                  {t('canvas.counter', { number: focused + 1, count: state.count })}
                </span>
                <DockButton
                  label={t('canvas.next')}
                  icon={ArrowRight01Icon}
                  disabled={focused === state.count - 1}
                  onClick={() => commands?.focus(focused + 1)}
                />
              </>
            ),
          },
          focused !== null && {
            id: 'back',
            group: 'back',
            node: (
              <DockButton
                label={t('canvas.backToCanvas')}
                icon={ArrowShrink01Icon}
                onClick={() => commands?.focus(null)}
              />
            ),
          },
        ]}
      />
      {focused === null && (
        <ViewerZoom
          label={t('canvas.zoom', { percent: Math.round(state.zoom * 100) })}
          name={t('tools.zoom')}
          onStep={(direction) => commands?.zoomStep(direction)}
          items={[
            { label: t('canvas.fitAll'), onSelect: () => commands?.fitAll() },
            { label: t('canvas.actualSize'), onSelect: () => commands?.actualSize() },
          ]}
        />
      )}
    </>
  )
}

/** While the content loads: asking and the zoom in their places, out of reach. */
export function OpeningTools({ agent, off }: { agent: string | null; off: string }) {
  const { t } = useTranslation('artifacts')
  return (
    <>
      <ViewerDock tools={[]} ask={{ agent, off, onAsk: () => {} }} />
      <ViewerZoom
        disabled
        label={t('canvas.zoom', { percent: 100 })}
        name={t('tools.zoom')}
        onStep={() => {}}
        items={[]}
      />
    </>
  )
}
