import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from 'react'
import { ArrowUp01Icon, ComputerIcon, StopCircleIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'
import { I18nextProvider, useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { isAgentId } from '@shared/agents'
import type {
  ComputerOverlayAction,
  ComputerOverlayApi,
  ComputerOverlayState,
} from '@shared/computer-overlay'
import { stopShortcutText } from '@shared/computer-use'
import type { RemoteDesktopIndicatorState } from '@shared/remote-desktop'
import { overlayI18n } from '@renderer/components/control/overlay-i18n'
import { useOverlaySettings } from '@renderer/components/control/overlay-runtime'
import { StaticAgentMark } from '@renderer/components/control/static-agent-mark'

/** Room around the expanded label for its shadow, which its window includes. */
const MARGIN = { x: 16, top: 4, bottom: 20 }
/** Minimal hit/shadow padding around the tucked top-edge Remote Desktop tongue. */
const TUCK_MARGIN = { x: 8, top: 0, bottom: 4 }
const AUTO_TUCK_MS = 3500
const LEAVE_TUCK_MS = 600
const MANUAL_TUCK_GUARD_MS = 250
const DRAG_THRESHOLD_PX = 3
/** Window during which a click following primary pointerdown on the same action is deduplicated. */
const POINTER_CLICK_DEDUP_MS = 450

/**
 * Fires overlay button actions immediately on primary pointerdown (so Windows non-focusable
 * WS_EX_NOACTIVATE overlay windows do not drop clicks) while preserving keyboard activation via
 * onClick without double-firing.
 */
function useImmediateOverlayAction(api: ComputerOverlayApi) {
  const lastPointerRef = useRef<{ action: ComputerOverlayAction; at: number } | null>(null)
  return useCallback(
    (action: ComputerOverlayAction) => ({
      onPointerDown: (e: PointerEvent<HTMLButtonElement>) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.stopPropagation()
        lastPointerRef.current = { action, at: Date.now() }
        api.act(action)
      },
      onClick: (e: MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation()
        const last = lastPointerRef.current
        if (last && last.action === action && Date.now() - last.at < POINTER_CLICK_DEDUP_MS) {
          lastPointerRef.current = null
          return
        }
        api.act(action)
      },
    }),
    [api],
  )
}

interface DragState {
  pointerId: number
  startScreenX: number
  lastScreenX: number
  moved: boolean
}

function isButtonTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('button') !== null
}

function Glyph({ icon, size = 13 }: { icon: IconSvgElement; size?: number }) {
  return (
    <HugeiconsIcon icon={icon} size={size} strokeWidth={1.9} aria-hidden className="shrink-0" />
  )
}

/**
 * At the top centre of the screen while Kettu is in the background: solid fox while the agent uses
 * the app, with Take over and Stop and its shortcut; white with Hand back once the user took it.
 * Its words are the composer label's.
 */
export function FloatingLabel(props: { state: ComputerOverlayState; api: ComputerOverlayApi }) {
  return (
    <I18nextProvider i18n={overlayI18n}>
      <FloatingLabelInner {...props} />
    </I18nextProvider>
  )
}

export default FloatingLabel

function FloatingLabelInner({
  state,
  api,
}: {
  state: ComputerOverlayState
  api: ComputerOverlayApi
}) {
  const shortcut = useOverlaySettings((s) => s.computerUse.stopShortcut)
  const rd = state.remoteDesktop ?? null
  if (rd) {
    return <RemoteDesktopFloatingLabel rd={rd} api={api} shortcut={shortcut} />
  }
  return <ComputerUseFloatingLabel state={state} api={api} shortcut={shortcut} />
}

