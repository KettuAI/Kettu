import { useCallback, useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  DEFAULT_SETTINGS,
  type AutoExpandDepth,
  type AutoExpandTools,
  type ThoughtExpandMode,
} from '@shared/settings'
import type { ThreadEntry } from '@shared/thread'
import type { ToolCallStatus } from '@renderer/components/affect/tool-call-card'
import { useSettingsStore } from '@renderer/stores/settings'

// Longer than an opening's entrance plays (session.css), so its class outlasts it.
const ENTRANCE_MS = 600

export interface ThreadExpandPrefs {
  autoExpandTools: AutoExpandTools
  autoExpandDepth: AutoExpandDepth
  thoughtExpand: ThoughtExpandMode
}

export function useThreadExpandPrefs(): ThreadExpandPrefs {
  return useSettingsStore(
    useShallow((s) => ({
      autoExpandTools: s.settings.thread.autoExpandTools ?? DEFAULT_SETTINGS.thread.autoExpandTools,
      autoExpandDepth: s.settings.thread.autoExpandDepth ?? DEFAULT_SETTINGS.thread.autoExpandDepth,
      thoughtExpand: s.settings.thread.thoughtExpand ?? DEFAULT_SETTINGS.thread.thoughtExpand,
    })),
  )
}

export function expandPrefsKey(prefs: ThreadExpandPrefs): string {
  return `${prefs.autoExpandTools}:${prefs.autoExpandDepth}:${prefs.thoughtExpand}`
}

export function shouldAutoExpandRun(
  entries: readonly { kind: ThreadEntry['kind']; facts?: { status: ToolCallStatus } | null }[],
  prefs: ThreadExpandPrefs,
): boolean {
  let hasThought = false
  let hasNonThought = false
  let hasFailedTool = false
  for (const entry of entries) {
    if (entry.kind === 'thought') hasThought = true
    else {
      hasNonThought = true
      if (entry.kind === 'tool' && entry.facts?.status === 'error') hasFailedTool = true
    }
  }
  return (
    (prefs.thoughtExpand === 'expanded' && hasThought) ||
    (prefs.autoExpandTools === 'failed' && hasFailedTool) ||
    (prefs.autoExpandTools === 'all' && hasNonThought)
  )
}

export function shouldAutoExpandGroup(prefs: ThreadExpandPrefs): boolean {
  return prefs.autoExpandTools === 'all'
}

export function shouldAutoExpandStep(
  entry: ThreadEntry,
  status: ToolCallStatus,
  prefs: ThreadExpandPrefs,
): boolean {
  if (entry.kind === 'thought') return prefs.thoughtExpand === 'expanded'
  if (entry.kind !== 'tool') return false
  if (prefs.autoExpandTools === 'none' || prefs.autoExpandDepth === 'groups') return false
  return prefs.autoExpandTools === 'all' || status === 'error'
}

export function shouldAutoExpandFull(status: ToolCallStatus, prefs: ThreadExpandPrefs): boolean {
  if (prefs.autoExpandTools === 'none' || prefs.autoExpandDepth !== 'full') return false
  return prefs.autoExpandTools === 'all' || status === 'error'
}

/**
 * Tracks a collapsible card or group with auto-expand preferences: content mounts lazily once
 * first opened and stays mounted so closing animates smoothly. Changing the user's thread expand
 * settings resets the state to match; manual clicks stay respected across status updates.
 */
export function useAutoExpand(
  autoOpen: boolean,
  prefKey?: string,
  forceOpenNonce = 0,
): {
  open: boolean
  opened: boolean
  onOpenChange: (open: boolean) => void
  opening: boolean
} {
  const initialOpen = autoOpen || forceOpenNonce > 0
  const [open, setOpen] = useState(initialOpen)
  const [opened, setOpened] = useState(initialOpen)
  const [opening, setOpening] = useState(false)
  const [userToggled, setUserToggled] = useState(false)
  const [seenAuto, setSeenAuto] = useState(autoOpen)
  const [seenPref, setSeenPref] = useState(prefKey)
  const [seenForce, setSeenForce] = useState(forceOpenNonce)
  const timer = useRef<number | undefined>(undefined)

  if (prefKey !== seenPref) {
    setSeenPref(prefKey)
    setSeenAuto(autoOpen)
    setUserToggled(false)
    setOpen(autoOpen || forceOpenNonce > 0)
    if (autoOpen || forceOpenNonce > 0) setOpened(true)
  } else if (autoOpen !== seenAuto) {
    setSeenAuto(autoOpen)
    if (!userToggled) {
      setOpen(autoOpen)
      if (autoOpen) setOpened(true)
    }
  }
  if (forceOpenNonce !== seenForce) {
    setSeenForce(forceOpenNonce)
    if (forceOpenNonce > 0) {
      setOpen(true)
      setOpened(true)
    }
  }

  const onOpenChange = useCallback((next: boolean) => {
    setUserToggled(true)
    setOpen(next)
    if (next) setOpened(true)
    window.clearTimeout(timer.current)
    setOpening(next)
    if (next) timer.current = window.setTimeout(() => setOpening(false), ENTRANCE_MS)
  }, [])
  useEffect(() => () => window.clearTimeout(timer.current), [])
  return { open, opened, onOpenChange, opening }
}
