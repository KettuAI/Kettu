import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { shouldBringModalToFront } from '@renderer/lib/protected-surface-core'
import { activateTopLayer, deactivateTopLayer, nextTopLayerId } from '@renderer/lib/top-layer'
import { useProtectedContainer, useProtectedHostMode } from './protected-surface-context'
import { HostModalLayerContext, useHostModalLayerId } from './top-layer-context'

export { HostModalLayerContext, useHostModalLayerId }

// Full-viewport transparent pass-through styling locked with inline `!important` so third-party
// themes cannot turn an active host top-layer wrapper into an opaque backdrop over trust surfaces.
export function applyHostTopLayerWrapperStyle(element: HTMLElement): void {
  element.style.setProperty('position', 'fixed', 'important')
  element.style.setProperty('inset', '0', 'important')
  element.style.setProperty('width', '100vw', 'important')
  element.style.setProperty('height', '100vh', 'important')
  element.style.setProperty('max-width', 'none', 'important')
  element.style.setProperty('max-height', 'none', 'important')
  element.style.setProperty('margin', '0', 'important')
  element.style.setProperty('padding', '0', 'important')
  element.style.setProperty('border', '0', 'important')
  element.style.setProperty('background', 'transparent', 'important')
  element.style.setProperty('overflow', 'visible', 'important')
  element.style.setProperty('pointer-events', 'none', 'important')
  element.style.setProperty('box-sizing', 'border-box', 'important')
}

function ModalPortalPresenceProbe({ onChange }: { onChange: (mounted: boolean) => void }) {
  useLayoutEffect(() => {
    onChange(true)
    return () => onChange(false)
  }, [onChange])
  return null
}

// Manages a Light DOM top-layer host inside document.body for non-protected modal dialogs so
// Base UI inerting, focus trapping, and theme variables keep working while enforcing Modal > Toaster.
export function useHostModalContainer(
  enabled: boolean,
  open: boolean,
  activationKey?: string | number | null,
): {
  container: HTMLElement | null
  layerId: string
  portalProbe: ReactNode
} {
  const [layerId] = useState(() => nextTopLayerId('host-modal'))
  const [container, setContainer] = useState<HTMLElement | null>(null)
  const [portalMounted, setPortalMounted] = useState(false)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const prevOpenRef = useRef(false)
  const prevActivationKeyRef = useRef<string | number | null | undefined>(undefined)
  const shouldLive = enabled && (open || portalMounted)

  useLayoutEffect(() => {
    if (!shouldLive || typeof document === 'undefined' || !document.body) {
      prevOpenRef.current = false
      prevActivationKeyRef.current = undefined
      const existing = hostRef.current
      if (existing) {
        deactivateTopLayer(layerId)
        existing.remove()
        hostRef.current = null
      }
      // eslint-disable-next-line react-hooks/set-state-in-effect -- sync DOM portal container lifecycle
      setContainer((prev) => (prev === null ? prev : null))
      return
    }

    let host = hostRef.current
    if (!host) {
      host = document.createElement('div')
      host.setAttribute('popover', 'manual')
      host.setAttribute('data-kettu-top-layer', 'modal')
      host.className = 'kettu-host-top-layer'
      applyHostTopLayerWrapperStyle(host)
      document.body.appendChild(host)
      hostRef.current = host
      setContainer(host)
    }

    const bringToFront = shouldBringModalToFront(
      open,
      prevOpenRef.current,
      activationKey,
      prevActivationKeyRef.current,
    )
    prevOpenRef.current = open
    prevActivationKeyRef.current = activationKey

    if (open) {
      activateTopLayer({ id: layerId, element: host, tier: 'modal', bringToFront })
    }
  }, [shouldLive, open, layerId, activationKey])

  useEffect(() => {
    return () => {
      prevOpenRef.current = false
      prevActivationKeyRef.current = undefined
      const existing = hostRef.current
      if (!existing) return
      deactivateTopLayer(layerId)
      existing.remove()
      hostRef.current = null
    }
  }, [layerId])

  const onPortalPresence = useCallback((mounted: boolean) => {
    setPortalMounted(mounted)
  }, [])

  return {
    container: enabled ? container : null,
    layerId,
    portalProbe: enabled ? <ModalPortalPresenceProbe onChange={onPortalPresence} /> : null,
  }
}

/**
 * Promotes portaled non-modal overlays (Popover, Menu, Select, Combobox, HoverCard, Tooltip)
 * into the controlled host Top Layer while mounted, passing through unchanged only inside
 * protected overlay modals (which already sit in the highest top-layer tier).
 */
export function HostPopoverTopLayer({ children }: { children: ReactNode }) {
  const protectedContainer = useProtectedContainer()
  const protectedMode = useProtectedHostMode()
  if (protectedContainer !== null && protectedMode === 'overlay') return <>{children}</>
  return <HostPopoverTopLayerInner>{children}</HostPopoverTopLayerInner>
}

// Runs as the first child so its layout effect promotes the wrapper into the Top Layer before
// sibling positioners measure their popups, avoiding a second synchronous render pass.
function TopLayerActivator({
  layerId,
  ownerModalId,
}: {
  layerId: string
  ownerModalId: string | null
}) {
  const probeRef = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const el = probeRef.current?.parentElement
    if (!el) return
    applyHostTopLayerWrapperStyle(el)
    activateTopLayer({ id: layerId, element: el, tier: 'popover', ownerId: ownerModalId })
    return () => {
      deactivateTopLayer(layerId)
    }
  }, [layerId, ownerModalId])
  return <span ref={probeRef} hidden aria-hidden="true" />
}

function HostPopoverTopLayerInner({ children }: { children: ReactNode }) {
  const ownerModalId = useHostModalLayerId()
  const reactId = useId()
  const [layerId] = useState(() => nextTopLayerId(`host-popover-${reactId}`))

  return (
    <div popover="manual" data-kettu-top-layer="popover" className="kettu-host-top-layer">
      <TopLayerActivator layerId={layerId} ownerModalId={ownerModalId} />
      {children}
    </div>
  )
}
