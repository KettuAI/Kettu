import { lazy, memo, Suspense, type ReactNode } from 'react'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  AgentEntry,
  CompactionEntry,
  GitEventEntry,
  NoticeEntry,
  SessionMessageEntry,
  ThoughtEntry,
  TurnEndEntry,
  UserEntry,
} from './basic'
import { ArtifactEntry } from './artifact-entry'
import { FileAccessEntry } from './file-access-entry'
import { MemoryEntry } from './memory-entry'
import { SubagentCard } from './subagent-card'
import { TakeoverEntry } from './takeover-entry'
import { ToolCard } from './tool-card'
import { SessionStartedEntry } from './session-started-entry'

// Rare and cross-feature entry cards load on demand when a thread contains that entry kind.
const BrowserOriginEntry = lazy(() =>
  import('./browser-origin-entry').then((m) => ({ default: m.BrowserOriginEntry })),
)
const ControlAskEntry = lazy(() =>
  import('./control-ask-entry').then((m) => ({ default: m.ControlAskEntry })),
)
const ControlNoteEntry = lazy(() =>
  import('./control-note-entry').then((m) => ({ default: m.ControlNoteEntry })),
)
const DeviceAccessEntry = lazy(() =>
  import('./device-access-entry').then((m) => ({ default: m.DeviceAccessEntry })),
)
const SurfaceAccessEntry = lazy(() =>
  import('./surface-access-entry').then((m) => ({ default: m.SurfaceAccessEntry })),
)
const MarketPublishEntry = lazy(() =>
  import('./market-publish-entry').then((m) => ({ default: m.MarketPublishEntry })),
)
const PluginDenialEntry = lazy(() =>
  import('./plugin-denial-entry').then((m) => ({ default: m.PluginDenialEntry })),
)
const RoutineChangeEntry = lazy(() =>
  import('./routine-change-entry').then((m) => ({ default: m.RoutineChangeEntry })),
)
const McpChangeEntry = lazy(() =>
  import('./mcp-change-entry').then((m) => ({ default: m.McpChangeEntry })),
)
const ExtensionChangeEntry = lazy(() =>
  import('./extension-change-entry').then((m) => ({ default: m.ExtensionChangeEntry })),
)
const BotChangeEntry = lazy(() =>
  import('./bot-change-entry').then((m) => ({ default: m.BotChangeEntry })),
)
const BotTargetAccessEntry = lazy(() =>
  import('./bot-target-access-entry').then((m) => ({ default: m.BotTargetAccessEntry })),
)
const BotSshAccessEntry = lazy(() =>
  import('./bot-ssh-access-entry').then((m) => ({ default: m.BotSshAccessEntry })),
)
const BotEventEntry = lazy(() =>
  import('./bot-event-entry').then((m) => ({ default: m.BotEventEntry })),
)
const BotDispatchEntry = lazy(() =>
  import('./bot-dispatch-entry').then((m) => ({ default: m.BotDispatchEntry })),
)
const BotReceiptEntry = lazy(() =>
  import('./bot-receipt-entry').then((m) => ({ default: m.BotReceiptEntry })),
)
const BotNoticeEntry = lazy(() =>
  import('./bot-notice-entry').then((m) => ({ default: m.BotNoticeEntry })),
)
const BotDeliveryEntry = lazy(() =>
  import('./bot-delivery-entry').then((m) => ({ default: m.BotDeliveryEntry })),
)
const BotHandoffEntry = lazy(() =>
  import('./bot-handoff-entry').then((m) => ({ default: m.BotHandoffEntry })),
)
const BotWorkRequestEntry = lazy(() =>
  import('./bot-work-request-entry').then((m) => ({ default: m.BotWorkRequestEntry })),
)
const BotChannelReplyEntry = lazy(() =>
  import('./bot-channel-reply-entry').then((m) => ({ default: m.BotChannelReplyEntry })),
)
const SettingsChangeEntry = lazy(() =>
  import('./settings-change-entry').then((m) => ({ default: m.SettingsChangeEntry })),
)
const ComputerAppEntry = lazy(() =>
  import('./computer-app-entry').then((m) => ({ default: m.ComputerAppEntry })),
)
const ProblemReportEntry = lazy(() =>
  import('./problem-report-entry').then((m) => ({ default: m.ProblemReportEntry })),
)
const ProjectHooksEntry = lazy(() =>
  import('./project-hooks-entry').then((m) => ({ default: m.ProjectHooksEntry })),
)
const ProjectMcpEntry = lazy(() =>
  import('./project-mcp-entry').then((m) => ({ default: m.ProjectMcpEntry })),
)
const ComputerSetupEntry = lazy(() =>
  import('./computer-setup-entry').then((m) => ({ default: m.ComputerSetupEntry })),
)
const RemoteDelegationEntry = lazy(() =>
  import('./remote-delegation-entry').then((m) => ({ default: m.RemoteDelegationEntry })),
)
const SshAccessEntry = lazy(() =>
  import('./ssh-access-entry').then((m) => ({ default: m.SshAccessEntry })),
)
const SshAlertEntry = lazy(() =>
  import('./ssh-alert-entry').then((m) => ({ default: m.SshAlertEntry })),
)
const SshExecEntry = lazy(() =>
  import('./ssh-exec-entry').then((m) => ({ default: m.SshExecEntry })),
)
const TaskDeliveryEntry = lazy(() =>
  import('./task-delivery-entry').then((m) => ({ default: m.TaskDeliveryEntry })),
)
const GenUiEntry = lazy(() =>
  import('../genui/genui-card').then((m) => ({ default: m.GenUiEntry })),
)
const DecisionThreadCard = lazy(() =>
  import('../decision/decision-card').then((m) => ({ default: m.DecisionThreadCard })),
)

