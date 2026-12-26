import { useEffect, useState } from 'react'
import { MotionConfig } from 'motion/react'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import type { ComputerOverlayApi, ComputerOverlayState } from '@shared/computer-overlay'
import { shownReduceMotion } from '@shared/settings'
import { useOverlaySettings } from '@renderer/components/control/overlay-runtime'
import { WindowLight } from './window-light'

const FloatingLabel = lazyPart(() => import('./floating-label'))

const api = window.kettu as unknown as ComputerOverlayApi

export function OverlayRoot() {
  const [state, setState] = useState<ComputerOverlayState | null>(null)
  const reduceMotion = useOverlaySettings((s) => shownReduceMotion(s.appearance))
  useEffect(() => api.onState(setState), [])
  if (!state) return null
  return (
    <MotionConfig reducedMotion={reduceMotion === 'always' ? 'always' : 'user'}>
      {api.part === 'light' ? (
        <WindowLight state={state} />
      ) : (
        <PartBoundary>
          <FloatingLabel state={state} api={api} />
        </PartBoundary>
      )}
    </MotionConfig>
  )
}
