import type { ReactNode } from 'react'
import type { SurfaceControl } from '@shared/control'
import { TurnDots } from '@renderer/features/session/turn-dots'

/**
 * What stands in a side panel tab's icon slot: the kind's icon, or the running dots while an agent
 * acts on the tab (a chase) or waits there for a step of the user's (a checkerboard).
 */
export function TabMark({
  icon,
  control,
}: {
  icon: ReactNode
  control: Exclude<SurfaceControl['kind'], 'idle'> | null
}) {
  if (control === 'agent') return <TurnDots phase="working" />
  if (control === 'asks') return <TurnDots phase="edit" />
  return icon
}
