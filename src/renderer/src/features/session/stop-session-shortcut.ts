// Session Stop keyboard shortcut runtime gate, double-Esc arming state, and UI hint formatting.

import { create } from 'zustand'
import { useTranslation } from 'react-i18next'
import {
  DOUBLE_ESC_WINDOW_MS,
  DoubleEscGate,
  formatShortcutForPlatform,
  isPlainEscapeEvent,
  sanitizeStopSessionShortcut,
  stopSessionMode,
  type ShortcutKeyEventLike,
  type StopSessionKeyOutcome,
  type StopSessionShortcut,
} from '@shared/shortcuts'
import { platform } from '@renderer/lib/platform'
import { isShortcutRecordingActive } from '@renderer/lib/shortcuts'
import { useSettingsStore } from '@renderer/stores/settings'

interface StopSessionArmState {
  armedSessionId: string | null
}

const useStopSessionArmStore = create<StopSessionArmState>()(() => ({ armedSessionId: null }))

const gate = new DoubleEscGate(DOUBLE_ESC_WINDOW_MS)
let armTimer: ReturnType<typeof setTimeout> | undefined

/** Clears any pending double-Esc arming state across sessions. */
export function resetStopSessionArm(): void {
  clearTimeout(armTimer)
  armTimer = undefined
  gate.reset()
  if (useStopSessionArmStore.getState().armedSessionId !== null) {
    useStopSessionArmStore.setState({ armedSessionId: null })
  }
}

/**
 * Evaluates a keydown event against `settings.shortcuts.stopSession`.
 * Returns `'stop'` to cancel the active turn, `'arm'` after the first Esc in `'double-esc'` mode,
 * or `'none'` when the event does not act on the Stop shortcut.
 */
export function handleStopSessionKey(
  event: ShortcutKeyEventLike & { repeat?: boolean },
  sessionId: string,
  options?: { hasWaitingCard?: boolean },
): StopSessionKeyOutcome {
  if (isShortcutRecordingActive()) return 'none'
  const setting = sanitizeStopSessionShortcut(
    useSettingsStore.getState().settings.shortcuts?.stopSession,
  )
  // Waiting permission/question cards keep plain Esc for Deny; only a custom Stop binding bypasses.
  if (options?.hasWaitingCard && stopSessionMode(setting) !== 'custom') {
    resetStopSessionArm()
    return 'none'
  }
  const outcome = gate.handle(event, setting, platform, sessionId, Date.now())
  if (outcome === 'arm') {
    clearTimeout(armTimer)
    useStopSessionArmStore.setState({ armedSessionId: sessionId })
    armTimer = setTimeout(() => {
      armTimer = undefined
      gate.reset()
      useStopSessionArmStore.setState({ armedSessionId: null })
    }, DOUBLE_ESC_WINDOW_MS)
    return 'arm'
  }
  if (outcome === 'stop') {
    resetStopSessionArm()
    return 'stop'
  }
  if (!isPlainEscapeEvent(event) && useStopSessionArmStore.getState().armedSessionId !== null) {
    resetStopSessionArm()
  }
  return 'none'
}

export type ComposerStopAction = 'none' | 'consume' | 'deny' | 'stop'

/** Classifies a composer keydown for waiting-card Esc deny or configured Stop session shortcut. */
export function resolveComposerStopAction(
  event: ShortcutKeyEventLike & { repeat?: boolean },
  sessionId: string,
  hasWaitingCard: boolean,
  holdsMessage: boolean,
): ComposerStopAction {
  if (isPlainEscapeEvent(event) && hasWaitingCard) {
    return holdsMessage ? 'consume' : 'deny'
  }
  const outcome = handleStopSessionKey(event, sessionId, { hasWaitingCard })
  if (outcome === 'arm') return 'consume'
  if (outcome === 'stop') return 'stop'
  return 'none'
}

