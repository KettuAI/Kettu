import { useMemo, useState, type ReactNode, type RefObject } from 'react'
import { PartBoundary } from '@renderer/components/part-boundary'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { PaneTitleContext, type PaneTitle } from '@renderer/features/shell/pane-title'
import type { SidePane } from '@renderer/stores/view'
import { useShownRepository } from './shown-repository'
import type { SessionTab } from './terminal-tab'
import { TabTitleRow } from './title-row'

/**
 * The window of a pane of the side panel: the pane as it is there, whose bar stands in the title
 * row. What it shows goes after the window's buttons, its tools before More.
 */
export function PaneWindow({
  pane,
  tab: { sessionId, projectPath },
  lead,
  tools,
  ending,
  over,
  paneRef,
  ...attributes
}: {
  pane: SidePane
  tab: SessionTab
  /** What stands first in the title row, before the pane's own. */
  lead?: ReactNode
  ending?: Parameters<typeof TabTitleRow>[0]['ending']
  tools?: Parameters<typeof TabTitleRow>[0]['tools']
  /** What lies over the pane. */
  over?: ReactNode
  paneRef?: RefObject<HTMLDivElement | null>
  children: ReactNode
  'data-floating-chat'?: string
}) {
  const { children, ...data } = attributes
  useShownRepository(sessionId, projectPath)
  const [place, setPlace] = useState<HTMLElement | null>(null)
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const title = useMemo<PaneTitle>(() => ({ place, tools: slot }), [place, slot])
  return (
    <>
      <TabTitleRow tools={tools} ending={ending}>
        {lead}
        <div ref={setPlace} className="k-tw-place" />
        <span className="flex-1 self-stretch" />
        <div ref={setSlot} className="k-tw-tools" />
      </TabTitleRow>
      <div
        ref={paneRef}
        className="kp-pane k-tw-pane"
        data-kettu-region="side-panel"
        data-kettu-pane={pane === 'side' ? 'side-chat' : pane}
        data-side-panel={sessionId}
        data-pane={pane}
        {...data}
      >
        <LinkSessionContext value={sessionId}>
          <PaneTitleContext value={title}>
            <PartBoundary fallback={<div className="min-h-0 flex-1" />}>{children}</PartBoundary>
          </PaneTitleContext>
          {over}
        </LinkSessionContext>
      </div>
    </>
  )
}
