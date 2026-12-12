import { lazy, Suspense, useEffect, useState } from 'react'
import { MotionConfig } from 'motion/react'
import type { ComputerOverlayApi, ComputerOverlayState } from '@shared/computer-overlay'
import { useOverlaySettings } from '@renderer/components/control/overlay-runtime'
import { WindowLight } from './window-light'

const FloatingLabel = lazy(() => import('./floating-label'))

const api = window.kettu as unknown as ComputerOverlayApi

export function OverlayRoot() {
  const [state, setState] = useState<ComputerOverlayState | null>(null)
  const reduceMotion = useOverlaySettings((s) => s.appearance.reduceMotion)
  useEffect(() => api.onState(setState), [])
  if (!state) return null
  return (
    <MotionConfig reducedMotion={reduceMotion === 'always' ? 'always' : 'user'}>
      {api.part === 'light' ? (
        <WindowLight state={state} />
      ) : (
        <Suspense fallback={null}>
          <FloatingLabel state={state} api={api} />
        </Suspense>
      )}
    </MotionConfig>
  )
}
