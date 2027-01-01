// Static tool catalogs, exposure policies, external MCP instructions, and server entry builder
// shared by ArtifactService.

import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import type { McpToolGroup } from '@shared/agent-host'
import { ATTACH_REPLY_FILES } from '../bots/reply-file-tools'
import {
  BOT_ASKING_TOOLS,
  BOT_AUTO_ALLOW_TOOLS,
  LIST_BOT_CHANNEL_TARGETS,
  OPEN_BOT_CHAT,
  SEND_BOT_CHANNEL_MESSAGE,
} from '../bots/tools'
import { COMPUTER_AUTO_MODE_TOOLS, COMPUTER_READ_TOOLS, COMPUTER_TOOLS } from '../computer/tools'
import type { McpServer } from '../connection'
import { DECISION_TOOL_NAMES } from '../decision/tools'
import { DEVICE_AUTO_MODE_TOOLS, DEVICE_READ_TOOLS, DEVICE_TOOLS } from '../devices/tools'
import { FILE_ACCESS_TOOL, FILE_ACCESS_TOOL_NAMES } from '../file-access/service'
import { GENUI_TOOL_NAMES } from '../genui/tools'
import {
  GUIDE_TOOL,
  guideTopics,
  isGuideGroupEnabled,
  type GuideFlags,
  type GuideTopic,
} from '../guide/guide'
import { INBOX_TOOL_NAMES } from '../inbox/tools'
import { EXTENSION_ASKING_TOOLS, EXTENSION_TOOL_NAMES } from '../marketplace/extension-tools'
import { MCP_ASKING_TOOLS, MCP_TOOL_NAMES } from '../marketplace/mcp-tools'
import {
  MARKET_AUTO_ALLOW,
  MARKET_DELETE,
  MARKET_PUBLISH,
  MARKET_UNLIST,
} from '../marketplace/publish-tools'
import { SKILL_TOOL_NAMES } from '../marketplace/skill-tools'
import { MEMORY_TOOL_NAMES } from '../memory/tools'
import { SUGGEST_TOOL } from '../next-message'
import { PLAN_TOOL, PLAN_TOOLS } from '../plan-tool'
import { CARD_TOOL_NAMES } from '../reply-cards/tools'
import { REPORT_TOOL, REPORT_TOOLS } from '../report-tool'
import { ROUTINE_ASKING_TOOLS, ROUTINE_TOOL_NAMES } from '../routines/tools'
import { LINK_TOOL_NAMES, SESSION_TOOLS } from '../session-tools/schema'
import { CHANGE_SETTINGS, SETTINGS_TOOL_NAMES } from '../settings/tools'
import {
  SSH_EXEC,
  SSH_FORWARD_PORT,
  SSH_LIST_PORTS,
  SSH_REQUEST_ACCESS,
  SSH_STOP_FORWARD,
  SSH_TOOL_NAMES,
} from '../ssh/tools'
import { TERMINAL_AUTO_MODE_TOOLS, TERMINAL_READ_TOOLS, TERMINAL_TOOLS } from '../terminals/tools'
import { FIND_TOOL, GATEWAY_TOOL } from '../tool-gateway'
import {
  GET_TASK_TOOL,
  LIST_TASKS_TOOL,
  MANAGE_TASK_TOOL,
  REVOKE_WORKFLOW_SUGGESTION_TOOL,
  STEP_TOOL_NAMES,
  WORKFLOW_TOOL_NAMES,
} from '../workflow/tools'
import {
  BROWSER_ASKING_TOOLS,
  BROWSER_AUTO_MODE_TOOLS,
  BROWSER_READ_TOOLS,
  BROWSER_TOOLS,
} from './browser-tools'
import { DATA_READ_TOOLS, DATA_TOOLS } from './runtime/data-tools'
import { buildServiceEntry } from './session-bridge'
import { ARTIFACT_AUTO_MODE_TOOLS, ARTIFACT_READ_TOOLS, TOOLS } from './tools'

/** The tools `tools/list` always answers: the artifact tools, the session tools and the browser's. */
export const SERVICE_TOOLS: Tool[] = [
  ...TOOLS,
  ...DATA_TOOLS,
  ...SESSION_TOOLS,
  ...PLAN_TOOLS,
  ...REPORT_TOOLS,
  ...BROWSER_TOOLS,
  ...DEVICE_TOOLS,
  ...TERMINAL_TOOLS,
]

