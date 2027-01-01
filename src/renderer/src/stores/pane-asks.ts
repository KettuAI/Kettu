import type { BoardSectionId } from '@shared/board'
import type { OpenGitPane } from '@renderer/features/git/pane/open-pane'
import { ownTab } from '@renderer/lib/window-role'
import { showAwayTab } from './tab-windows'

// What a pane in a window of its own is asked to show from another window: the pages are Kettu's
// own, so they tell each other, and the main process only brings the window forward.

const ASKS = 'kettu-pane-asks'

export type PaneAsk =
  | { kind: 'git'; projectPath: string; request: OpenGitPane }
  | {
      kind: 'board'
      section: BoardSectionId
      options?: { expandDrawer?: boolean; itemId?: string }
    }
  /** What a member of the swarm waits for the user to approve. */
  | { kind: 'swarm'; swarmId: string; memberSessionId: string; entryId?: string }

interface Sent {
  sessionId: string
  ask: PaneAsk
}

let channel: BroadcastChannel | null = null
const asks = (): BroadcastChannel => (channel ??= new BroadcastChannel(ASKS))

/** Has the session's pane show what is asked in the window it has to itself; false without one. */
export function askAwayPane(sessionId: string, ask: PaneAsk): boolean {
  if (!showAwayTab(sessionId, `${ask.kind}:`)) return false
  asks().postMessage({ sessionId, ask } satisfies Sent)
  return true
}

/** In the window of a pane: hears what other windows ask of it. */
export function onPaneAsk(listener: (ask: PaneAsk) => void): void {
  const own = ownTab()
  asks().addEventListener('message', ({ data }: MessageEvent<Sent>) => {
    if (data.sessionId === own?.sessionId && data.ask.kind === own.kind) listener(data.ask)
  })
}
