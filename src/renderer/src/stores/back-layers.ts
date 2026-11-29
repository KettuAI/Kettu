import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { create } from 'zustand'

/** An active UI overlay layer that mobile browser back navigation should dismiss before leaving the app. */
export interface BackLayer {
  id: string
  seq: number
  dismiss: () => void
}

interface BackLayersStore {
  layers: Record<string, BackLayer>
}

let nextSeq = 0

export const useBackLayersStore = create<BackLayersStore>()(() => ({
  layers: {},
}))

/** Registers or updates a dismissible overlay layer in the back-navigation stack. */
export function setBackLayer(id: string, open: boolean, dismiss?: () => void): void {
  useBackLayersStore.setState((s) => {
    const existing = s.layers[id]
    if (!open) {
      if (!existing) return s
      const next = { ...s.layers }
      delete next[id]
      return { layers: next }
    }
    const handler = dismiss ?? existing?.dismiss
    if (!handler) return s
    if (existing) {
      if (existing.dismiss === handler) return s
      return { layers: { ...s.layers, [id]: { ...existing, dismiss: handler } } }
    }
    nextSeq += 1
    return { layers: { ...s.layers, [id]: { id, seq: nextSeq, dismiss: handler } } }
  })
}

/** Returns registered overlay layers ordered from oldest (bottom) to newest (top). */
export function orderedBackLayers(layers: Readonly<Record<string, BackLayer>>): BackLayer[] {
  return Object.values(layers).sort((a, b) => a.seq - b.seq)
}

/**
 * Bridges controlled and uncontrolled Base UI overlay roots so programmatic back dismissal closes
 * uncontrolled popups too instead of only flipping store state.
 */
export function useOverlayControl<Details>(
  open: boolean | undefined,
  defaultOpen: boolean | undefined,
  onOpenChange?: (open: boolean, details: Details) => void,
): {
  open: boolean
  onOpenChange: (open: boolean, details: Details) => void
} {
  const [self, setSelf] = useState(open ?? defaultOpen ?? false)
  const controlled = open ?? self
  const handleChange = useCallback(
    (next: boolean, details: Details) => {
      onOpenChange?.(next, details)
      if (!(details as { isCanceled?: boolean } | undefined)?.isCanceled) {
        setSelf(next)
      }
    },
    [onOpenChange],
  )
  return { open: controlled, onOpenChange: handleChange }
}

/** Registers a custom overlay component in the back-navigation layer stack while `open` is true. */
export function useBackLayer(open: boolean, dismiss: () => void): void {
  const id = useId()
  const dismissRef = useRef(dismiss)

  useEffect(() => {
    dismissRef.current = dismiss
  })

  useEffect(() => {
    setBackLayer(id, open, () => dismissRef.current())
    return () => setBackLayer(id, false)
  }, [id, open])
}