/** One thread entry, by its kind. */
export const Entry = memo(function Entry({
  sessionId,
  entryId,
  endId,
  projectPath,
  agentName,
}: {
  sessionId: string
  entryId: string
  /** A message's turn end, when the turn got no reply. */
  endId?: string
  projectPath: string
  agentName: string
}) {
  const kind = useThreadsStore((s) => s.replicas[sessionId]?.state?.byId[entryId]?.kind)
  const props = { sessionId, entryId }
  switch (kind) {
    case 'user':
      return <UserEntry {...props} endId={endId} />
    case 'agent':
      return <AgentEntry {...props} />
    case 'thought':
      return <ThoughtEntry {...props} />
    case 'tool':
      return <ToolCard {...props} projectPath={projectPath} agentName={agentName} />
    case 'subagent':
      return <SubagentCard {...props} />
    case 'session_started':
      return <SessionStartedEntry {...props} />
    case 'session_message':
      return <SessionMessageEntry {...props} />
    case 'plan':
      return null
    case 'notice':
      return <NoticeEntry {...props} projectPath={projectPath} />
    case 'compaction':
      return <CompactionEntry {...props} />
    case 'turn_end':
      return <TurnEndEntry {...props} />
    case 'git':
      return <GitEventEntry {...props} />
    case 'takeover':
      return <TakeoverEntry {...props} />
    case 'artifact':
      return <ArtifactEntry {...props} />
    case 'file_access':
      return <FileAccessEntry {...props} agentName={agentName} />
    case 'memory':
      return <MemoryEntry {...props} agentName={agentName} />
    default:
      break
  }

  let lazyEntry: ReactNode
  switch (kind) {
    case 'browser_origin':
      lazyEntry = <BrowserOriginEntry {...props} agentName={agentName} />
      break
    case 'device_access':
      lazyEntry = <DeviceAccessEntry {...props} agentName={agentName} />
      break
    case 'surface_access':
      lazyEntry = <SurfaceAccessEntry {...props} agentName={agentName} />
      break
    case 'computer_app':
      lazyEntry = <ComputerAppEntry {...props} agentName={agentName} />
      break
    case 'computer_setup':
      lazyEntry = <ComputerSetupEntry {...props} agentName={agentName} />
      break
    case 'project_mcp':
      lazyEntry = <ProjectMcpEntry {...props} agentName={agentName} />
      break
    case 'project_hooks':
      lazyEntry = <ProjectHooksEntry {...props} agentName={agentName} />
      break
    case 'problem_report':
      lazyEntry = <ProblemReportEntry {...props} agentName={agentName} />
      break
    case 'market_publish':
      lazyEntry = <MarketPublishEntry {...props} agentName={agentName} />
      break
    case 'settings_change':
      lazyEntry = <SettingsChangeEntry {...props} agentName={agentName} />
      break
    case 'routine_change':
      lazyEntry = <RoutineChangeEntry {...props} agentName={agentName} />
      break
    case 'mcp_change':
      lazyEntry = <McpChangeEntry {...props} agentName={agentName} />
      break
    case 'extension_change':
      lazyEntry = <ExtensionChangeEntry {...props} agentName={agentName} />
      break
    case 'bot_change':
      lazyEntry = <BotChangeEntry {...props} agentName={agentName} />
      break
    case 'bot_target_access':
      lazyEntry = <BotTargetAccessEntry {...props} />
      break
    case 'bot_ssh_access':
      lazyEntry = <BotSshAccessEntry {...props} />
      break
    case 'bot_event':
      lazyEntry = <BotEventEntry {...props} />
      break
    case 'bot_dispatch':
      lazyEntry = <BotDispatchEntry {...props} />
      break
    case 'bot_receipt':
      lazyEntry = <BotReceiptEntry {...props} />
      break
    case 'bot_notice':
      lazyEntry = <BotNoticeEntry {...props} />
      break
    case 'bot_delivery':
      lazyEntry = <BotDeliveryEntry {...props} />
      break
    case 'bot_handoff':
      lazyEntry = <BotHandoffEntry {...props} />
      break
    case 'bot_work_request':
      lazyEntry = <BotWorkRequestEntry {...props} />
      break
    case 'bot_channel_reply':
      lazyEntry = <BotChannelReplyEntry {...props} />
      break
    case 'control_ask':
      lazyEntry = <ControlAskEntry {...props} agentName={agentName} />
      break
    case 'control_note':
      lazyEntry = <ControlNoteEntry {...props} />
      break
    case 'task_delivery':
      lazyEntry = <TaskDeliveryEntry {...props} />
      break
    case 'plugin_denial':
      lazyEntry = <PluginDenialEntry {...props} />
      break
    case 'remote_delegation':
      lazyEntry = <RemoteDelegationEntry {...props} />
      break
    case 'ssh_access':
      lazyEntry = <SshAccessEntry {...props} agentName={agentName} />
      break
    case 'ssh_exec':
      lazyEntry = <SshExecEntry {...props} agentName={agentName} />
      break
    case 'ssh_alert':
      lazyEntry = <SshAlertEntry {...props} />
      break
    case 'genui':
      lazyEntry = <GenUiEntry {...props} />
      break
    case 'decision':
      lazyEntry = <DecisionThreadCard {...props} agentName={agentName} />
      break
    default:
      return null
  }
  return <Suspense fallback={null}>{lazyEntry}</Suspense>
})
