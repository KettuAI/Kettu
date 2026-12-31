import { memo, type ReactNode } from 'react'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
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
import { MemoryEntry } from './memory-entry'
import { SubagentCard } from './subagent-card'
import { ToolCard } from './tool-card'
import { SessionStartedEntry } from './session-started-entry'

// Rare and cross-feature entry cards load on demand when a thread contains that entry kind.
const FileAccessEntry = lazyPart(() =>
  import('./file-access-entry').then((m) => ({ default: m.FileAccessEntry })),
)
const ArtifactEntry = lazyPart(() =>
  import('./artifact-entry').then((m) => ({ default: m.ArtifactEntry })),
)
const TakeoverEntry = lazyPart(() =>
  import('./takeover-entry').then((m) => ({ default: m.TakeoverEntry })),
)
const BrowserOriginEntry = lazyPart(() =>
  import('./browser-origin-entry').then((m) => ({ default: m.BrowserOriginEntry })),
)
const ControlAskEntry = lazyPart(() =>
  import('./control-ask-entry').then((m) => ({ default: m.ControlAskEntry })),
)
const ControlNoteEntry = lazyPart(() =>
  import('./control-note-entry').then((m) => ({ default: m.ControlNoteEntry })),
)
const DeviceAccessEntry = lazyPart(() =>
  import('./device-access-entry').then((m) => ({ default: m.DeviceAccessEntry })),
)
const SurfaceAccessEntry = lazyPart(() =>
  import('./surface-access-entry').then((m) => ({ default: m.SurfaceAccessEntry })),
)
const MarketPublishEntry = lazyPart(() =>
  import('./market-publish-entry').then((m) => ({ default: m.MarketPublishEntry })),
)
const PluginDenialEntry = lazyPart(() =>
  import('./plugin-denial-entry').then((m) => ({ default: m.PluginDenialEntry })),
)
const PluginApprovalEntry = lazyPart(() =>
  import('./plugin-approval-entry').then((m) => ({ default: m.PluginApprovalEntry })),
)
const RoutineChangeEntry = lazyPart(() =>
  import('./routine-change-entry').then((m) => ({ default: m.RoutineChangeEntry })),
)
const McpChangeEntry = lazyPart(() =>
  import('./mcp-change-entry').then((m) => ({ default: m.McpChangeEntry })),
)
const ExtensionChangeEntry = lazyPart(() =>
  import('./extension-change-entry').then((m) => ({ default: m.ExtensionChangeEntry })),
)
const BotChangeEntry = lazyPart(() =>
  import('./bot-change-entry').then((m) => ({ default: m.BotChangeEntry })),
)
const BotTargetAccessEntry = lazyPart(() =>
  import('./bot-target-access-entry').then((m) => ({ default: m.BotTargetAccessEntry })),
)
const BotSshAccessEntry = lazyPart(() =>
  import('./bot-ssh-access-entry').then((m) => ({ default: m.BotSshAccessEntry })),
)
const BotEventEntry = lazyPart(() =>
  import('./bot-event-entry').then((m) => ({ default: m.BotEventEntry })),
)
const BotDispatchEntry = lazyPart(() =>
  import('./bot-dispatch-entry').then((m) => ({ default: m.BotDispatchEntry })),
)
const BotReceiptEntry = lazyPart(() =>
  import('./bot-receipt-entry').then((m) => ({ default: m.BotReceiptEntry })),
)
const BotNoticeEntry = lazyPart(() =>
  import('./bot-notice-entry').then((m) => ({ default: m.BotNoticeEntry })),
)
const BotDeliveryEntry = lazyPart(() =>
  import('./bot-delivery-entry').then((m) => ({ default: m.BotDeliveryEntry })),
)
const BotHandoffEntry = lazyPart(() =>
  import('./bot-handoff-entry').then((m) => ({ default: m.BotHandoffEntry })),
)
const BotWorkRequestEntry = lazyPart(() =>
  import('./bot-work-request-entry').then((m) => ({ default: m.BotWorkRequestEntry })),
)
const BotChannelReplyEntry = lazyPart(() =>
  import('./bot-channel-reply-entry').then((m) => ({ default: m.BotChannelReplyEntry })),
)
const SettingsChangeEntry = lazyPart(() =>
  import('./settings-change-entry').then((m) => ({ default: m.SettingsChangeEntry })),
)
const ComputerAppEntry = lazyPart(() =>
  import('./computer-app-entry').then((m) => ({ default: m.ComputerAppEntry })),
)
const ProblemReportEntry = lazyPart(() =>
  import('./problem-report-entry').then((m) => ({ default: m.ProblemReportEntry })),
)
const ProjectHooksEntry = lazyPart(() =>
  import('./project-hooks-entry').then((m) => ({ default: m.ProjectHooksEntry })),
)
const ProjectMcpEntry = lazyPart(() =>
  import('./project-mcp-entry').then((m) => ({ default: m.ProjectMcpEntry })),
)
const ComputerSetupEntry = lazyPart(() =>
  import('./computer-setup-entry').then((m) => ({ default: m.ComputerSetupEntry })),
)
const RemoteDelegationEntry = lazyPart(() =>
  import('./remote-delegation-entry').then((m) => ({ default: m.RemoteDelegationEntry })),
)
const SshAccessEntry = lazyPart(() =>
  import('./ssh-access-entry').then((m) => ({ default: m.SshAccessEntry })),
)
const SshAlertEntry = lazyPart(() =>
  import('./ssh-alert-entry').then((m) => ({ default: m.SshAlertEntry })),
)
const SshExecEntry = lazyPart(() =>
  import('./ssh-exec-entry').then((m) => ({ default: m.SshExecEntry })),
)
const TaskDeliveryEntry = lazyPart(() =>
  import('./task-delivery-entry').then((m) => ({ default: m.TaskDeliveryEntry })),
)
const GenUiEntry = lazyPart(() =>
  import('../genui/genui-card').then((m) => ({ default: m.GenUiEntry })),
)
const DecisionThreadCard = lazyPart(() =>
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
    case 'memory':
      return <MemoryEntry {...props} agentName={agentName} />
    default:
      break
  }

  let lazyEntry: ReactNode
  switch (kind) {
    case 'file_access':
      lazyEntry = <FileAccessEntry {...props} agentName={agentName} />
      break
    case 'takeover':
      lazyEntry = <TakeoverEntry {...props} />
      break
    case 'artifact':
      lazyEntry = <ArtifactEntry {...props} />
      break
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
    case 'plugin_approval':
      lazyEntry = <PluginApprovalEntry {...props} />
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
  return <PartBoundary>{lazyEntry}</PartBoundary>
})
