import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttentionNotice } from './attention'
import {
  collapseMergedTitles,
  createAttentionToastController,
  DEFAULT_EVENT_TOAST_DURATION_MS,
  DEFAULT_IN_APP_TOAST_DURATION,
  IN_APP_TOAST_DURATIONS,
  inAppToastDurationMs,
  isInAppToastDuration,
  MAX_MERGED_TITLES,
  type AttentionToastRenderPayload,
  type InAppToastDuration,
} from './attention-toast'

function sessionNotice(
  sessionId: string,
  kind: 'turn-ended' | 'permission' | 'error' | 'routine-ended' = 'turn-ended',
  title = `Session ${sessionId}`,
): AttentionNotice {
  return { sessionId, kind, title, body: `${title} body` }
}

function taskNotice(
  taskId: string,
  kind: 'task-ended' | 'task-needs-you' = 'task-ended',
  sessionId?: string,
): AttentionNotice {
  return {
    taskId,
    ...(sessionId ? { sessionId } : {}),
    kind,
    title: `Task ${taskId}`,
    body: `Task ${taskId} body`,
  }
}

/**
 * Fake toaster harness mirroring AffectToaster's timer semantics:
 * - auto-dismisses finite durations via setTimeout
 * - keeps Infinity open indefinitely until dismissed
 * - pauses remaining time on hover and resumes on leave
 * - updates in place and restarts timer when called with an existing id
 */
function createFakeToaster() {
  let seq = 0
  let current: {
    id: string
    payload: AttentionToastRenderPayload
    onClosed: () => void
    remaining: number
    startedAt: number | null
    timer: ReturnType<typeof setTimeout> | null
    paused: boolean
  } | null = null
  const showCalls: AttentionToastRenderPayload[] = []

  const clearTimer = (): void => {
    if (current?.timer !== null && current?.timer !== undefined) {
      clearTimeout(current.timer)
      current.timer = null
    }
  }

  const arm = (): void => {
    if (!current || current.paused || !Number.isFinite(current.remaining)) return
    current.startedAt = Date.now()
    const targetId = current.id
    current.timer = setTimeout(
      () => {
        dismiss(targetId)
      },
      Math.max(0, current.remaining),
    )
  }

  const dismiss = (id: string | number): void => {
    if (!current || current.id !== String(id)) return
    clearTimer()
    const closed = current
    current = null
    closed.onClosed()
  }

  const show = (payload: AttentionToastRenderPayload, onClosed: () => void): string => {
    showCalls.push(payload)
    const id =
      payload.id !== undefined && current && current.id === String(payload.id)
        ? current.id
        : `toast-${++seq}`
    const wasPaused = current?.id === id ? current.paused : false
    clearTimer()
    current = {
      id,
      payload,
      onClosed,
      remaining: payload.durationMs,
      startedAt: null,
      timer: null,
      paused: wasPaused,
    }
    arm()
    return id
  }

  const hover = (): void => {
    if (!current || current.paused) return
    current.paused = true
    if (current.timer !== null && current.startedAt !== null) {
      current.remaining -= Date.now() - current.startedAt
      clearTimer()
      current.startedAt = null
    }
  }

  const leave = (): void => {
    if (!current || !current.paused) return
    current.paused = false
    arm()
  }

  return {
    show,
    dismiss,
    hover,
    leave,
    showCalls,
    current: () => current,
  }
}

