// Lazy-loaded bridge so side-chat composer state and banner stay out of the main startup bundle.

import { useEffect, type ReactNode } from 'react'
import { markSideComposerMounted } from './use-side-pane'
import { useSideChat } from './side-context'
import { useSideComposer, type SideComposer } from './use-side-composer'

export default function SideComposerBridge({
  render,
}: {
  render: (side: SideComposer | null) => ReactNode
}): ReactNode {
  const sideId = useSideChat()?.sideId ?? null
  const side = useSideComposer()
  // Runs after the rendered ComposerInner and usePromptBox commit their focus/send listeners.
  useEffect(() => {
    if (!sideId) return
    return markSideComposerMounted(sideId)
  }, [sideId])
  return render(side)
}