function RemoteDesktopFloatingLabel({
  rd,
  api,
  shortcut,
}: {
  rd: RemoteDesktopIndicatorState
  api: ComputerOverlayApi
  shortcut: string
}) {
  const { t } = useTranslation(['control'])
  const box = useRef<HTMLDivElement>(null)
  const actionHandlers = useImmediateOverlayAction(api)

  const triggerKey = `${rd.mode}|${rd.deviceId ?? ''}|${rd.deviceName}`
  const [prevTriggerKey, setPrevTriggerKey] = useState(triggerKey)
  const [tucked, setTucked] = useState(false)
  const [dragging, setDragging] = useState(false)
  if (prevTriggerKey !== triggerKey) {
    setPrevTriggerKey(triggerKey)
    setTucked(false)
  }

  const tuckedRef = useRef(false)
  const hoveringRef = useRef(false)
  const manualTuckUntilRef = useRef(0)
  const dragRef = useRef<DragState | null>(null)
  const tuckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTuckTimer = useCallback(() => {
    if (tuckTimerRef.current !== null) {
      clearTimeout(tuckTimerRef.current)
      tuckTimerRef.current = null
    }
  }, [])

  const scheduleTuck = useCallback(
    (delayMs: number) => {
      clearTuckTimer()
      tuckTimerRef.current = setTimeout(() => {
        tuckTimerRef.current = null
        if (!hoveringRef.current && !dragRef.current?.moved) {
          setTucked(true)
        }
      }, delayMs)
    },
    [clearTuckTimer],
  )

  useEffect(() => {
    tuckedRef.current = tucked
  }, [tucked])

  useEffect(() => {
    manualTuckUntilRef.current = 0
    if (!hoveringRef.current && !dragRef.current?.moved) {
      scheduleTuck(AUTO_TUCK_MS)
    }
    return () => {
      clearTuckTimer()
    }
  }, [triggerKey, clearTuckTimer, scheduleTuck])

  useLayoutEffect(() => {
    const element = box.current
    if (!element) return
    const margin = tucked ? TUCK_MARGIN : MARGIN
    const report = () => {
      const { width, height } = element.getBoundingClientRect()
      api.resize(width + 2 * margin.x, height + margin.top + margin.bottom, tucked)
    }
    report()
    const observer = new ResizeObserver(report)
    observer.observe(element)
    return () => observer.disconnect()
  }, [api, tucked])

  const handlePointerEnter = () => {
    hoveringRef.current = true
    clearTuckTimer()
    if (tuckedRef.current && Date.now() >= manualTuckUntilRef.current) {
      setTucked(false)
    }
  }

  const handlePointerLeave = () => {
    hoveringRef.current = false
    if (!dragRef.current?.moved && !tuckedRef.current) {
      scheduleTuck(LEAVE_TUCK_MS)
    }
  }

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isButtonTarget(e.target)) return
    dragRef.current = {
      pointerId: e.pointerId,
      startScreenX: e.screenX,
      lastScreenX: e.screenX,
      moved: false,
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // Ignore if pointer capture is unavailable.
    }
  }

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    if (!drag.moved) {
      if (Math.abs(e.screenX - drag.startScreenX) < DRAG_THRESHOLD_PX) return
      drag.moved = true
      clearTuckTimer()
      setDragging(true)
    }
    const deltaX = e.screenX - drag.lastScreenX
    if (deltaX !== 0) {
      drag.lastScreenX = e.screenX
      api.dragX(deltaX)
    }
  }

  const finishDrag = (e: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    const wasDragged = drag.moved
    dragRef.current = null
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }
    } catch {
      // Ignore if capture was already released.
    }
    if (wasDragged) {
      setDragging(false)
      if (!hoveringRef.current && !tuckedRef.current) {
        scheduleTuck(LEAVE_TUCK_MS)
      }
    } else if (!cancelled && tuckedRef.current) {
      manualTuckUntilRef.current = 0
      clearTuckTimer()
      setTucked(false)
    }
  }

  const handleDoubleClick = (e: MouseEvent<HTMLDivElement>) => {
    if (isButtonTarget(e.target)) return
    api.resetPosition()
  }

  const handleManualTuck = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation()
    clearTuckTimer()
    manualTuckUntilRef.current = Date.now() + MANUAL_TUCK_GUARD_MS
    hoveringRef.current = false
    setTucked(true)
  }

  const isControl = rd.mode === 'control'
  const controlAttr = isControl ? 'agent' : 'you'
  const b = <b dir="auto" />
  const padding = tucked
    ? `${TUCK_MARGIN.top}px ${TUCK_MARGIN.x}px ${TUCK_MARGIN.bottom}px`
    : `${MARGIN.top}px ${MARGIN.x}px 0`

  return (
    <div
      className="kco-float-room"
      style={{ padding }}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishDrag(e, false)}
      onPointerCancel={(e) => finishDrag(e, true)}
      onDoubleClick={handleDoubleClick}
    >
      {tucked ? (
        <div
          ref={box}
          role="status"
          aria-label={t(
            isControl
              ? 'label.remoteDesktop.tuckedControlling'
              : 'label.remoteDesktop.tuckedViewing',
            { device: rd.deviceName },
          )}
          className="kco-tuck"
          data-control={controlAttr}
          data-dragging={dragging ? 'true' : undefined}
        >
          <span className="kco-tuck__dot" aria-hidden />
          <span className="kco-tuck__bar" aria-hidden />
        </div>
      ) : (
        <div
          ref={box}
          role="status"
          className="kco-float"
          data-control={controlAttr}
          data-draggable="true"
          data-dragging={dragging ? 'true' : undefined}
        >
          <span key={`rd-${rd.mode}`} className="kco-float__in">
            <Glyph icon={ComputerIcon} size={15} />
            <span className="kco-float__text">
              {rd.agentName ? (
                rd.sourceHostName ? (
                  isControl ? (
                    <Trans
                      t={t}
                      i18nKey="label.computer.remoteAgent"
                      values={{
                        agent: rd.agentName,
                        host: rd.sourceHostName,
                        target: t('target.computer'),
                      }}
                      components={{ b }}
                    />
                  ) : (
                    <Trans
                      t={t}
                      i18nKey="label.computer.remoteYou"
                      values={{
                        agent: rd.agentName,
                        host: rd.sourceHostName,
                        held: t('held.computer'),
                      }}
                      components={{ b, i: <i aria-hidden /> }}
                    />
                  )
                ) : isControl ? (
                  <Trans
                    t={t}
                    i18nKey="label.computer.agent"
                    values={{ agent: rd.agentName, target: t('target.computer') }}
                    components={{ b }}
                  />
                ) : (
                  <Trans
                    t={t}
                    i18nKey="label.computer.you"
                    values={{ agent: rd.agentName, held: t('held.computer') }}
                    components={{ b, i: <i aria-hidden /> }}
                  />
                )
              ) : isControl ? (
                <Trans
                  t={t}
                  i18nKey="label.remoteDesktop.controlling"
                  values={{ device: rd.deviceName }}
                  components={{ b }}
                />
              ) : (
                <Trans
                  t={t}
                  i18nKey="label.remoteDesktop.viewing"
                  values={{ device: rd.deviceName }}
                  components={{ b }}
                />
              )}
            </span>
            {isControl ? (
              <>
                <button
                  type="button"
                  className="kco-float__btn"
                  {...actionHandlers('rd-read-only')}
                >
                  {t('actions.readOnly')}
                </button>
                <button
                  type="button"
                  className="kco-float__btn kco-float__btn--quiet"
                  {...actionHandlers('rd-disconnect')}
                >
                  <Glyph icon={StopCircleIcon} />
                  {t('actions.disconnect')}
                  <kbd>{stopShortcutText(shortcut, api.platform)}</kbd>
                </button>
              </>
            ) : (
              <button
                type="button"
                className="kco-float__btn kco-float__btn--danger"
                {...actionHandlers('rd-disconnect')}
              >
                <Glyph icon={StopCircleIcon} />
                {t('actions.disconnect')}
                <kbd>{stopShortcutText(shortcut, api.platform)}</kbd>
              </button>
            )}
            <button
              type="button"
              className="kco-float__btn kco-float__btn--icon"
              title={t('label.remoteDesktop.collapse')}
              aria-label={t('label.remoteDesktop.collapse')}
              onClick={handleManualTuck}
            >
              <Glyph icon={ArrowUp01Icon} size={13} />
            </button>
          </span>
        </div>
      )}
    </div>
  )
}

