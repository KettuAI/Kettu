// What some arguments of Kettu's own tools need beyond the tool's permission when a plugin gives
// them. An agent's session has a mode that decides what it may set without asking the user; a
// plugin has none, so what the user alone decides is refused here: what plugins may do, and
// anything that would let an agent go further than they let the plugin go (`tool-ceilings.ts`).
// A file or folder it names is found as one of its own file calls would find it (`tool-files.ts`).

import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { TOOL_CLOSED } from '@shared/plugin-tools'
import { pluginItem } from '@shared/plugins'
import { CATALOG, parseToolId } from '@shared/settings-catalog'
import { closedSetting } from '@shared/settings-plugins'
import {
  refuseWiderBot,
  refuseWiderRoutine,
  type CallingPlugin,
  type ToolCeilingDeps,
} from './tool-ceilings'
import type { CallPlace, ToolFiles } from './tool-files'
import { entries, need, type ToolInput } from './tool-input'

export interface ToolArgumentsDeps extends ToolCeilingDeps {
  /** The MCP servers and skills Kettu keeps. */
  kept(): { servers: readonly MarketServer[]; skills: readonly MarketSkill[] }
  files: Pick<ToolFiles, 'inFolder' | 'file' | 'whole'>
}

/** Checks a call's arguments; gives what the tool is run with, or throws why it is not. */
export async function checkArguments(
  plugin: CallingPlugin,
  name: string,
  input: ToolInput,
  place: CallPlace,
  deps: ToolArgumentsDeps,
): Promise<ToolInput> {
  const { permissions } = plugin
  switch (name) {
    case 'create_artifact':
    case 'update_artifact':
    case 'create_artifact_from_type':
      return withSources(permissions, name, input, place, deps)
    case 'browser_upload_file':
      // Any file the user's account opens may go to a web page this way.
      need(permissions, 'files.read', `"${name}"`)
      need(permissions, 'files.anywhere', `"${name}"`)
      return {
        ...input,
        paths: await eachPath(input.paths, (path) => deps.files.file(permissions, place, path)),
      }
    case 'create_workflow':
      // Without a session there is no conversation a draft could wait in.
      return { ...input, keep: true }
    case 'create_routine':
    case 'update_routine':
      await refuseWiderRoutine(plugin, name, input, deps)
      if (!Array.isArray(input.readRoots) || input.readRoots.length === 0) return input
      // Its runs read these without asking anyone.
      need(permissions, 'files.read', `readRoots in "${name}"`)
      return {
        ...input,
        readRoots: await eachPath(input.readRoots, (path) => deps.files.whole(permissions, path)),
      }
    case 'create_bot':
    case 'update_bot':
      await refuseWiderBot(plugin, input, deps)
      return input
    case 'change_settings':
      for (const { id } of entries(input.changes)) refuseClosedSetting(id)
      return input
    case 'install_extension': {
      refuseKind(input.kind)
      // Kettu asks the user about every one of these, and there is no session to ask them in.
      if (input.source === undefined || input.source === null || input.source === '') return input
      throw new Error(
        'source is not for plugins: only the user adds a skill or card from outside the ' +
          'Marketplace. extensions.addSkill adds a skill of your own.',
      )
    }
    case 'switch_extension':
      for (const change of entries(input.changes)) {
        refuseKind(change.kind)
        if (change.kind === 'skill') refuseItem(deps.kept().skills, change.id)
      }
      return input
    case 'switch_mcp_servers':
      for (const change of entries(input.changes)) refuseItem(deps.kept().servers, change.server)
      return input
    default:
      return input
  }
}

/** The files of a write to an artifact, the ones given by `source` as they are found. */
async function withSources(
  permissions: readonly string[],
  name: string,
  input: ToolInput,
  place: CallPlace,
  { files }: ToolArgumentsDeps,
): Promise<ToolInput> {
  const isSource = (file: unknown): file is ToolInput & { source: string } => {
    const source = (file as { source?: unknown } | null)?.source
    return typeof source === 'string' && source.trim() !== ''
  }
  if (!Array.isArray(input.files) || !input.files.some(isSource)) return input
  need(permissions, 'files.read', `A file given by source in "${name}"`)
  // The tool says itself that it needs a project's folder.
  if (place === null) return input
  const given: unknown[] = []
  for (const file of input.files as unknown[]) {
    given.push(
      isSource(file) ? { ...file, source: await files.inFolder(place, file.source) } : file,
    )
  }
  return { ...input, files: given }
}

/** A list of paths, each as `find` gives it; the tool itself refuses anything else in it. */
async function eachPath(value: unknown, find: (path: string) => Promise<string>): Promise<unknown> {
  if (!Array.isArray(value)) return value
  const found: unknown[] = []
  for (const path of value as unknown[]) {
    found.push(typeof path === 'string' && path.trim() !== '' ? await find(path) : path)
  }
  return found
}

/** A row only the user changes; the settings tools refuse it too, and say so in their lists. */
function refuseClosedSetting(id: unknown): void {
  const row = typeof id === 'string' ? parseToolId(id) : null
  const reason = row && closedSetting(CATALOG[row.id])
  if (!reason) return
  throw new Error(
    `"${String(id)}" is closed to plugins: ${TOOL_CLOSED[reason]}. Only the user changes it, in ` +
      'Kettu.',
  )
}

function refuseKind(kind: unknown): void {
  if (kind === 'skill' || kind === 'theme' || kind === 'card') return
  throw new Error(
    `kind must be skill, theme or card: ${TOOL_CLOSED.plugins}, so only the user installs, ` +
      'removes or switches plugins',
  )
}

/** Refuses to switch what a plugin brought, its own included, which follows it and the user. */
function refuseItem(kept: readonly { id: string; name: string }[], ref: unknown): void {
  const match = kept.find((item) => item.id === ref || item.name === ref)
  if (!match || pluginItem(match.id) === null) return
  throw new Error(
    `"${match.name}" came with a plugin, so only the user switches it. extensions.remove takes ` +
      'back what your own plugin added.',
  )
}
