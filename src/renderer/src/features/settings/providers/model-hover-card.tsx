// The card a model chip shows while pointed at: its id, limits, abilities and prices, and the way
// to edit them. One card for the whole list: it opens beside the first chip and glides to the next.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { resolveFloatingTooltipPosition } from '@shared/provider-model-display'
import type { ProviderModel } from '@shared/providers'
import { useProtectedContainer } from '@renderer/components/ui/protected-surface'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { hasCaptionButtons, TITLE_ROW } from '@renderer/lib/platform'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { ModelCardBody } from './model-card-body'

/** A pointer that only passes over the list opens nothing. */
const OPEN_MS = 160
/** With the card open, chips crossed on the way to another one do not flash by in it. */
const MOVE_MS = 80
/** The card stays this long after the pointer left, so it can be reached across the gap. */
const LEAVE_MS = 140
/** As long as the card takes to fade out (`.kmp-mcard`). */
const EXIT_MS = 150

interface Hovered {
  modelId: string
  anchor: HTMLElement
}

/** Puts the card against the chip; it glides there when it was at another one. */
function placeCard(card: HTMLElement, anchor: HTMLElement, glides: boolean): void {
  const { top, left, placement } = resolveFloatingTooltipPosition(
    anchor.getBoundingClientRect(),
    // The size it has in the layout: while it opens it is drawn a little smaller.
    { width: card.offsetWidth, height: card.offsetHeight },
    {
      width: window.innerWidth,
      height: window.innerHeight,
      topPadding: hasCaptionButtons ? TITLE_ROW : 8,
    },
  )
  card.toggleAttribute('data-glides', glides)
  card.dataset.side = placement
  card.style.translate = `${Math.round(left)}px ${Math.round(top)}px`
}

/** Closes the card when what holds its chip scrolls, or the window changes. */
function useDismiss(anchor: HTMLElement | null, close: () => void): void {
  useEffect(() => {
    if (!anchor) return
    const onScroll = (event: Event) => {
      const target = event.target
      if (target instanceof Node && !target.contains(anchor)) return
      close()
    }
    // A protected surface keeps its content in a shadow root, whose scrolling stays inside it.
    const root = anchor.getRootNode()
    root.addEventListener('scroll', onScroll, true)
    if (root !== document) document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', close)
    return () => {
      root.removeEventListener('scroll', onScroll, true)
      if (root !== document) document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', close)
    }
  }, [anchor, close])
}

export interface ModelHoverCard {
  card: ReactNode
  /** Spread on each chip. */
  chipProps: (model: ProviderModel) => {
    onPointerEnter: (event: React.PointerEvent<HTMLElement>) => void
    onPointerLeave: () => void
    onContextMenu?: (event: React.MouseEvent<HTMLElement>) => void
  }
  close: () => void
}

export function useModelHoverCard(
  models: readonly ProviderModel[],
  onEdit?: (model: ProviderModel) => void,
): ModelHoverCard {
  // The chip whose model the card tells about, kept while it fades out.
  const [hovered, setHovered] = useState<Hovered | null>(null)
  const [open, setOpen] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)
  const placedAt = useRef<HTMLElement | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const container = useProtectedContainer()

  const keep = useCallback(() => window.clearTimeout(timer.current), [])
  const later = useCallback((ms: number, run: () => void) => {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(run, ms)
  }, [])
  const close = useCallback(() => {
    setOpen(false)
    later(EXIT_MS, () => setHovered(null))
  }, [later])
  const leave = useCallback(() => later(LEAVE_MS, close), [later, close])
  useEffect(() => keep, [keep])

  const model = useMemo(
    () => (hovered ? (models.find((item) => item.id === hovered.modelId) ?? null) : null),
    [hovered, models],
  )
  const anchor = model ? (hovered?.anchor ?? null) : null
  useOverlayPresence(anchor !== null, { passive: true })
  useDismiss(anchor, close)
  useLayoutEffect(() => {
    const card = cardRef.current
    if (!card || !anchor) {
      placedAt.current = null
      return
    }
    if (!open || !anchor.isConnected) {
      delete card.dataset.open
      return
    }
    placeCard(card, anchor, placedAt.current !== null && placedAt.current !== anchor)
    placedAt.current = anchor
    card.dataset.open = ''
  }, [anchor, model, open])

  const edit = (target: ProviderModel) => {
    close()
    onEdit?.(target)
  }

  const chipProps: ModelHoverCard['chipProps'] = (target) => ({
    onPointerEnter: (event) => {
      if (event.pointerType === 'touch') return
      const chip = event.currentTarget
      later(hovered ? MOVE_MS : OPEN_MS, () => {
        setHovered({ modelId: target.id, anchor: chip })
        setOpen(true)
      })
    },
    onPointerLeave: leave,
    ...(onEdit
      ? {
          onContextMenu: (event) => {
            event.preventDefault()
            edit(target)
          },
        }
      : {}),
  })

  const host = container ?? (typeof document === 'undefined' ? null : document.body)
  if (!model || !host) return { card: null, chipProps, close }

  const card = createPortal(
    <HostPopoverTopLayer>
      <div
        ref={cardRef}
        className="kmp-mcard"
        data-overlay-layer=""
        onPointerEnter={keep}
        onPointerLeave={leave}
      >
        <ModelCardBody
          key={model.id}
          model={model}
          onEdit={onEdit ? () => edit(model) : undefined}
        />
      </div>
    </HostPopoverTopLayer>,
    host,
  )
  return { card, chipProps, close }
}