/** Protocol infrastructure tools that follow feature switches and cannot be disabled manually. */
export const INFRA_TOOLS: ReadonlySet<string> = new Set([
  GUIDE_TOOL,
  ...SKILL_TOOL_NAMES,
  SUGGEST_TOOL,
  FILE_ACCESS_TOOL,
])

/**
 * The tools a tiered list holds behind the gateway: those of Bots, Routines, the Marketplace, MCP
 * servers and settings, which act only when the user asks. Each already runs without the agent's
 * own ask, since each that changes something waits for Kettu's card, so the gateway does too.
 */
export const TIERED_TOOLS: ReadonlySet<string> = new Set([
  ...MARKET_AUTO_ALLOW,
  ...EXTENSION_TOOL_NAMES,
  ...SETTINGS_TOOL_NAMES,
  ...ROUTINE_TOOL_NAMES,
  ...MCP_TOOL_NAMES,
  // Attaching files is part of a reply to a channel, not something the user asks for by name.
  ...BOT_AUTO_ALLOW_TOOLS.filter((name) => name !== ATTACH_REPLY_FILES),
])

/** The group of tools each guide topic is about, for the tools it lists to call by the gateway. */
export const TOPIC_GROUPS: Partial<Record<GuideTopic, McpToolGroup>> = {
  artifacts: 'artifacts',
  sessions: 'sessions',
  workflows: 'workflows',
  browser: 'browser',
  devices: 'devices',
  terminals: 'terminal',
  computer: 'computer',
  marketplace: 'marketplace',
  settings: 'settings',
  routines: 'routines',
  mcp: 'mcp',
  bots: 'bots',
  genui: 'genui',
  ssh: 'ssh',
}

/** The tools that wait for the user's answer in the session before they act. */
export const ASKING_TOOLS: ReadonlySet<string> = new Set([
  MARKET_PUBLISH,
  MARKET_UNLIST,
  MARKET_DELETE,
  ...EXTENSION_ASKING_TOOLS,
  CHANGE_SETTINGS,
  ...ROUTINE_ASKING_TOOLS,
  ...MCP_ASKING_TOOLS,
  ...BOT_ASKING_TOOLS,
  ...BROWSER_ASKING_TOOLS,
  SSH_REQUEST_ACCESS,
  SSH_EXEC,
  FILE_ACCESS_TOOL,
])

/**
 * Tools blocked from local external MCP clients: session-bound approval cards, in-session UI tools,
 * workflow step tools, internal Bot tools, unleased SSH tools, and desktop computer-use tools.
 */
export const EXTERNAL_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  ...ASKING_TOOLS,
  PLAN_TOOL,
  SUGGEST_TOOL,
  REPORT_TOOL,
  ...GENUI_TOOL_NAMES,
  ...CARD_TOOL_NAMES,
  ...DECISION_TOOL_NAMES,
  ...INBOX_TOOL_NAMES,
  'open_settings',
  'browser_ask_user',
  'suggest_workflow',
  REVOKE_WORKFLOW_SUGGESTION_TOOL,
  'create_workflow',
  LIST_TASKS_TOOL,
  GET_TASK_TOOL,
  MANAGE_TASK_TOOL,
  ...STEP_TOOL_NAMES,
  'answer_work_request',
  'escalate_work_request',
  'report_delivery',
  'handoff_to_bot',
  OPEN_BOT_CHAT,
  LIST_BOT_CHANNEL_TARGETS,
  SEND_BOT_CHANNEL_MESSAGE,
  ATTACH_REPLY_FILES,
  'ssh_read_file',
  SSH_LIST_PORTS,
  SSH_FORWARD_PORT,
  SSH_STOP_FORWARD,
  ...COMPUTER_TOOLS.map((tool) => tool.name),
  ...LINK_TOOL_NAMES,
])

