// What of the window is read when it is first opened: each page, each pane of the side panel and
// the model picker. The main ways to one of them, such as the rows of the sidebar, the tools of the
// top bar and the cards of a conversation, name it in `data-opens`, so that its code is there by the
// click (read-ahead.ts). Whatever names none loads it on the click.

import { lazyPart, type LazyPartHandle } from '@renderer/components/lazy-part'
import {
  EffortAmbientGlow,
  EffortControl,
  UnifiedHead,
} from '@renderer/features/agents/agent-model-picker-lazy'
import { readJson, writeJson } from '@renderer/lib/storage'
import type { MainView, SidePane } from '@renderer/stores/view'

type PageName = Exclude<MainView['kind'], 'launch' | 'session' | 'new'>
export type PartName = PageName | `pane:${SidePane}` | 'model-picker'

declare module 'react' {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- merges only with the same parameters
  interface HTMLAttributes<T> {
    /** What a click on it, or on anything in it, opens. */
    'data-opens'?: PartName
  }
}

const LAST_USED_KEY = 'kettu.partsLastUsed'
const LAST_USED_MAX = 3

/** The pages and panes shown last on this computer, the newest first. */
export function lastUsed(): PartName[] {
  const stored = readJson<unknown>(LAST_USED_KEY, null)
  // Another version may have had other parts.
  return Array.isArray(stored) ? stored.filter(isPartName).slice(0, LAST_USED_MAX) : []
}

/** Whether this version has a part of that name. */
export function isPartName(name: unknown): name is PartName {
  return typeof name === 'string' && Object.hasOwn(PARTS, name)
}

function used(name: PartName): () => void {
  return () => {
    const before = lastUsed()
    if (before[0] === name) return
    const rest = before.filter((other) => other !== name)
    writeJson(LAST_USED_KEY, [name, ...rest].slice(0, LAST_USED_MAX))
  }
}

export const OverviewPage = lazyPart(
  () => import('@renderer/features/overview/overview-page'),
  used('overview'),
)
export const UsagePage = lazyPart(
  () => import('@renderer/features/usage/usage-page'),
  used('usage'),
)
export const RoutinesPage = lazyPart(
  () => import('@renderer/features/routines/routines-page'),
  used('routines'),
)
export const RoutinePage = lazyPart(
  () => import('@renderer/features/routines/routine-page'),
  used('routine'),
)
export const BotWorkbench = lazyPart(
  () => import('@renderer/features/bots/bot-workbench'),
  used('bot'),
)
export const NewBotPage = lazyPart(
  () => import('@renderer/features/bots/new-bot-page'),
  used('bot-edit'),
)
export const ArtifactsPage = lazyPart(
  () => import('@renderer/features/artifacts/artifacts-page'),
  used('artifacts'),
)
/** A page, and a pane. */
export const ArtifactViewer = lazyPart(
  () => import('@renderer/features/artifacts/artifact-viewer'),
  used('pane:artifact'),
)
export const MarketplacePage = lazyPart(
  () => import('@renderer/features/marketplace/marketplace-page'),
  used('marketplace'),
)
export const TaskPage = lazyPart(() => import('@renderer/features/tasks/task-page'), used('task'))
export const WorkflowEditorPage = lazyPart(
  () => import('@renderer/features/workflows/workflow-editor'),
  used('workflow-editor'),
)
export const PluginPage = lazyPart(
  () => import('@renderer/features/slots/plugin-page'),
  used('plugin-page'),
)
export const RemoteDesktopHub = lazyPart(
  () => import('@renderer/features/remote-desktop/remote-desktop-hub'),
  used('remote-desktop-hub'),
)
export const RemoteDesktopPage = lazyPart(
  () => import('@renderer/features/remote-desktop/remote-desktop-page'),
  used('remote-desktop'),
)

export const TerminalPanel = lazyPart(
  () =>
    import('@renderer/features/terminal/terminal-panel').then((module) => ({
      default: module.TerminalPanel,
    })),
  used('pane:terminal'),
)
export const TerminalBottomDock = lazyPart(
  () =>
    import('@renderer/features/terminal/terminal-bottom-dock').then((module) => ({
      default: module.TerminalBottomDock,
    })),
  used('pane:terminal'),
)
export const FilesPanel = lazyPart(
  () => import('@renderer/features/files/files-panel'),
  used('pane:files'),
)
export const DocPane = lazyPart(
  () => import('@renderer/features/files/doc-pane'),
  used('pane:diff'),
)
export const GitPane = lazyPart(
  () => import('@renderer/features/git/pane/git-pane'),
  used('pane:git'),
)
export const BrowserPane = lazyPart(
  () =>
    import('@renderer/features/browser/browser-pane').then((module) => ({
      default: module.BrowserPane,
    })),
  used('pane:browser'),
)
export const DevicesPane = lazyPart(
  () => import('@renderer/features/devices/devices-pane'),
  used('pane:devices'),
)
export const ComputerPane = lazyPart(
  () => import('@renderer/features/computer/computer-pane'),
  used('pane:computer'),
)
export const RequestsPane = lazyPart(
  () => import('@renderer/features/requests/requests-pane'),
  used('pane:requests'),
)
export const BoardPane = lazyPart(
  () => import('@renderer/features/board/board-pane'),
  used('pane:board'),
)
export const SwarmPane = lazyPart(
  () => import('@renderer/features/swarm/swarm-pane'),
  used('pane:swarm'),
)
export const ArtifactsListPane = lazyPart(
  () => import('@renderer/features/artifacts/side-list'),
  used('pane:artifacts'),
)
export const PluginPane = lazyPart(
  () => import('@renderer/features/plugin-views/plugin-pane'),
  used('pane:plugin'),
)
export const SideChatPane = lazyPart(
  () => import('@renderer/features/side-window/side-chat-pane'),
  used('pane:side'),
)
export const ReferencePane = lazyPart(
  () => import('@renderer/features/git/ref-pane/reference-pane'),
  used('pane:ref'),
)

export const PARTS: Readonly<Record<PartName, readonly LazyPartHandle[]>> = {
  overview: [OverviewPage],
  usage: [UsagePage],
  routines: [RoutinesPage],
  routine: [RoutinePage],
  bot: [BotWorkbench],
  'bot-edit': [NewBotPage],
  artifacts: [ArtifactsPage],
  artifact: [ArtifactViewer],
  marketplace: [MarketplacePage],
  task: [TaskPage],
  'workflow-editor': [WorkflowEditorPage],
  'plugin-page': [PluginPage],
  'remote-desktop-hub': [RemoteDesktopHub],
  'remote-desktop': [RemoteDesktopPage],
  'pane:terminal': [TerminalPanel, TerminalBottomDock],
  'pane:files': [FilesPanel],
  'pane:file': [FilesPanel],
  'pane:diff': [DocPane],
  'pane:git': [GitPane],
  'pane:browser': [BrowserPane],
  'pane:devices': [DevicesPane],
  'pane:computer': [ComputerPane],
  'pane:requests': [RequestsPane],
  'pane:board': [BoardPane],
  'pane:swarm': [SwarmPane],
  'pane:artifacts': [ArtifactsListPane],
  'pane:artifact': [ArtifactViewer],
  'pane:plugin': [PluginPane],
  'pane:side': [SideChatPane],
  'pane:ref': [ReferencePane],
  // The blank tab comes with what the window loads soon after its start.
  'pane:surfaces': [],
  'model-picker': [UnifiedHead, EffortControl, EffortAmbientGlow],
}
