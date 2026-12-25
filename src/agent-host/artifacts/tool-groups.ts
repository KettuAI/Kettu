// The group each of Kettu's tools belongs to: what the built-in server's page lists it under, what
// the user turns off with one switch, and what `@shared/plugin-tools` gives a plugin permission by.

import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import type { McpToolGroup } from '@shared/agent-host'
import { BOT_TOOLS } from '../bots/tools'
import { COMPUTER_TOOLS } from '../computer/tools'
import { DECISION_TOOLS } from '../decision/tools'
import { DEVICE_TOOLS } from '../devices/tools'
import { FILE_ACCESS_TOOLS } from '../file-access/service'
import { GENUI_TOOLS } from '../genui/tools'
import { GUIDE_TOOL } from '../guide/guide'
import { INBOX_TOOLS } from '../inbox/tools'
import { EXTENSION_TOOLS } from '../marketplace/extension-tools'
import { MCP_TOOLS } from '../marketplace/mcp-tools'
import { MARKET_TOOLS } from '../marketplace/publish-tools'
import { SKILL_TOOLS } from '../marketplace/skill-tools'
import { MEMORY_TOOLS } from '../memory/tools'
import { SUGGEST_TOOLS } from '../next-message'
import { PLAN_TOOLS } from '../plan-tool'
import { REPORT_TOOLS } from '../report-tool'
import { ROUTINE_TOOLS } from '../routines/tools'
import { CARD_TOOLS } from '../reply-cards/tools'
import { SESSION_TOOLS } from '../session-tools/schema'
import { SETTINGS_TOOLS } from '../settings/tools'
import { SSH_TOOLS } from '../ssh/tools'
import { TERMINAL_TOOLS } from '../terminals/tools'
import { WORKFLOW_TOOLS } from '../workflow/tools'
import { BROWSER_TOOLS } from './browser-tools'
import { DATA_TOOLS } from './runtime/data-tools'
import { TOOLS } from './tools'

const GROUPS: readonly (readonly [readonly Pick<Tool, 'name'>[], McpToolGroup])[] = [
  [MARKET_TOOLS, 'marketplace'],
  [EXTENSION_TOOLS, 'marketplace'],
  [SESSION_TOOLS, 'sessions'],
  [PLAN_TOOLS, 'plan'],
  [SUGGEST_TOOLS, 'sessions'],
  [TOOLS, 'artifacts'],
  [DATA_TOOLS, 'artifacts'],
  [GENUI_TOOLS, 'genui'],
  [CARD_TOOLS, 'genui'],
  [DECISION_TOOLS, 'sessions'],
  [INBOX_TOOLS, 'sessions'],
  [FILE_ACCESS_TOOLS, 'sessions'],
  [BROWSER_TOOLS, 'browser'],
  [COMPUTER_TOOLS, 'computer'],
  [DEVICE_TOOLS, 'devices'],
  [TERMINAL_TOOLS, 'terminal'],
  [MEMORY_TOOLS, 'memory'],
  [REPORT_TOOLS, 'reports'],
  [WORKFLOW_TOOLS, 'workflows'],
  [SETTINGS_TOOLS, 'settings'],
  [ROUTINE_TOOLS, 'routines'],
  [MCP_TOOLS, 'mcp'],
  [BOT_TOOLS, 'bots'],
  [SSH_TOOLS, 'ssh'],
  [SKILL_TOOLS, 'sessions'],
  [[{ name: GUIDE_TOOL }], 'sessions'],
]

export const TOOL_GROUPS: ReadonlyMap<string, McpToolGroup> = new Map(
  GROUPS.flatMap(([tools, group]) => tools.map((tool) => [tool.name, group] as const)),
)