function ComputerUseFloatingLabel({
  state,
  api,
  shortcut,
}: {
  state: ComputerOverlayState
  api: ComputerOverlayApi
  shortcut: string
}) {
  const { t } = useTranslation(['control', 'session'])
  const box = useRef<HTMLDivElement>(null)
  const actionHandlers = useImmediateOverlayAction(api)

  // The window takes the label's size, with room for its shadow.
  useLayoutEffect(() => {
    const element = box.current
    if (!element) return
    const report = () => {
      const { width, height } = element.getBoundingClientRect()
      api.resize(width + 2 * MARGIN.x, height + MARGIN.top + MARGIN.bottom)
    }
    report()
    const observer = new ResizeObserver(report)
    observer.observe(element)
    return () => observer.disconnect()
  }, [api])

  const b = <b dir="auto" />
  const agent = state.agentName
  const sourceHost = state.sourceHostName?.trim() || null
  const targetHost = state.targetHostName?.trim() || null
  const theirs = state.control === 'you'
  return (
    <div className="kco-float-room" style={{ padding: `${MARGIN.top}px ${MARGIN.x}px 0` }}>
      <div ref={box} role="status" className="kco-float" data-control={state.control}>
        <span key={state.control} className="kco-float__in">
          {theirs ? (
            <>
              {isAgentId(state.agentId) && <StaticAgentMark agent={state.agentId} size={14} />}
              <span className="kco-float__text">
                {sourceHost ? (
                  <Trans
                    t={t}
                    i18nKey="label.computer.remoteYou"
                    values={{
                      agent,
                      host: sourceHost,
                      held: state.app ?? t('held.computer'),
                    }}
                    components={{ b, i: <i aria-hidden /> }}
                  />
                ) : targetHost ? (
                  <Trans
                    t={t}
                    i18nKey="label.computer.remoteHostYou"
                    values={{
                      agent,
                      host: targetHost,
                      held: state.app ?? t('held.computer'),
                    }}
                    components={{ b, i: <i aria-hidden /> }}
                  />
                ) : (
                  <Trans
                    t={t}
                    i18nKey="label.computer.you"
                    values={{ agent, held: state.app ?? t('held.computer') }}
                    components={{ b, i: <i aria-hidden /> }}
                  />
                )}
              </span>
              <button
                type="button"
                className="kco-float__btn kco-float__btn--solid"
                {...actionHandlers('hand-back')}
              >
                {t('actions.handBack')}
              </button>
            </>
          ) : (
            <>
              {state.appIcon ? (
                <img src={state.appIcon} alt="" className="kco-float__icon" draggable={false} />
              ) : (
                <Glyph icon={ComputerIcon} size={15} />
              )}
              <span className="kco-float__text">
                {sourceHost ? (
                  <Trans
                    t={t}
                    i18nKey="label.computer.remoteAgent"
                    values={{
                      agent,
                      host: sourceHost,
                      target: state.app ?? t('target.computer'),
                    }}
                    components={{ b }}
                  />
                ) : targetHost ? (
                  <Trans
                    t={t}
                    i18nKey="label.computer.remoteHostAgent"
                    values={{
                      agent,
                      host: targetHost,
                      target: state.app ?? t('target.computer'),
                    }}
                    components={{ b }}
                  />
                ) : (
                  <Trans
                    t={t}
                    i18nKey="label.computer.agent"
                    values={{ agent, target: state.app ?? t('target.computer') }}
                    components={{ b }}
                  />
                )}
              </span>
              <button type="button" className="kco-float__btn" {...actionHandlers('take-over')}>
                {t('actions.takeOver')}
              </button>
              <button
                type="button"
                className="kco-float__btn kco-float__btn--quiet"
                title={t('session:computerBar.stopLabel')}
                {...actionHandlers('stop')}
              >
                <Glyph icon={StopCircleIcon} />
                {t('actions.stop')}
                <kbd>{stopShortcutText(shortcut, api.platform)}</kbd>
              </button>
            </>
          )}
        </span>
      </div>
    </div>
  )
}
