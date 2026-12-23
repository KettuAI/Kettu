// What an unapproved project's own hooks and servers would have run.

import type { DeclaredHook, DeclaredItem } from '@shared/thread'
import type { ProjectConfigSkippedView } from '@shared/project-config-consent'
import type { FolderServer, FolderSettings } from '../project-settings'
import { HELPER_SETTINGS } from '../claude/project-hooks'

export const MAX_SKIPPED_PREVIEW_FILES = 5

/** Builds the ephemeral skipped-config view for a session, or null when nothing is skipped. */
export function buildProjectConfigSkipped(
  folder: string,
  skippedServers: readonly FolderServer[],
  skippedSettings: FolderSettings | null,
  claudeHooksSkipped: boolean,
): ProjectConfigSkippedView | null {
  const settings = skippedSettings !== null || claudeHooksSkipped
  const mcpCount = skippedServers.length
  if (!settings && mcpCount === 0) return null
  const files = [
    ...new Set([
      ...(skippedSettings?.files ?? []),
      ...skippedServers.flatMap((server) => server.files),
      ...(claudeHooksSkipped ? ['.claude/settings.json'] : []),
    ]),
  ].slice(0, MAX_SKIPPED_PREVIEW_FILES)
  return {
    folder,
    settings,
    mcpCount,
    ...(skippedSettings?.instructionsOnly && !claudeHooksSkipped ? { instructions: true } : {}),
    ...(skippedSettings?.folderTrust ? { folderTrust: true } : {}),
    ...(files.length > 0 ? { files } : {}),
  }
}

const CLAUDE_HELPERS: ReadonlySet<string> = new Set(HELPER_SETTINGS)

/** A Claude Code hook, helper command or variable as the folder's card lists it. */
export function hookItem(hook: DeclaredHook): DeclaredItem {
  if (hook.event === 'env') return { kind: 'env', target: hook.target }
  if (CLAUDE_HELPERS.has(hook.event)) {
    return { kind: 'command', target: `${hook.event}: ${hook.target}` }
  }
  return { kind: 'hook', target: hook.target ? `${hook.event}: ${hook.target}` : hook.event }
}
