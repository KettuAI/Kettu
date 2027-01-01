// What a call of an MCP tool is named in the thread: Kettu's own tools by what they do, in the
// interface language, with the argument that tells the call apart; another server's tools as
// `server: tool`. It is worked out from the call's title when drawn, so earlier sessions read the same.

import type session from '@shared/locales/en/session.json'
import { displayMcpCallsOf, KETTU_SERVER, mcpToolSummaryOf, type McpCall } from '@shared/mcp-call'
import { isPluginToolName } from '@shared/plugins'
import type { ToolEntry } from '@shared/thread'
import { relativePath } from '@renderer/lib/format'
import { i18n } from '@renderer/lib/i18n'
import { useTasksStore } from '@renderer/stores/tasks'

type KettuTool = keyof (typeof session)['kettuTool']

/**
 * Where a call's target comes from: an argument as written, a path shown from the project's
 * folder, a list of words, or the session or terminal an id names, by its name.
 */
type Target =
  | string
  | { path: string }
  | { list: string; separator: string }
  | { session: string }
  | { terminal: string }

// Each tool's target, the first of its arguments the call gives. What the agent types is left out,
// since it may be a password.
const TARGETS = {
  read_kettu_guide: ['topic'],
  call_kettu_tool: ['tool'],
  create_artifact: ['title'],
  read_artifact: ['path'],
  update_artifact: ['title'],
  list_artifacts: ['query'],
  delete_artifact: [],
  list_artifact_versions: [],
  restore_artifact_version: [],
  list_artifact_types: [],
  read_artifact_type: ['reference', 'type'],
  create_artifact_from_type: ['title'],
  read_comments: [],
  reply_comment: [],
  resolve_comment: [],
  read_artifact_data: ['collection'],
  write_artifact_data: ['collection'],
  list_targets: [],
  list_agents: [],
  list_sessions: ['query'],
  get_session: [{ session: 'id' }],
  rename_session: ['title'],
  link_issue: ['url'],
  unlink_issue: ['url'],
  link_pull_request: ['url'],
  unlink_pull_request: ['url'],
  archive_session: [{ session: 'id' }],
  unarchive_session: [{ session: 'id' }],
  set_session_visibility: ['visibility'],
  start_session: ['title'],
  read_session_history: [{ session: 'id' }],
  send_message: [{ session: 'id' }],
  switch_session_agent: [{ session: 'id' }],
  stop_session: [{ session: 'id' }],
  request_decision: ['title'],
  post_inbox: ['title'],
  save_card: ['name', 'id'],
  request_file_access: [],
  set_plan: [],
  report_problem: ['title'],
  browser_targets: [],
  browser_select_target: ['target'],
  browser_navigate: ['url'],
  browser_navigate_back: [],
  browser_reload: [],
  browser_snapshot: [],
  browser_click: ['element'],
  browser_type: ['element'],
  browser_press_key: ['key'],
  browser_scroll: [],
  browser_select_option: ['element'],
  browser_upload_file: ['element', { list: 'paths', separator: ', ' }],
  browser_take_screenshot: [],
  browser_wait_for: ['text', 'text_gone'],
  browser_console_messages: [],
  browser_network_requests: [],
  browser_evaluate: [],
  browser_ask_user: ['reason'],
  browser_tabs: [],
  browser_resize: ['size'],
  device_list: [],
  device_open: [],
  device_close: [],
  device_snapshot: [],
  device_tap: [],
  device_fill: [],
  device_type: [],
  device_scroll: [],
  device_swipe: [],
  device_press_button: [],
  device_rotate: [],
  device_screenshot: [],
  device_install_app: [{ path: 'path' }],
  device_launch_app: ['app'],
  device_terminate_app: ['app'],
  device_open_url: ['url'],
  device_logs: [],
  device_set_appearance: [],
  device_set_location: [],
  device_set_permission: ['app'],
  terminal_list: [],
  terminal_run: ['command'],
  terminal_read: [{ terminal: 'terminalId' }],
  terminal_wait: [{ terminal: 'terminalId' }],
  terminal_input: [{ terminal: 'terminalId' }],
  terminal_stop: [{ terminal: 'terminalId' }],
  terminal_rename: ['name', { terminal: 'terminalId' }],
  computer_list_apps: [],
  computer_list_windows: [],
  computer_get_window_state: ['query'],
  computer_click: [],
  computer_type_text: [],
  computer_press_key: ['key'],
  computer_hotkey: [{ list: 'keys', separator: '+' }],
  computer_scroll: [],
  computer_drag: [],
  computer_invoke_menu: [{ list: 'path', separator: ' › ' }],
  computer_screen_snapshot: ['host'],
  computer_screen_act: ['action', 'host'],
  list_memories: ['query'],
  read_memory: ['id'],
  remember: ['title'],
  update_memory: ['title', 'id'],
  forget_memory: ['id'],
  marketplace_check: [{ path: 'path' }],
  marketplace_convert: [{ path: 'path' }],
  marketplace_publish: [{ path: 'path' }],
  marketplace_mine: [],
  marketplace_unlist: ['listing'],
  marketplace_delete: ['listing'],
  search_marketplace: ['query', 'kind'],
  list_extensions: ['kind'],
  install_extension: ['id', 'source', 'kind'],
  switch_extension: [],
  create_plugin: [{ path: 'path' }],
  reload_plugin: ['plugin'],
  check_plugin: ['plugin', 'view', 'action'],
  list_workflows: [],
  get_workflow: ['workflow_id'],
  list_tasks: ['status', 'workflow_id'],
  get_task: ['task_id'],
  manage_task: [],
  suggest_workflow: ['title'],
  revoke_workflow_suggestion: ['suggestion_id'],
  create_workflow: [],
  report_step: ['outcome'],
  pick_step_agents: [],
  find_settings: ['query'],
  open_settings: ['id'],
  change_settings: [],
  list_routines: [],
  create_routine: ['name'],
  update_routine: ['name', 'routine'],
  delete_routine: ['routine'],
  run_routine: ['routine'],
  list_mcp_servers: [],
  read_mcp_server: ['server'],
  check_mcp_server: ['server'],
  add_mcp_server: ['name', 'catalog'],
  switch_mcp_servers: [],
  ssh_list_servers: ['group', 'query'],
  ssh_request_access: [{ list: 'servers', separator: ', ' }],
  ssh_read_file: ['path', 'server'],
  ssh_exec: ['command'],
  ssh_list_ports: ['server'],
  ssh_forward_port: ['server', 'remotePort'],
  ssh_stop_forward: ['id'],
  list_bots: ['host'],
  get_bot: ['bot', 'handle', 'id'],
  create_bot: ['name', 'handle'],
  update_bot: ['name', 'bot', 'handle'],
  delete_bot: ['bot', 'handle'],
  request_bot_target_access: [
    { path: 'projectPath' },
    'project',
    { path: 'path' },
    'reason',
    'host',
  ],
  read_bot_work: ['requestId', 'request_id', { session: 'sessionId' }, { session: 'session_id' }],
  answer_work_request: [{ session: 'sessionId' }, 'optionId', 'decision'],
  escalate_work_request: ['title', 'reason', { session: 'sessionId' }],
  handoff_to_bot: ['bot', 'title'],
  open_bot_chat: ['title', 'bot'],
  register_project: [{ path: 'path' }],
  unregister_project: [{ path: 'path' }, { list: 'paths', separator: ', ' }],
} satisfies Record<KettuTool, readonly Target[]>

