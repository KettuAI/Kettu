import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react'
import type { SwarmMemberInfo } from '@shared/swarm'
import type { AgentId, ComputerUseView, SessionView } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { useToastFloor } from '@renderer/components/ui/toast'
import { eventOriginTarget } from '@renderer/lib/affect-popover'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { usePane } from '@renderer/features/split/pane-context'
import { SwarmWorkerTrayRow } from '@renderer/features/swarm/swarm-worker-bar'
import { WorkflowStepTrayRow } from '@renderer/features/tasks/step-tray-row'
import { useBackLayer } from '@renderer/stores/back-layers'
import { InterSessionQueueStack } from './inter-session-queue'
import type { SessionHead } from './session-head'
import { glideTrayRows } from './tray-glide'
import { SessionLiveDock } from './session-live-dock'
import { SshForwardsBar } from './ssh-forwards-bar'
import { TrayStateContext } from './tray-state-context'

type TrayKind = 'state' | 'live' | 'ssh-forwards' | 'inter-session'

type TrayProps = {
  /** The session's state row, the tray's topmost. */
  state?: ReactNode
  /** A notice about the message being written, such as an expired prompt cache: the bottom row. */
  notice?: ReactNode
  /** Called before opening a tray panel so an adjacent queue fan closes first. */
  onBeforeOpen?: () => void
  /** Imperative close handle so fanning the queue open closes any open tray panel. */
  closeRef?: RefObject<(() => void) | null>
} & (
  | {
      /** Only the state row (and optional active SSH forwards or read-only inter-session queue), standing above a non-composer bar. */
      alone: true
      session?: SessionHead
      sessionId?: string
      hostId?: string | null
    }
  | {
      alone?: false
      session: SessionView
      agentId: AgentId
      hostId: string | null
      computerView: ComputerUseView | null
      /** Whether active background work may show in the live dock. */
      showBackground: boolean
      /** Active Swarm worker metadata for direct-message sub-sessions. */
      swarmWorker?: SwarmMemberInfo
    }
)

/**
 * The rows in the composer's tray above the input, from the bottom up: a notice about the message
 * being written, inter-session waiting tasks, Swarm worker banner, who is operating or
 * background work, SSH forwards, and the session's state. One kind opens at a time; the tray then
 * grows upward over the thread at the height it had at rest, so the input never moves. Collapse,
 * Esc or a click outside closes it.
 */
