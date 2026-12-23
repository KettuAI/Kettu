// MCP servers, skills and commands a plugin adds while it runs: `extensions.addMcpServer`,
// `addSkill`, `addCommand`, `remove` and `list`. The plugin's record keeps them with the package's
// own items, so they are switched off, updated and removed with the plugin and need no clean-up.

import { redactLogText } from '@shared/log/process-log'
import type { PluginHostParts } from '../../host/plugin-domains'
import { modeOf } from '../../marketplace/community'
import {
  EXTENSION_KINDS,
  EXTENSION_PERMISSION,
  type AddedItem,
  type ExtensionKind,
} from '../../plugins/added'
import type { PackageFile } from '../../plugins/package'
import { oneOf, options, text, type Args } from '../args'
import type { PluginApiCall, PluginCallContext, PluginDomain } from '../call'

const NAME_CHARS = 200
/** One value that crosses is at most this much JSON; a larger skill comes from the package. */
const TEXT_CHARS = 1_048_576
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

const NOUNS: Readonly<Record<ExtensionKind, string>> = {
  mcp: 'MCP server',
  skill: 'Skill',
  command: 'Command',
}

/** A skill's other files: each path with its text, or `{ base64 }` for one that is not text. */
function filesOf(value: unknown): PackageFile[] {
  const files = value ?? {}
  if (typeof files !== 'object' || Array.isArray(files)) {
    throw new Error('files must be an object from each file’s path to its text or { base64 }')
  }
  return Object.entries(files).map(([path, content]: [string, unknown]) => {
    if (path === 'SKILL.md') throw new Error('Pass the SKILL.md as text, not in files')
    const encoded = typeof content === 'string' ? null : options(content, ['base64'], path).base64
    if (encoded !== null && (typeof encoded !== 'string' || !BASE64.test(encoded))) {
      throw new Error(`${path.slice(0, 200)} must be text, or { base64 } with base64 text`)
    }
    const data =
      encoded === null ? Buffer.from(content as string, 'utf8') : Buffer.from(encoded, 'base64')
    return { path, data, mode: modeOf(data) }
  })
}

function skillOf(o: Readonly<Args>): { files: PackageFile[] } | { folder: string } {
  if (o.folder !== undefined) {
    if (o.text !== undefined || o.files !== undefined) {
      throw new Error('Pass either folder, or text with files, not both')
    }
    return { folder: text(o, 'folder', 512) }
  }
  const main = Buffer.from(text(o, 'text', TEXT_CHARS), 'utf8')
  return { files: [{ path: 'SKILL.md', data: main, mode: 0o644 }, ...filesOf(o.files)] }
}

export function extensionsDomain(parts: () => PluginHostParts): PluginDomain {
  const record = (context: PluginCallContext, what: string, detail = ''): void =>
    context.record?.({
      kind: 'setting',
      target: redactLogText(`${what}${detail === '' ? '' : `: ${detail}`}`).slice(0, 500),
    })
  const call = (run: PluginApiCall['run']): PluginApiCall => ({
    permission: EXTENSION_PERMISSION,
    run,
  })
  const added = async (
    context: PluginCallContext,
    item: Promise<AddedItem>,
  ): Promise<AddedItem> => {
    const done = await item
    record(context, `${NOUNS[done.kind]} ${done.name}`, done.runs)
    return done
  }
  return {
    calls: {
      'extensions.addMcpServer': call((context, [value]) => {
        const o = options(
          value,
          ['name', 'type', 'command', 'args', 'env', 'url', 'headers'],
          'The server',
        )
        const name = text(o, 'name', NAME_CHARS)
        const entry: Args = { ...o }
        delete entry.name
        const { extensions } = parts().plugins
        return added(context, extensions.addServer(context.pluginId, name, entry))
      }),
      'extensions.addSkill': call((context, [value]) => {
        const o = options(value, ['text', 'files', 'folder'], 'The skill')
        const { extensions } = parts().plugins
        return added(context, extensions.addSkill(context.pluginId, skillOf(o)))
      }),
      'extensions.addCommand': call((context, [value]) => {
        const o = options(value, ['name', 'text'], 'The command')
        const name = text(o, 'name', NAME_CHARS)
        const { extensions } = parts().plugins
        return added(
          context,
          extensions.addCommand(context.pluginId, name, text(o, 'text', TEXT_CHARS)),
        )
      }),
      'extensions.remove': call(async (context, [value]) => {
        const o = options(value, ['kind', 'name'], 'The item')
        const kind = oneOf(o, 'kind', EXTENSION_KINDS)
        if (kind === undefined) throw new Error(`kind must be one of ${EXTENSION_KINDS.join(', ')}`)
        const name = text(o, 'name', NAME_CHARS)
        const removed = await parts().plugins.extensions.remove(context.pluginId, kind, name)
        if (removed) record(context, `Removed ${NOUNS[kind]} ${name}`)
        return removed
      }),
      'extensions.list': call(async ({ pluginId }, [value]) => {
        const o = options(value, ['kind'], 'The options')
        const kind = oneOf(o, 'kind', EXTENSION_KINDS)
        const items = await parts().plugins.extensions.list(pluginId)
        return items.filter((item) => kind === undefined || item.kind === kind)
      }),
    },
  }
}
