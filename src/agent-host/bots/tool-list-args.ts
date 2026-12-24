// What `update_bot` takes for a Bot's own skills and MCP servers, and how `get_bot` shows them.

import {
  botToolOf,
  botToolTitle,
  editBotTools,
  findBotTool,
  type BotToolFields,
  type BotToolItem,
  type BotToolLibrary,
} from '@shared/bot-tools'
import type { BotChanges } from '@shared/bots'

const NAMES = {
  type: 'array',
  items: { type: 'string', minLength: 1, maxLength: 512 },
  minItems: 1,
  maxItems: 50,
}

export const BOT_TOOL_LIST_SCHEMA = {
  addTools: {
    ...NAMES,
    description:
      'Skills and MCP servers already installed on this computer to give this Bot, whatever other ' +
      'sessions get, by the names or ids of list_extensions and list_mcp_servers. For one that is ' +
      'not installed, use install_extension or add_mcp_server in the Bot’s own chat.',
  },
  removeTools: {
    ...NAMES,
    description:
      "Items to take off this Bot's own list, by the names or ids get_bot shows. One that no other " +
      'Bot and no other session has is uninstalled.',
  },
  useInstalledTools: {
    type: 'boolean',
    description:
      'Whether the Bot also carries the skills and MCP servers installed on the computer for every ' +
      'session (default true); false leaves it only its own list.',
  },
}

function names(o: Record<string, unknown>, key: string): string[] {
  const value = o[key]
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every((name) => typeof name === 'string' && name !== '')) {
    throw new Error(`${key} must be a list of names or ids.`)
  }
  return value as string[]
}

const named = (item: { id: string; name: string }, name: string): boolean =>
  item.id === name || item.name === name

/** The change the arguments ask for, without what is already so; throws on a name nothing has. */
export function toolListChanges(
  o: Record<string, unknown>,
  bot: BotToolFields,
  library: BotToolLibrary,
): Pick<BotChanges, 'toolsEdit' | 'installedTools'> {
  const own = bot.ownTools ?? []
  const has = (item: BotToolItem): boolean =>
    own.some((other) => other.kind === item.kind && findBotTool(other, [item]) !== null)
  const put = names(o, 'addTools').flatMap((name) => {
    const found = [
      ...library.skills.filter((s) => named(s, name)).map((s) => botToolOf('skill', s, 'computer')),
      ...library.mcp.filter((s) => named(s, name)).map((s) => botToolOf('mcp', s, 'computer')),
    ]
    if (found.length === 0) throw new Error(`No skill or MCP server "${name}" is installed here.`)
    return found.filter((item) => !has(item))
  })
  const remove = names(o, 'removeTools').flatMap((name) => {
    const found = own.filter((item) => named(item, name))
    if (found.length === 0) throw new Error(`The Bot's own list has no "${name}".`)
    return found.map(({ kind, id }) => ({ kind, id }))
  })
  if (o.useInstalledTools !== undefined && typeof o.useInstalledTools !== 'boolean') {
    throw new Error('useInstalledTools must be a boolean.')
  }
  const installed = o.useInstalledTools as boolean | undefined
  return {
    ...(put.length + remove.length > 0
      ? {
          toolsEdit: {
            ...(put.length > 0 ? { put } : {}),
            ...(remove.length > 0 ? { remove, uninstall: true as const } : {}),
          },
        }
      : {}),
    ...(installed !== undefined && installed !== (bot.installedTools !== false)
      ? { installedTools: installed }
      : {}),
  }
}

/** Whether a change only takes away, which a Bot may do to itself. */
export function onlyTakesTools(changes: BotChanges): boolean {
  return !changes.toolsEdit?.put?.length && changes.installedTools !== true
}

/** The two fields as a change card shows them, after `changes`. */
export function toolCardFields(bot: BotToolFields, changes: BotChanges = {}): BotToolFields {
  const installed = changes.installedTools ?? bot.installedTools !== false
  return {
    ownTools: editBotTools(bot.ownTools ?? [], changes.toolsEdit ?? {}),
    ...(installed ? {} : { installedTools: false as const }),
  }
}

export function toolListLines(bot: BotToolFields): string[] {
  const own = bot.ownTools ?? []
  return [
    `UsesInstalledTools: ${bot.installedTools === false ? 'false' : 'true'}`,
    `Own skills and MCP servers (${own.length}):`,
    ...(own.length > 0
      ? own.map((item) => `- ${item.kind} ${item.name} "${botToolTitle(item)}" (id ${item.id})`)
      : ['- (none)']),
  ]
}