/** Reactive normalized `shortcuts.stopSession` setting. */
export function useStopSessionShortcut(): StopSessionShortcut {
  return useSettingsStore((s) => sanitizeStopSessionShortcut(s.settings.shortcuts?.stopSession))
}

/** Whether double-Esc is currently armed for `sessionId` waiting for the second press. */
export function useStopSessionArmed(sessionId: string): boolean {
  return useStopSessionArmStore((s) => s.armedSessionId === sessionId)
}

/** Formats the active Stop shortcut for tooltips and composer hints, or null when disabled. */
export function formatStopSessionHint(
  setting: StopSessionShortcut,
  doubleEscLabel: string,
  platformName = platform,
): string | null {
  const normalized = sanitizeStopSessionShortcut(setting)
  if (normalized === 'off') return null
  if (normalized === 'esc') return 'Esc'
  if (normalized === 'double-esc') return doubleEscLabel
  return formatShortcutForPlatform(normalized, platformName)
}

export type RunningPlaceholderKey =
  | 'prompt.placeholder.pressEscAgain'
  | 'prompt.placeholder.runningQuickReplyTouch'
  | 'prompt.placeholder.runningSteerTouch'
  | 'prompt.placeholder.runningTouch'
  | 'prompt.placeholder.runningQuickReply'
  | 'prompt.placeholder.runningSteer'
  | 'prompt.placeholder.runningQueue'
  | 'prompt.placeholder.runningQuickReplyShortcut'
  | 'prompt.placeholder.runningSteerShortcut'
  | 'prompt.placeholder.runningQueueShortcut'

/** Hook returning the localized running-session placeholder reflecting Stop shortcut & double-Esc arm state. */
export function useRunningComposerPlaceholder(
  sessionId: string,
  mode: 'quickReply' | 'steer' | 'queue',
  phone: boolean,
  effectiveEscapeCancels: boolean,
): string {
  const { t } = useTranslation('composer')
  const stopSession = useStopSessionShortcut()
  const armed = useStopSessionArmed(sessionId)
  const spec = runningPlaceholderSpec(
    mode,
    phone,
    effectiveEscapeCancels,
    stopSession,
    armed,
    t('prompt.doubleEscShortcut'),
  )
  return spec.shortcut ? t(spec.key, { shortcut: spec.shortcut }) : t(spec.key)
}
/** Computes the i18n key and optional shortcut hint for a running composer placeholder. */
export function runningPlaceholderSpec(
  mode: 'quickReply' | 'steer' | 'queue',
  phone: boolean,
  effectiveEscapeCancels: boolean,
  stopSession: StopSessionShortcut,
  armed: boolean,
  doubleEscLabel: string,
): { key: RunningPlaceholderKey; shortcut?: string } {
  if (!phone && effectiveEscapeCancels && armed) {
    return { key: 'prompt.placeholder.pressEscAgain' }
  }
  const hint =
    !phone && effectiveEscapeCancels ? formatStopSessionHint(stopSession, doubleEscLabel) : null
  if (!hint) {
    return {
      key:
        mode === 'quickReply'
          ? 'prompt.placeholder.runningQuickReplyTouch'
          : mode === 'steer'
            ? 'prompt.placeholder.runningSteerTouch'
            : 'prompt.placeholder.runningTouch',
    }
  }
  if (stopSession === 'esc') {
    return {
      key:
        mode === 'quickReply'
          ? 'prompt.placeholder.runningQuickReply'
          : mode === 'steer'
            ? 'prompt.placeholder.runningSteer'
            : 'prompt.placeholder.runningQueue',
    }
  }
  return {
    key:
      mode === 'quickReply'
        ? 'prompt.placeholder.runningQuickReplyShortcut'
        : mode === 'steer'
          ? 'prompt.placeholder.runningSteerShortcut'
          : 'prompt.placeholder.runningQueueShortcut',
    shortcut: hint,
  }
}