export function ComposerTray(props: TrayProps) {
  const { state, notice, onBeforeOpen, closeRef } = props
  const session = props.alone ? (props.session ?? null) : props.session
  const pane = usePane()
  const focused = pane?.focused ?? true
  const root = useRef<HTMLDivElement>(null)
  const stack = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState<TrayKind | null>(null)
  useToastFloor('tray', stack, open !== null && focused)
  // The tray's height at rest while one kind is open, so the input stays where it was.
  const [restHeight, setRestHeight] = useState<number | null>(null)
  const [listMax, setListMax] = useState<number | null>(null)
  const [liveError, setLiveError] = useState<string | null>(null)
  const hasInterSessionQueue = (session?.pendingInterSession?.length ?? 0) > 0
  if ((open === 'inter-session' && !hasInterSessionQueue) || (open === 'state' && !state)) {
    setOpen(null)
    setRestHeight(null)
  }

  const closeImmediate = useCallback(() => {
    setOpen(null)
    setRestHeight(null)
  }, [])
  useLayoutEffect(() => {
    if (!closeRef) return
    closeRef.current = closeImmediate
    return () => {
      if (closeRef.current === closeImmediate) closeRef.current = null
    }
  }, [closeRef, closeImmediate])

  const close = useCallback(() => {
    const refocus = root.current?.contains(document.activeElement) ?? false
    setOpen(null)
    setRestHeight(null)
    if (refocus) emitAppEvent({ kind: 'focus-composer' })
  }, [])
  const show = useCallback(
    (kind: TrayKind) => {
      onBeforeOpen?.()
      if (open === null) setRestHeight(stack.current?.offsetHeight ?? 0)
      setOpen(kind)
    },
    [open, onBeforeOpen],
  )
  const onLiveOpen = useCallback((next: boolean) => (next ? show('live') : close()), [show, close])
  const onSshForwardsOpen = useCallback(
    (next: boolean) => (next ? show('ssh-forwards') : close()),
    [show, close],
  )
  const onInterSessionOpen = useCallback(
    (next: boolean) => (next ? show('inter-session') : close()),
    [show, close],
  )
  const onStateOpen = useCallback(
    (next: boolean) => (next ? show('state') : close()),
    [show, close],
  )
  const stateTray = useMemo(
    () => ({ open: open === 'state', onOpenChange: onStateOpen }),
    [open, onStateOpen],
  )

  useBackLayer(open !== null, close)
  const alone = props.alone === true
  useLayoutEffect(() => glideTrayRows(stack.current), [alone])

  useEffect(() => {
    if (open === null) return
    stack.current
      ?.querySelector<HTMLElement>('[data-tray-collapse]')
      ?.focus({ preventScroll: true })
    const onPointerDown = (event: PointerEvent) => {
      const origin = eventOriginTarget(event)
      const target = origin instanceof Element ? origin : (event.target as Element | null)
      if (
        target &&
        (root.current?.contains(target) ||
          target.closest('.kettu-toasts, [data-kettu-top-layer="toast"]'))
      ) {
        return
      }
      // A click elsewhere leaves the focus where it lands.
      setOpen(null)
      setRestHeight(null)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      setOpen(null)
      setRestHeight(null)
      emitAppEvent({ kind: 'focus-composer' })
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  // The open inter-session queue keeps the whole tray within half of the session area.
  useLayoutEffect(() => {
    if (open !== 'inter-session' || restHeight === null) return
    const el = root.current
    const area = el?.closest('.ks-session-stage')
    const body = el?.closest('.ui-ccc__body')
    if (!el || !body) return
    const measure = () => {
      const list = stack.current?.querySelector('.ks-qlist__in')
      if (!stack.current || !list) return
      const below = body.getBoundingClientRect().height - restHeight
      const around = stack.current.offsetHeight - list.getBoundingClientRect().height
      const height = area?.clientHeight ?? window.innerHeight
      const max = Math.floor(height / 2 - below - around)
      setListMax((prev) => (prev === max ? prev : max))
    }
    measure()
    const target = area ?? document.documentElement
    const resizeDefer = createShellResizeDeferrer(el, measure)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      measure()
    })
    observer.observe(target)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [open, restHeight])

  const forwardsSessionId = props.alone ? (props.sessionId ?? null) : props.session.id
  const forwardsHostId = props.alone ? (props.hostId ?? null) : props.hostId

  const tray = (
    <div
      ref={root}
      data-kettu-slot="composer-tray"
      className={props.alone ? 'ks-tray ui-ccc__body' : 'ks-tray'}
      data-open={open ? '' : undefined}
      data-alone={props.alone ? '' : undefined}
      style={
        open && restHeight !== null ? ({ height: restHeight } satisfies CSSProperties) : undefined
      }
    >
      <div ref={stack} className="ks-tray__stack">
        {state && <TrayStateContext value={stateTray}>{state}</TrayStateContext>}
        {forwardsSessionId && (
          <SshForwardsBar
            sessionId={forwardsSessionId}
            hostId={forwardsHostId}
            open={open === 'ssh-forwards'}
            onOpenChange={onSshForwardsOpen}
          />
        )}
        {!props.alone && (
          <SessionLiveDock
            sessionId={props.session.id}
            agentId={props.agentId}
            hostId={props.hostId}
            computerView={props.computerView}
            showSurfaces
            showBackground={props.showBackground}
            open={open === 'live'}
            onOpenChange={onLiveOpen}
            error={liveError}
            onError={setLiveError}
          />
        )}
        {!props.alone && props.swarmWorker && (
          <SwarmWorkerTrayRow sessionId={props.session.id} swarmMember={props.swarmWorker} />
        )}
        {!props.alone && (
          <WorkflowStepTrayRow sessionId={props.session.id} session={props.session} />
        )}
        {session && hasInterSessionQueue && (
          <InterSessionQueueStack
            session={session}
            open={open === 'inter-session'}
            onOpenChange={onInterSessionOpen}
            maxListHeight={open === 'inter-session' ? listMax : null}
          />
        )}
        {notice}
      </div>
    </div>
  )
  // Alone, it takes the composer's own tray, so its colors follow the composer's in every theme.
  return props.alone ? <div className="ui-ccc ks-tray-alone">{tray}</div> : tray
}
