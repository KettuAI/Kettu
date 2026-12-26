import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { estimateFlowLabelSize, type FlowEdgeRef, type FlowLabelSize } from '@shared/flow-layout'
import { cn } from '@renderer/lib/utils'

export interface EdgeLabelEntry {
  id: string
  text: string
}

function sameMeasurements(
  a: Readonly<Record<string, FlowLabelSize>>,
  b: Readonly<Record<string, FlowLabelSize>>,
): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    const prev = a[key]
    const next = b[key]
    if (!prev || !next || prev.width !== next.width || prev.height !== next.height) return false
  }
  return true
}

/**
 * Measures the actual unscaled DOM width and height of edge label pills in the chart's own font
 * and `--ui-scale`, re-measuring whenever labels, fonts, or UI scale change. Falls back to the
 * pure text estimator on the first render before the synchronous layout pass commits.
 */
export function useEdgeLabelSizes(
  entries: readonly EdgeLabelEntry[],
  labelClassName: string,
  estimateOptions?: { fontSize?: number; padX?: number; height?: number; maxWidth?: number },
): {
  labelSizeOf: (edge: FlowEdgeRef) => FlowLabelSize | null
  probe: ReactNode
} {
  const probeRef = useRef<HTMLDivElement>(null)
  const [measured, setMeasured] = useState<Record<string, FlowLabelSize>>({})

  const textById = useMemo(() => new Map(entries.map((entry) => [entry.id, entry.text])), [entries])
  const signature = useMemo(
    () => entries.map((entry) => `${entry.id}\0${entry.text}`).join('\n'),
    [entries],
  )

  useLayoutEffect(() => {
    const host = probeRef.current
    if (!host) return
    let alive = true
    let raf = 0

    const read = () => {
      if (!alive || !probeRef.current) return
      const next: Record<string, FlowLabelSize> = {}
      for (const el of probeRef.current.querySelectorAll<HTMLElement>('[data-flow-label-id]')) {
        const id = el.dataset.flowLabelId
        if (!id) continue
        const rect = el.getBoundingClientRect()
        const width = Math.ceil(rect.width)
        const height = Math.ceil(rect.height)
        if (width > 0 && height > 0) next[id] = { width, height }
      }
      setMeasured((prev) => (sameMeasurements(prev, next) ? prev : next))
    }

    read()

    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        if (raf) cancelAnimationFrame(raf)
        raf = requestAnimationFrame(read)
      })
      for (const el of host.querySelectorAll<HTMLElement>('[data-flow-label-id]')) {
        observer.observe(el)
      }
    }

    if (typeof document !== 'undefined' && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (alive) read()
      })
    }

    return () => {
      alive = false
      if (raf) cancelAnimationFrame(raf)
      observer?.disconnect()
    }
  }, [signature, labelClassName])

  const estFontSize = estimateOptions?.fontSize
  const estPadX = estimateOptions?.padX
  const estHeight = estimateOptions?.height
  const estMaxWidth = estimateOptions?.maxWidth

  const labelSizeOf = useCallback(
    (edge: FlowEdgeRef): FlowLabelSize | null => {
      const text = textById.get(edge.id)
      if (!text) return null
      return (
        measured[edge.id] ??
        estimateFlowLabelSize(text, {
          ...(estFontSize !== undefined ? { fontSize: estFontSize } : {}),
          ...(estPadX !== undefined ? { padX: estPadX } : {}),
          ...(estHeight !== undefined ? { height: estHeight } : {}),
          ...(estMaxWidth !== undefined ? { maxWidth: estMaxWidth } : {}),
        })
      )
    },
    [textById, measured, estFontSize, estPadX, estHeight, estMaxWidth],
  )

  const probe =
    entries.length > 0 ? (
      <div
        ref={probeRef}
        aria-hidden="true"
        className="pointer-events-none invisible absolute top-0 left-0 flex flex-col items-start contain-[layout_style]"
      >
        {entries.map((entry) => (
          <span
            key={entry.id}
            data-flow-label-id={entry.id}
            className={cn(labelClassName, 'static! transform-none!')}
          >
            {entry.text}
          </span>
        ))}
      </div>
    ) : null

  return { labelSizeOf, probe }
}
