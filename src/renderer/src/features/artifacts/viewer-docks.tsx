// The docks the viewer draws itself: a canvas of one file's, one while the content loads, and Ask.

import {
  ArrowLeft01Icon,
  ArrowReloadHorizontalIcon,
  ArrowRight01Icon,
  ArrowShrink01Icon,
  LeftToRightListDashIcon,
  LinkSquare02Icon,
  MinusSignIcon,
  PlusSignIcon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { atMaxZoom, atMinZoom } from './camera'
import { useCanvasState, type CanvasControls } from './canvas-controls'
import { DockButton, DockRule, ViewerSlot } from './viewer-shell'
import { useShell } from './viewer-shell-context'
/** A canvas of one file's dock: its zoom on the overview, or the pages around the one in focus. */
export function LegacyCanvasDock({ controls }: { controls: CanvasControls }) {
  const { t } = useTranslation('artifacts')
  const state = useCanvasState(controls)
  const commands = controls.commands
  const focused = state.focused
  return (
    <ViewerSlot slot="dock">
      {focused === null ? (
        <>
          <DockButton
            label={t('canvas.zoomOut')}
            icon={MinusSignIcon}
            disabled={atMinZoom(state.zoom)}
            onClick={() => commands?.zoomStep(-1)}
          />
          <DockButton label={t('canvas.fitAll')} onClick={() => commands?.fitAll()}>
            <span className="avs-dock__pct">
              {t('canvas.zoom', { percent: Math.round(state.zoom * 100) })}
            </span>
          </DockButton>
          <DockButton
            label={t('canvas.zoomIn')}
            icon={PlusSignIcon}
            disabled={atMaxZoom(state.zoom)}
            onClick={() => commands?.zoomStep(1)}
          />
        </>
      ) : (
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
          <DockRule />
          <DockButton
            label={t('canvas.backToCanvas')}
            icon={ArrowShrink01Icon}
            onClick={() => commands?.focus(null)}
          />
        </>
      )}
    </ViewerSlot>
  )
}

/** The dock while the content loads: what its kind will offer, dimmed and out of reach. */
export function OpeningDock({ kind }: { kind: 'canvas' | 'document' | 'web' }) {
  const { t } = useTranslation('artifacts')
  const none = () => {}
  const { tier, leftCard: left } = useShell()
  const narrow = tier === 'narrow'
  const ask = (
    <>
      <DockRule />
      <DockButton label={t('ask.whole')} icon={SparklesIcon} disabled onClick={none}>
        {t('ask.short')}
      </DockButton>
    </>
  )
  return (
    <ViewerSlot slot="dock">
      {kind === 'document' && left && (
        <>
          <DockButton
            label={t('outline.title')}
            icon={LeftToRightListDashIcon}
            pressed={left.shown}
            onClick={() => left.setShown(!left.shown)}
          />
          <DockRule />
        </>
      )}
      <span className="avs-dock__off" aria-disabled>
        {kind === 'canvas' ? (
          <>
            {tier === 'wide' && (
              <DockButton label={t('canvas.fitWidth')} disabled onClick={none}>
                {t('canvas.fitWidth')}
              </DockButton>
            )}
            <DockButton label={t('canvas.zoomOut')} icon={MinusSignIcon} disabled onClick={none} />
            <span className="avs-dock__pct">{t('canvas.zoom', { percent: 100 })}</span>
            <DockButton label={t('canvas.zoomIn')} icon={PlusSignIcon} disabled onClick={none} />
          </>
        ) : kind === 'document' ? (
          <>
            {!narrow && (
              <DockButton label={t('doc.smaller')} icon={MinusSignIcon} disabled onClick={none} />
            )}
            <span className="avs-dock__pct">{t('doc.size', { percent: 100 })}</span>
            {!narrow && (
              <DockButton label={t('doc.larger')} icon={PlusSignIcon} disabled onClick={none} />
            )}
            {!narrow && ask}
          </>
        ) : (
          <>
            <DockButton label={t('sheet.width.label')} disabled onClick={none}>
              {t('sheet.width.fill')}
            </DockButton>
            <DockRule />
            <DockButton
              label={t('viewer.reload')}
              icon={ArrowReloadHorizontalIcon}
              disabled
              onClick={none}
            />
            {!narrow && (
              <DockButton
                label={t('viewer.openInBrowser')}
                icon={LinkSquare02Icon}
                disabled
                onClick={none}
              />
            )}
            {!narrow && ask}
          </>
        )}
      </span>
    </ViewerSlot>
  )
}

/** A document's or a deck's dock: asking an agent about the whole of it. */
export function AskDock({ onAsk }: { onAsk: () => void }) {
  const { t } = useTranslation('artifacts')
  return (
    <ViewerSlot slot="dock">
      <DockButton label={t('ask.whole')} icon={SparklesIcon} onClick={onAsk}>
        {t('ask.short')}
      </DockButton>
    </ViewerSlot>
  )
}