describe('in-app attention toast duration, collapsing, dismiss-all, and auto-dismiss (#9979)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-25T08:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('validates and maps duration presets, preserving 6000ms default for eventToast', () => {
    expect(IN_APP_TOAST_DURATIONS).toEqual(['6s', '15s', '30s', 'manual'])
    expect(DEFAULT_IN_APP_TOAST_DURATION).toBe('6s')
    expect(DEFAULT_EVENT_TOAST_DURATION_MS).toBe(6_000)

    expect(inAppToastDurationMs('6s')).toBe(6_000)
    expect(inAppToastDurationMs('15s')).toBe(15_000)
    expect(inAppToastDurationMs('30s')).toBe(30_000)
    expect(inAppToastDurationMs('manual')).toBe(Infinity)

    expect(isInAppToastDuration('6s')).toBe(true)
    expect(isInAppToastDuration('manual')).toBe(true)
    expect(isInAppToastDuration('10s')).toBe(false)
    expect(isInAppToastDuration(6000)).toBe(false)
  })

  it.each([
    ['6s', 6_000],
    ['15s', 15_000],
    ['30s', 30_000],
  ] as const)('auto-dismisses after %s (%d ms) with fake timers', (setting, expectedMs) => {
    const toaster = createFakeToaster()
    const controller = createAttentionToastController({
      getDuration: () => setting,
      isVisible: () => false,
      show: toaster.show,
      dismiss: toaster.dismiss,
    })

    controller.push(sessionNotice('s1'))
    expect(toaster.current()?.payload.durationMs).toBe(expectedMs)
    expect(controller.activeState()?.keys).toEqual(['s1'])

    vi.advanceTimersByTime(expectedMs - 1)
    expect(toaster.current()).not.toBeNull()

    vi.advanceTimersByTime(1)
    expect(toaster.current()).toBeNull()
    expect(controller.activeState()).toBeNull()
  })

  it('keeps notices visible indefinitely in manual mode until closed or viewed', () => {
    const toaster = createFakeToaster()
    const controller = createAttentionToastController({
      getDuration: () => 'manual',
      isVisible: () => false,
      show: toaster.show,
      dismiss: toaster.dismiss,
    })

    controller.push(sessionNotice('s1'))
    expect(toaster.current()?.payload.durationMs).toBe(Infinity)

    vi.advanceTimersByTime(60 * 60 * 1_000)
    expect(toaster.current()).not.toBeNull()
    expect(controller.activeState()?.keys).toEqual(['s1'])
  })

  it('pauses countdown on hover and restarts countdown when a new notice merges', () => {
    const toaster = createFakeToaster()
    const controller = createAttentionToastController({
      getDuration: () => '15s',
      isVisible: () => false,
      show: toaster.show,
      dismiss: toaster.dismiss,
    })

    controller.push(sessionNotice('s1'))
    vi.advanceTimersByTime(10_000)
    toaster.hover()
    vi.advanceTimersByTime(30_000)
    expect(toaster.current()).not.toBeNull()

    toaster.leave()
    vi.advanceTimersByTime(4_000)
    expect(toaster.current()).not.toBeNull()

    // New notice merges into the same toast and restarts the full 15s timer.
    const firstId = toaster.current()!.id
    controller.push(sessionNotice('s2', 'permission'))
    expect(toaster.current()?.id).toBe(firstId)
    expect(toaster.current()?.payload.notices).toHaveLength(2)
    expect(toaster.current()?.payload.hasMultiple).toBe(true)

    vi.advanceTimersByTime(14_999)
    expect(toaster.current()).not.toBeNull()

    vi.advanceTimersByTime(1)
    expect(toaster.current()).toBeNull()
  })

  it('collapses many notices into one toast without filling the window and dismisses all at once', () => {
    const toaster = createFakeToaster()
    const controller = createAttentionToastController({
      getDuration: () => 'manual',
      isVisible: () => false,
      show: toaster.show,
      dismiss: toaster.dismiss,
    })

    for (let i = 1; i <= 6; i++) {
      controller.push(sessionNotice(`s${i}`, 'turn-ended', `Bot work ${i}`))
    }

    // All 6 notices collapse into a single toast id.
    const firstId = toaster.current()!.id
    expect(toaster.showCalls).toHaveLength(6)
    expect(toaster.current()?.id).toBe(firstId)
    expect(toaster.current()?.payload.notices).toHaveLength(6)
    expect(toaster.current()?.payload.hasMultiple).toBe(true)

    const collapsed = collapseMergedTitles(
      [...toaster.current()!.payload.notices].reverse().map((n) => n.title),
    )
    expect(collapsed.visible).toHaveLength(MAX_MERGED_TITLES)
    expect(collapsed.visible).toEqual(['Bot work 6', 'Bot work 5', 'Bot work 4'])
    expect(collapsed.overflowCount).toBe(3)

    // Dismiss all clears all 6 notices at once.
    expect(controller.dismissAll()).toBe(true)
    expect(toaster.current()).toBeNull()
    expect(controller.activeState()).toBeNull()
    expect(controller.dismissAll()).toBe(false)
  })

  it('auto-dismisses a notice when its session or task opens by any route', () => {
    const visibleSessions = new Set<string>()
    let visibleTaskId: string | null = null
    const toaster = createFakeToaster()
    const controller = createAttentionToastController({
      getDuration: () => 'manual',
      isVisible: (notice) =>
        'taskId' in notice
          ? visibleTaskId === notice.taskId ||
            (notice.sessionId !== undefined && visibleSessions.has(notice.sessionId))
          : visibleSessions.has(notice.sessionId),
      show: toaster.show,
      dismiss: toaster.dismiss,
    })

    controller.push(sessionNotice('s1'))
    controller.push(sessionNotice('s2', 'permission'))
    controller.push(taskNotice('t1', 'task-ended', 'step-1'))
    expect(controller.activeState()?.keys).toEqual(['s1', 's2', 'task:t1'])

    // Opening s2 (e.g. from sidebar or shortcut) removes only s2 and keeps s1 + t1.
    visibleSessions.add('s2')
    expect(controller.pruneVisible()).toBe(true)
    expect(controller.activeState()?.keys).toEqual(['s1', 'task:t1'])
    expect(toaster.current()?.payload.hasMultiple).toBe(true)
    expect(toaster.current()?.payload.durationMs).toBe(Infinity)

    // Opening the step session of task t1 removes t1, leaving only s1.
    visibleSessions.add('step-1')
    expect(controller.pruneVisible()).toBe(true)
    expect(controller.activeState()?.keys).toEqual(['s1'])
    expect(toaster.current()?.payload.hasMultiple).toBe(false)

    // Opening s1 dismisses the toast completely.
    visibleSessions.add('s1')
    expect(controller.pruneVisible()).toBe(true)
    expect(controller.activeState()).toBeNull()
    expect(toaster.current()).toBeNull()

    // A notice for an already-visible task is suppressed up front.
    visibleTaskId = 't2'
    expect(controller.push(taskNotice('t2', 'task-needs-you'))).toBe(false)
    expect(toaster.current()).toBeNull()
  })

  it('applies duration changes to subsequent toasts while leaving an already-open toast intact', () => {
    let setting: InAppToastDuration = '6s'
    const toaster = createFakeToaster()
    const controller = createAttentionToastController({
      getDuration: () => setting,
      isVisible: () => false,
      show: toaster.show,
      dismiss: toaster.dismiss,
    })

    controller.push(sessionNotice('s1'))
    vi.advanceTimersByTime(2_000)

    // Changing setting to manual does not mutate the already-running 6s toast.
    setting = 'manual'
    vi.advanceTimersByTime(4_000)
    expect(toaster.current()).toBeNull()

    // The next notice uses the updated manual setting.
    controller.push(sessionNotice('s2'))
    expect(toaster.current()?.payload.durationMs).toBe(Infinity)
    vi.advanceTimersByTime(60_000)
    expect(toaster.current()).not.toBeNull()

    // Switching back to 15s leaves the open persistent toast visible until a new notice merges.
    setting = '15s'
    vi.advanceTimersByTime(60_000)
    expect(toaster.current()).not.toBeNull()

    controller.push(sessionNotice('s3'))
    expect(toaster.current()?.payload.durationMs).toBe(15_000)
    vi.advanceTimersByTime(15_000)
    expect(toaster.current()).toBeNull()
  })

  it('keeps non-attention eventToast (e.g. session import feedback) at 6000ms even when toastDuration is manual', () => {
    const toaster = createFakeToaster()
    const controller = createAttentionToastController({
      getDuration: () => 'manual',
      isVisible: () => false,
      show: toaster.show,
      dismiss: toaster.dismiss,
    })

    // Attention notices stay open in manual mode, whereas operation feedback using the default
    // eventToast timeout still auto-dismisses after 6000ms under fake timers.
    controller.push(sessionNotice('s1'))
    expect(toaster.current()?.payload.durationMs).toBe(Infinity)

    let feedbackOpen = true
    const feedbackTimer = setTimeout(() => {
      feedbackOpen = false
    }, DEFAULT_EVENT_TOAST_DURATION_MS)

    vi.advanceTimersByTime(5_999)
    expect(feedbackOpen).toBe(true)
    expect(toaster.current()).not.toBeNull()

    vi.advanceTimersByTime(1)
    expect(feedbackOpen).toBe(false)
    expect(toaster.current()).not.toBeNull()
    clearTimeout(feedbackTimer)
  })
})
