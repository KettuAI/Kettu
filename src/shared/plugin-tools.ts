// Which of the tools Kettu gives agents a plugin may call, in one table: each group of tools has
// the one permission it needs, or the reason it stays closed. A group without a place here fails
// type checking. In a group whose tools do different things each tool is named, so a tool added
// there without a place is refused until somebody decides. `packages/plugin-api/kettu-tools.json`
// and the table in `docs/plugin-api/kettu-tools.md` list every tool as this table places it, and
// their test fails for a tool they do not have, so one added to any group is looked at.

import type { McpToolGroup } from './agent-host'
import type { FixedPermission } from './plugin-permissions'
import { MAX_SSH_EXEC_TIMEOUT_SEC } from './ssh-vault'

/** Why a tool stays closed to plugins, as the error tells the author. */
export const TOOL_CLOSED = {
  name: 'it publishes or reports something under the user’s own name',
  trust: 'it is the user’s own answer to whether something may happen',
  plugins: 'a plugin does not change what plugins may do',
  stays: 'what it adds would stay after the plugin is gone',
  agent: 'it only does something for the agent of a session, in its own turn or conversation',
  unknown: 'Kettu has not opened it to plugins',
} as const

export type ToolClosedReason = keyof typeof TOOL_CLOSED

export type ToolRule =
  | {
      permission: FixedPermission
      /** It shows something in a session, so only a call that names the session it is for runs it. */
      session?: true
    }
  | {
      closed: ToolClosedReason
      /** The call of the plugin API that does it instead. */
      instead?: string
    }

/** One rule for a whole group, with the tools it does not hold for, or a rule for each tool. */
export type GroupRule =
  | { all: ToolRule; except?: Readonly<Record<string, ToolRule>> }
  | Readonly<Record<string, ToolRule>>

function each(rule: ToolRule, names: readonly string[]): Record<string, ToolRule> {
  return Object.fromEntries(names.map((name) => [name, rule]))
}

const AGENT: ToolRule = { closed: 'agent' }
const IN_SESSION: ToolRule = { permission: 'tools', session: true }

export const PLUGIN_TOOL_GROUPS = {
  terminal: { all: { permission: 'terminal' } },
  browser: { all: { permission: 'browser.control' }, except: { browser_ask_user: AGENT } },
  devices: { all: { permission: 'devices.control' } },
  computer: { all: { permission: 'computer.control' } },
  artifacts: { all: { permission: 'artifacts' } },
  memory: { all: { permission: 'memory' } },
  routines: { all: { permission: 'automation' } },
  workflows: {
    ...each({ permission: 'automation' }, [
      'list_workflows',
      'get_workflow',
      'create_workflow',
      'list_tasks',
      'get_task',
    ]),
    ...each(AGENT, [
      'suggest_workflow',
      'revoke_workflow_suggestion',
      'manage_task',
      'report_step',
      'pick_step_agents',
    ]),
  },
  bots: {
    ...each({ permission: 'bots.manage' }, [
      'list_bots',
      'get_bot',
      'create_bot',
      'update_bot',
      'delete_bot',
      'handoff_to_bot',
      'read_bot_work',
    ]),
    ...each(AGENT, [
      'request_bot_target_access',
      'register_project',
      'unregister_project',
      'answer_work_request',
      'escalate_work_request',
      'open_bot_chat',
      'list_bot_channel_targets',
      'send_bot_channel_message',
      'attach_reply_files',
      'report_delivery',
    ]),
  },
  ssh: { all: { permission: 'ssh' }, except: { ssh_request_access: { closed: 'trust' } } },
  settings: {
    all: { permission: 'settings.write' },
    except: { open_settings: { permission: 'settings.write', session: true } },
  },
  mcp: {
    all: { permission: 'extensions.register' },
    except: { add_mcp_server: { closed: 'stays', instead: 'extensions.addMcpServer' } },
  },
  marketplace: {
    ...each({ permission: 'extensions.register' }, [
      'search_marketplace',
      'list_extensions',
      'install_extension',
      'switch_extension',
    ]),
    ...each({ closed: 'plugins' }, ['create_plugin', 'reload_plugin', 'check_plugin']),
    ...each({ closed: 'name' }, [
      'marketplace_check',
      'marketplace_convert',
      'marketplace_publish',
      'marketplace_mine',
      'marketplace_unlist',
      'marketplace_delete',
    ]),
  },
  sessions: {
    ...each({ permission: 'sessions.start' }, ['list_targets', 'list_agents', 'start_session']),
    ...each({ permission: 'sessions.control' }, [
      'send_message',
      'stop_session',
      'rename_session',
      'archive_session',
      'archive_completed_subsessions',
      'unarchive_session',
      'mark_session_read',
      'switch_session_agent',
    ]),
    // What was said in a session is behind the permission to read it, whoever asks.
    list_sessions: { permission: 'sessions.summary' },
    ...each({ permission: 'sessions.content' }, ['get_session', 'read_session_history']),
    ...each(IN_SESSION, ['request_decision', 'post_inbox']),
    request_file_access: { closed: 'trust' },
    ...each(AGENT, [
      'set_session_visibility',
      'link_issue',
      'unlink_issue',
      'link_pull_request',
      'unlink_pull_request',
      'suggest_next_message',
      'read_kettu_guide',
      'list_skills',
      'read_skill',
    ]),
  },
  genui: { all: IN_SESSION },
  plan: { all: AGENT },
  reports: { all: { closed: 'name' } },
  plugins: { all: { closed: 'plugins', instead: 'plugins.call' } },
} as const satisfies Record<McpToolGroup, GroupRule>