/** Concise capability and boundary instructions for external MCP initialize responses. */
export function externalInstructions(flags: GuideFlags): string {
  const sessionsOn = isGuideGroupEnabled('sessions', flags)
  const artifactsOn = isGuideGroupEnabled('artifacts', flags)
  const memoryOn = isGuideGroupEnabled('memory', flags)
  const surfaces: string[] = []
  if (isGuideGroupEnabled('browser', flags)) surfaces.push('browser')
  if (isGuideGroupEnabled('devices', flags)) surfaces.push('devices')
  if (isGuideGroupEnabled('terminal', flags)) surfaces.push('terminals')

  const capabilities: string[] = []
  if (sessionsOn) {
    capabilities.push(
      'orchestrate coding agents on this computer and paired hosts (list_targets, list_agents, start_session, send_message, switch_session_agent, get_session, read_session_history, list_sessions, stop_session, rename_session, archive_session, archive_completed_subsessions, unarchive_session)',
    )
  }
  if (artifactsOn && memoryOn) {
    capabilities.push('read/write artifacts and project memory')
  } else if (artifactsOn) {
    capabilities.push('read/write artifacts')
  } else if (memoryOn) {
    capabilities.push('read/write project memory')
  }
  if (surfaces.length > 0) {
    capabilities.push(`drive Kettu ${surfaces.join('/')} when available`)
  }

  const notes = ['You are connected to Kettu over its local external MCP server.']
  if (capabilities.length > 0) {
    const joined =
      capabilities.length === 1
        ? capabilities[0]!
        : `${capabilities.slice(0, -1).join(', ')}, and ${capabilities.at(-1)}`
    notes.push(`You can ${joined}.`)
  }
  if (sessionsOn) {
    notes.push(
      'Ownership boundary: send_message, switch_session_agent, stop_session, rename_session, archive_session, archive_completed_subsessions, and unarchive_session apply only to sessions started through external MCP — never to existing user sessions.',
      'External MCP callers do not receive push completion callbacks; poll progress with get_session or read_session_history.',
    )
  }
  if (guideTopics(flags).length > 0) {
    notes.push('Call read_kettu_guide with a topic name before using specialized tools.')
  }
  if (!flags.memory && !flags.disabledGroups?.includes('memory')) {
    notes.push('Memory is currently turned off in Kettu settings.')
  }
  return notes.join(' ')
}

export function serviceEntry(
  url: string,
  token: string,
  prompt: string,
  plan = true,
  suggestMode: 'none' | 'tool' | 'marker' = 'none',
  tiered = false,
  toolsRevision = 0,
  isDisabled?: (name: string) => boolean,
  bridge?: { command: string; origin: string } | null,
): McpServer[] {
  const keep = (name: string): boolean => !isDisabled?.(name)
  const autoAllow = [
    ...(plan ? [PLAN_TOOL] : []),
    ...(suggestMode === 'marker' ? [] : [SUGGEST_TOOL]),
    ...ARTIFACT_READ_TOOLS,
    ...DATA_READ_TOOLS,
    ...TERMINAL_READ_TOOLS,
    ...BROWSER_READ_TOOLS,
    ...BROWSER_ASKING_TOOLS,
    ...DEVICE_READ_TOOLS,
    ...COMPUTER_READ_TOOLS,
    REPORT_TOOL,
    GUIDE_TOOL,
    FIND_TOOL,
    ...SKILL_TOOL_NAMES,
    ...MEMORY_TOOL_NAMES,
    ...SESSION_TOOLS.map((tool) => tool.name),
    ...WORKFLOW_TOOL_NAMES,
    ...MARKET_AUTO_ALLOW,
    ...EXTENSION_TOOL_NAMES,
    ...SETTINGS_TOOL_NAMES,
    ...ROUTINE_TOOL_NAMES,
    ...MCP_TOOL_NAMES,
    ...BOT_AUTO_ALLOW_TOOLS,
    ...GENUI_TOOL_NAMES,
    ...CARD_TOOL_NAMES,
    ...DECISION_TOOL_NAMES,
    ...INBOX_TOOL_NAMES,
    ...FILE_ACCESS_TOOL_NAMES,
    ...SSH_TOOL_NAMES,
    ...(tiered ? [GATEWAY_TOOL] : []),
  ].filter(keep)
  const autoModeAllow = [
    ...ARTIFACT_AUTO_MODE_TOOLS,
    ...BROWSER_AUTO_MODE_TOOLS,
    ...DEVICE_AUTO_MODE_TOOLS,
    ...TERMINAL_AUTO_MODE_TOOLS,
    ...COMPUTER_AUTO_MODE_TOOLS,
  ].filter(keep)
  return buildServiceEntry({ url, token, prompt, autoAllow, autoModeAllow, toolsRevision, bridge })
}