const known = (tool: string): tool is KettuTool => Object.hasOwn(TARGETS, tool)

/** The names of what an id stands for, where the window knows it. */
export interface CallNames {
  session(id: string): string | null
  terminal(id: string): string | null
  /** The title of the plugin that gives a tool, by the tool's name on Kettu's MCP service. */
  plugin(tool: string): string | null
}

type Args = Record<string, unknown>

/**
 * A call's arguments. The hosts keep a call's input as its JSON, or as the command alone when it
 * has one; a script that calls the tool has none of the tool's.
 */
function argsOf(entry: Pick<ToolEntry, 'rawInput'>, call: McpCall): Args {
  const raw = entry.rawInput
  if (!raw || !call.direct) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Args
    }
  } catch {
    // Not JSON: the command alone.
  }
  return { command: raw }
}

function words(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function targetOf(
  target: Target,
  args: Args,
  projectPath: string,
  names: CallNames | undefined,
): string | null {
  if (typeof target === 'string') return words(args[target])
  if ('path' in target) {
    const path = words(args[target.path])
    return path && relativePath(path, projectPath)
  }
  if ('list' in target) {
    const list = args[target.list]
    if (!Array.isArray(list)) return null
    const parts = list.map(words).filter((part) => part !== null)
    return parts.length > 0 ? parts.join(target.separator) : null
  }
  const id = words(args['session' in target ? target.session : target.terminal])
  if (!id || !names) return null
  return 'session' in target ? names.session(id) : names.terminal(id)
}

/**
 * A plugin's tool, which Kettu lists as `<plugin>__<tool>`: the plugin by its title where the
 * window knows it, else by the short name in the tool's own name, and the tool by its own name.
 */
function pluginTool(tool: string, names: CallNames | undefined): [string, string] | null {
  if (!isPluginToolName(tool)) return null
  const split = tool.indexOf('__')
  return [names?.plugin(tool) ?? tool.slice(0, split), tool.slice(split + 2)]
}

/** A call's name: Kettu's tool by what it does, another server's as `server: tool`. */
function nameOf(call: McpCall, names: CallNames | undefined): string {
  if (call.server !== KETTU_SERVER) {
    return i18n.t('session:tool.mcp', { server: call.server, tool: call.tool })
  }
  if (known(call.tool)) return i18n.t(`session:kettuTool.${call.tool}`)
  const plugin = pluginTool(call.tool, names)
  return plugin ? i18n.t('session:tool.mcp', { server: plugin[0], tool: plugin[1] }) : call.tool
}

/**
 * What `manage_task` changes, as the user would say it: the step or the task by its name where the
 * window knows it. Null for a call that does not say it yet.
 */
function taskChange(args: Args): { verb: string; target: string | null } | null {
  const task = useTasksStore.getState().summaries[words(args.task_id) ?? '']
  const stepId = words(args.step_id)
  const known = task?.steps.find((one) => one.id === stepId)
  const step = known?.displayName ?? known?.name ?? stepId
  const text = words(args.text)
  const title = task?.title ?? null
  switch (args.action) {
    case 'skip_step':
    case 'restore_step':
      if (!step) return null
      return { verb: i18n.t(`session:manageTask.${args.action}`, { step }), target: null }
    case 'redo_step': {
      if (!step) return null
      const key = text ? 'redo_step_with' : 'redo_step'
      return { verb: i18n.t(`session:manageTask.${key}`, { step }), target: text }
    }
    case 'change_outcome': {
      const wanted = words(args.outcome)
      if (!step || !wanted) return null
      const edge = task?.edges?.find(
        (one) => one.from === stepId && one.outcome.toLowerCase() === wanted.toLowerCase(),
      )
      const outcome = edge?.label ?? edge?.outcome ?? wanted
      return { verb: i18n.t('session:manageTask.change_outcome', { step, outcome }), target: text }
    }
    case 'add_requirement':
      return { verb: i18n.t('session:manageTask.add_requirement'), target: text }
    case 'finish_early':
    case 'stop':
      return { verb: i18n.t(`session:manageTask.${args.action}`), target: title }
    default:
      return null
  }
}

/**
 * The label of a call of an MCP tool, null for any other call: Kettu's tool named with its target,
 * or with none when the call gives none; another server's tool as its name alone.
 */
export function mcpLabel(
  entry: Pick<ToolEntry, 'title' | 'rawInput'>,
  projectPath: string,
  names?: CallNames,
): { verb: string | null; target: string | null; kind: 'tool' | 'title' } | null {
  const resolved = displayMcpCallsOf(entry.title, entry.rawInput)
  if (!resolved) return null
  const { calls, allowKettuLookup, unwrappedArgs } = resolved
  const [call] = calls
  if (calls.length > 1 || call!.server !== KETTU_SERVER || !allowKettuLookup) {
    if (calls.length === 1 && call!.direct) {
      const labelName =
        call!.server === KETTU_SERVER && !allowKettuLookup
          ? i18n.t('session:tool.mcp', { server: call!.server, tool: call!.tool })
          : nameOf(call!, names)
      const summary = mcpToolSummaryOf(entry.rawInput, [call!.tool, labelName])
      if (summary) return { verb: labelName, target: summary, kind: 'tool' }
      return { verb: null, target: labelName, kind: 'title' }
    }
    // A script that calls several tools is named by them all.
    const text = calls
      .map((one) => nameOf(one, names))
      .join(i18n.t('session:summary.nameSeparator'))
    return { verb: null, target: text, kind: 'title' }
  }
  const outer = unwrappedArgs ?? argsOf(entry, call!)
  // A call through the gateway that runs a tool reads as that tool; one that only reads a tool's
  // arguments stays the gateway's.
  const through =
    call!.tool === 'call_kettu_tool' &&
    typeof outer.tool === 'string' &&
    typeof outer.arguments === 'object' &&
    outer.arguments !== null &&
    !Array.isArray(outer.arguments)
  const throughServer =
    through && typeof outer.server === 'string' && outer.server.trim() !== ''
      ? outer.server.trim()
      : KETTU_SERVER
  if (through && throughServer !== KETTU_SERVER) {
    const labelName = i18n.t('session:tool.mcp', {
      server: throughServer,
      tool: outer.tool as string,
    })
    const summary = mcpToolSummaryOf(entry.rawInput, [outer.tool as string, labelName])
    if (summary) return { verb: labelName, target: summary, kind: 'tool' }
    return { verb: null, target: labelName, kind: 'title' }
  }
  const tool = through ? (outer.tool as string) : call!.tool
  const args = through ? (outer.arguments as Args) : outer
  if (!known(tool)) {
    const plugin = pluginTool(tool, names)
    return plugin
      ? { verb: plugin[0], target: plugin[1], kind: 'tool' }
      : { verb: tool, target: null, kind: 'tool' }
  }
  const change = tool === 'manage_task' ? taskChange(args) : null
  if (change) return { ...change, kind: 'tool' }
  let target: string | null = null
  for (const spec of TARGETS[tool] as readonly Target[]) {
    target = targetOf(spec, args, projectPath, names)
    if (target) break
  }
  return { verb: nameOf({ ...call!, tool }, names), target, kind: 'tool' }
}
