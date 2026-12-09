import { memo } from 'react'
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
import { BrowserOriginEntry } from './browser-origin-entry'
import { ControlAskEntry } from './control-ask-entry'
import { ControlNoteEntry } from './control-note-entry'
import { DeviceAccessEntry } from './device-access-entry'
import { SurfaceAccessEntry } from './surface-access-entry'
import { MarketPublishEntry } from './market-publish-entry'
import { PluginDenialEntry } from './plugin-denial-entry'
import { RoutineChangeEntry } from './routine-change-entry'
import { McpChangeEntry } from './mcp-change-entry'
import { BotChangeEntry } from './bot-change-entry'
import { BotTargetAccessEntry } from './bot-target-access-entry'
import { BotSshAccessEntry } from './bot-ssh-access-entry'
import { BotEventEntry } from './bot-event-entry'
import { BotDispatchEntry } from './bot-dispatch-entry'
import { BotReceiptEntry } from './bot-receipt-entry'
import { BotNoticeEntry } from './bot-notice-entry'
import { BotDeliveryEntry } from './bot-delivery-entry'
import { BotHandoffEntry } from './bot-handoff-entry'
import { BotWorkRequestEntry } from './bot-work-request-entry'
import { BotChannelReplyEntry } from './bot-channel-reply-entry'
import { SettingsChangeEntry } from './settings-change-entry'
import { MemoryEntry } from './memory-entry'
import { ComputerAppEntry } from './computer-app-entry'
import { ProblemReportEntry } from './problem-report-entry'
import { ProjectHooksEntry } from './project-hooks-entry'
import { ProjectMcpEntry } from './project-mcp-entry'
import { ComputerSetupEntry } from './computer-setup-entry'
import { FileAccessEntry } from './file-access-entry'
import { SessionStartedEntry } from './session-started-entry'
import { RemoteDelegationEntry } from './remote-delegation-entry'
import { SshAccessEntry } from './ssh-access-entry'
import { SshAlertEntry } from './ssh-alert-entry'
import { SshExecEntry } from './ssh-exec-entry'
import { SubagentCard } from './subagent-card'
import { TakeoverEntry } from './takeover-entry'
import { TaskDeliveryEntry } from './task-delivery-entry'
import { ToolCard } from './tool-card'
import { GenUiEntry } from '../genui/genui-card'
import { DecisionThreadCard } from '../decision/decision-card'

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
    case 'browser_origin':
      return <BrowserOriginEntry {...props} agentName={agentName} />
    case 'device_access':
      return <DeviceAccessEntry {...props} agentName={agentName} />
    case 'surface_access':
      return <SurfaceAccessEntry {...props} agentName={agentName} />
    case 'computer_app':
      return <ComputerAppEntry {...props} agentName={agentName} />
    case 'computer_setup':
      return <ComputerSetupEntry {...props} agentName={agentName} />
    case 'file_access':
      return <FileAccessEntry {...props} agentName={agentName} />
    case 'project_mcp':
      return <ProjectMcpEntry {...props} agentName={agentName} />
    case 'project_hooks':
      return <ProjectHooksEntry {...props} agentName={agentName} />
    case 'problem_report':
      return <ProblemReportEntry {...props} agentName={agentName} />
    case 'memory':
      return <MemoryEntry {...props} agentName={agentName} />
    case 'market_publish':
      return <MarketPublishEntry {...props} agentName={agentName} />
    case 'settings_change':
      return <SettingsChangeEntry {...props} agentName={agentName} />
    case 'routine_change':
      return <RoutineChangeEntry {...props} agentName={agentName} />
    case 'mcp_change':
      return <McpChangeEntry {...props} agentName={agentName} />
    case 'bot_change':
      return <BotChangeEntry {...props} agentName={agentName} />
    case 'bot_target_access':
      return <BotTargetAccessEntry {...props} />
    case 'bot_ssh_access':
      return <BotSshAccessEntry {...props} />
    case 'bot_event':
      return <BotEventEntry {...props} />
    case 'bot_dispatch':
      return <BotDispatchEntry {...props} />
    case 'bot_receipt':
      return <BotReceiptEntry {...props} />
    case 'bot_notice':
      return <BotNoticeEntry {...props} />
    case 'bot_delivery':
      return <BotDeliveryEntry {...props} />
    case 'bot_handoff':
      return <BotHandoffEntry {...props} />
    case 'bot_work_request':
      return <BotWorkRequestEntry {...props} />
    case 'bot_channel_reply':
      return <BotChannelReplyEntry {...props} />
    case 'control_ask':
      return <ControlAskEntry {...props} agentName={agentName} />
    case 'control_note':
      return <ControlNoteEntry {...props} />
    case 'task_delivery':
      return <TaskDeliveryEntry {...props} />
    case 'plugin_denial':
      return <PluginDenialEntry {...props} />
    case 'remote_delegation':
      return <RemoteDelegationEntry {...props} />
    case 'ssh_access':
      return <SshAccessEntry {...props} agentName={agentName} />
    case 'ssh_exec':
      return <SshExecEntry {...props} agentName={agentName} />
    case 'ssh_alert':
      return <SshAlertEntry {...props} />
    case 'genui':
      return <GenUiEntry {...props} />
    case 'decision':
      return <DecisionThreadCard {...props} agentName={agentName} />
    default:
      return null
  }
})
