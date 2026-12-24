// Tells main that something cloud sync covers may have changed here, so that it can look. A signal
// too many costs a look, one too few waits for the next regular sync.

import type { HostEvent } from '@shared/agent-host'

const GATHER_MS = 1_000

/** What of the event is synced; null when the event itself says that something changed. */
function syncedPart(event: HostEvent): { key: string; value: unknown } | null | undefined {
  switch (event.type) {
    case 'plugins.changed':
    case 'providers.changed':
    case 'memory.changed':
    case 'workflows.changed':
    case 'routine.removed':
    case 'bot.removed':
      return null
    // Sent as sessions run too, when nothing that is synced changed.
    case 'projects.changed':
      return {
        key: 'projects',
        value: [
          (event.projectGroups ?? []).map(({ id, name, order }) => [id, name, order]),
          event.projects.map(
            ({ path, name, icon, scripts, pinnedAt, pinScope, groupId, archivedAt }) => [
              path,
              name,
              icon,
              scripts,
              pinScope === 'sidebar' ? undefined : pinnedAt,
              groupId,
              archivedAt,
            ],
          ),
        ],
      }
    case 'routine.changed': {
      const { routine } = event
      return {
        key: `routine:${routine.id}`,
        value: [
          routine.name,
          routine.prompt,
          routine.agentId,
          routine.projectPath,
          routine.botId,
          routine.inheritBotAgent,
          routine.options,
          routine.trigger,
          routine.scope,
          routine.permissionMode,
          routine.allowSubsessions,
          routine.reportPolicy,
          routine.timeLimitMinutes,
          routine.keptRunSessions,
          routine.keepAllRunSessions,
          routine.waitingKeptRunSessions,
          routine.enabled,
        ],
      }
    }
    case 'bot.changed': {
      const { bot } = event
      return {
        key: `bot:${bot.id}`,
        value: [
          bot.name,
          bot.handle,
          bot.description,
          bot.avatar,
          bot.agentId,
          bot.model,
          bot.effort,
          bot.limits,
          bot.chatLevel,
          bot.notify,
          bot.collab,
          bot.showWorkInProjects,
          bot.ownTools,
          bot.installedTools,
          bot.syncMode,
          bot.homeClaimedAt,
          bot.roleHash ?? bot.roleMarkdown,
        ],
      }
    }
    default:
      return undefined
  }
}

export interface SyncedChanges {
  saw(event: HostEvent): void
  /** Tells of a change that is still held back now, as before a quit. */
  flush(): void
}

/** Calls `changed`, once for changes that come together, when an event is about synced data. */
export function watchSyncedChanges(changed: () => void): SyncedChanges {
  const last = new Map<string, string>()
  let timer: ReturnType<typeof setTimeout> | null = null
  const tell = (): void => {
    timer = null
    changed()
  }
  const saw = (event: HostEvent): void => {
    const part = syncedPart(event)
    if (part === undefined) return
    if (part) {
      const value = JSON.stringify(part.value)
      if (last.get(part.key) === value) return
      last.set(part.key, value)
    }
    if (timer) return
    timer = setTimeout(tell, GATHER_MS)
    timer.unref?.()
  }
  const flush = (): void => {
    if (!timer) return
    clearTimeout(timer)
    tell()
  }
  return { saw, flush }
}
