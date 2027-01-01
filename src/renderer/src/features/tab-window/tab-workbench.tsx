import { useRef } from 'react'
import type { TabWindowTarget } from '@shared/tab-window'
import { AppShell } from '@renderer/components/affect/app-shell'
import { useToastArea } from '@renderer/components/ui/toast'
import { useHostNoticeShift } from '@renderer/features/shell/host-notice'
import { SHEET } from '@renderer/features/shell/sheet'
import { WindowBottom } from '@renderer/features/theme-components/window-bottom'
import { ownTab } from '@renderer/lib/window-role'
import { cn } from '@renderer/lib/utils'
import { ArtifactTabWindow } from './artifact-window'
import { BoardTabWindow } from './board-window'
import { BrowserTabWindow } from './browser-window'
import { DeviceTabWindow } from './device-window'
import { DiffTabWindow } from './diff-window'
import { FilesTabWindow } from './files-window'
import { GitTabWindow } from './git-window'
import { PlainTabWindow } from './plain-window'
import { SideTabWindow } from './side-window'
import { TerminalTabWindow } from './terminal-window'
import './tab-window.css'

const NOTHING = <></>

/** The window of one tab: a single sheet, whose title row has the tab's own tools. */
export function TabWorkbench() {
  const frame = useRef<HTMLDivElement>(null)
  const sheet = useRef<HTMLDivElement>(null)
  useHostNoticeShift(frame)
  useToastArea('main', sheet)
  const tab = ownTab()
  return (
    <div className="flex h-full flex-col">
      <div ref={frame} data-kettu-region="workbench" className="relative min-h-0 flex-1">
        <AppShell
          className="kettu-frame k-tw-frame"
          chrome="mac"
          lights={false}
          workspacePlacement="none"
          header={false}
          sideCards={false}
          sidebarStyle="classic"
          sidebarBody={NOTHING}
          corner={NOTHING}
          nav={[]}
          collapsed
          drawer={false}
        >
          <div data-kettu-region="main" className="isolate h-full min-w-0">
            <div
              ref={sheet}
              data-kettu-region="sheet"
              data-tab-window={tab?.kind}
              className={cn('flex h-full flex-col', SHEET)}
            >
              {tab && <TabShown {...tab} />}
            </div>
          </div>
        </AppShell>
      </div>
      <WindowBottom />
    </div>
  )
}

function TabShown(tab: TabWindowTarget) {
  const { kind, sessionId } = tab
  if (kind === 'artifact') return <ArtifactTabWindow {...tab} />
  if (sessionId === null) return null
  switch (kind) {
    case 'browser':
      return <BrowserTabWindow {...tab} sessionId={sessionId} />
    case 'terminal':
      return <TerminalTabWindow {...tab} sessionId={sessionId} />
    case 'files':
      return <FilesTabWindow {...tab} sessionId={sessionId} />
    case 'diff':
      return <DiffTabWindow {...tab} sessionId={sessionId} />
    case 'git':
      return <GitTabWindow {...tab} sessionId={sessionId} />
    case 'board':
      return <BoardTabWindow {...tab} sessionId={sessionId} />
    case 'side':
      return <SideTabWindow {...tab} sessionId={sessionId} />
    case 'devices':
      return <DeviceTabWindow {...tab} sessionId={sessionId} />
    case 'requests':
    case 'swarm':
    case 'artifacts':
      return <PlainTabWindow {...tab} kind={kind} sessionId={sessionId} />
  }
}