function isWhole(rule: GroupRule): rule is Extract<GroupRule, { all: ToolRule }> {
  return Object.hasOwn(rule, 'all')
}

/** The tools a group's rule names, which have to be tools of the group. */
export function namedTools(group: McpToolGroup): string[] {
  const rule: GroupRule = PLUGIN_TOOL_GROUPS[group]
  return Object.keys(isWhole(rule) ? (rule.except ?? {}) : rule)
}

/** What a plugin needs for a tool; closed for one without a group or without a place in it. */
export function pluginToolRule(name: string, group: McpToolGroup | undefined): ToolRule {
  if (group === undefined) return { closed: 'unknown' }
  const rule: GroupRule = PLUGIN_TOOL_GROUPS[group]
  if (isWhole(rule)) {
    return rule.except && Object.hasOwn(rule.except, name) ? rule.except[name]! : rule.all
  }
  return Object.hasOwn(rule, name) ? rule[name]! : { closed: 'unknown' }
}

/** Every permission some tool needs. */
export function toolPermissions(): FixedPermission[] {
  const rules = Object.values(PLUGIN_TOOL_GROUPS).flatMap((rule: GroupRule): ToolRule[] =>
    isWhole(rule) ? [rule.all, ...Object.values(rule.except ?? {})] : Object.values(rule),
  )
  return [...new Set(rules.flatMap((rule) => ('permission' in rule ? [rule.permission] : [])))]
}

/** Every tool but the one below ends its own waits before this. */
const TOOL_WAIT_MS = 5 * 60_000
const TOOL_MARGIN_MS = 30_000

/** How long a plugin's call of a tool is waited for: past the tool's own longest wait. */
export function pluginToolWaitMs(name: unknown, input: unknown): number {
  if (name !== 'ssh_exec') return TOOL_WAIT_MS
  const asked = (input as { timeoutSec?: unknown } | null | undefined)?.timeoutSec
  const seconds = typeof asked === 'number' && Number.isFinite(asked) ? asked : 0
  return Math.max(
    TOOL_WAIT_MS,
    Math.min(seconds, MAX_SSH_EXEC_TIMEOUT_SEC) * 1_000 + TOOL_MARGIN_MS,
  )
}
