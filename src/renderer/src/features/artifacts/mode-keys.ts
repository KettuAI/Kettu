import { createContext, useContext, useEffect } from 'react'
import type { ModeKey } from '@shared/artifact-runtime/page-messages'
import type { FrameLink } from './frame-link'

/**
 * Takes V, C and E pressed inside the artifact's own page. The viewer gives it in Comment and Edit,
 * and for a sheet in View too: any other page owns its keys there, and this is null.
 */
export const ModeKeysContext = createContext<((key: ModeKey) => void) | null>(null)

/** Lets the page behind `link` pass the mode keys on while the viewer takes them. */
export function useModeKeys(link: FrameLink | null): void {
  const take = useContext(ModeKeysContext)
  useEffect(() => {
    if (!link || !take) return
    link.modes(take)
    return () => link.modes(null)
  }, [link, take])
}
