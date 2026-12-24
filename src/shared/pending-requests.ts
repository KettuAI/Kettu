// What waits for the user in a session, read from the entries `sessions.requests` gives, as the
// menu bar panel and the notch island show it.

import type { ControlStep } from './control'
import type { FileAccessMode } from './file-access'
import type { PendingPermission, ThreadEntry, ToolEntry } from './thread'

/** What is shown of a tool: its kind, title, paths and command; its content when the entry has it. */
export type PendingTool = Pick<
  ToolEntry,
  'toolKind' | 'title' | 'locations' | 'rawInput' | 'question'
> &
  Partial<Pick<ToolEntry, 'content'>>

/** A request in a session's thread that waits for the user. */
export type PendingRequest =
  | {
      kind: 'tool'
      entryId: string
      tool: PendingTool
      permission: PendingPermission
      /** 来源工作会话 ID（仅 `bot_work_request` 上报条目携带，用于展示相对路径）。 */
      workSessionId?: string
    }
  | { kind: 'origin'; entryId: string; origin: string }
  | { kind: 'app'; entryId: string; app: string }
  | { kind: 'setup'; entryId: string }
  | { kind: 'file_access'; entryId: string; paths: string[]; access: FileAccessMode }
  /** A step the agent asked the user to do on a surface, where it is when known. */
  | { kind: 'step'; entryId: string; step: ControlStep; target: string | null }
  /** A visual decision card waiting on the user; reminder-only on the island. */
  | { kind: 'decision'; entryId: string; title: string; optionCount: number }
  /** Any other card that waits, which only the window answers: its entry's kind. */
  | { kind: 'other'; entryId: string; entry: ThreadEntry['kind'] }

/** One entry as a request, or null for one that no longer waits. */
export function pendingRequest(entry: ThreadEntry): PendingRequest | null {
  switch (entry.kind) {
    case 'tool':
      return entry.permission
        ? { kind: 'tool', entryId: entry.id, tool: entry, permission: entry.permission }
        : null
    case 'bot_work_request':
      // Bot 工作会话上报到主对话的权限/提问/计划/表单请求，复用工具审批模型并通过主对话 sessionId 转发应答。
      return entry.permission
        ? {
            kind: 'tool',
            entryId: entry.id,
            tool: {
              toolKind: entry.toolKind,
              title: entry.toolTitle,
              locations: entry.locations,
              ...(entry.rawInput !== undefined ? { rawInput: entry.rawInput } : {}),
            },
            permission: entry.permission,
            workSessionId: entry.workSessionId,
          }
        : null
    case 'browser_origin':
      return entry.decision === null
        ? { kind: 'origin', entryId: entry.id, origin: entry.origin }
        : null
    case 'computer_app':
      return entry.decision === null ? { kind: 'app', entryId: entry.id, app: entry.appName } : null
    case 'computer_setup':
      return entry.outcome === null ? { kind: 'setup', entryId: entry.id } : null
    case 'file_access':
      return entry.source === 'tool' && entry.outcome === null
        ? { kind: 'file_access', entryId: entry.id, paths: entry.paths, access: entry.access }
        : null
    case 'control_ask':
      return entry.outcome === null
        ? { kind: 'step', entryId: entry.id, step: entry.step, target: entry.target }
        : null
    case 'genui':
      return entry.status === 'waiting'
        ? { kind: 'other', entryId: entry.id, entry: entry.kind }
        : null
    case 'decision':
      return entry.status === 'waiting'
        ? {
            kind: 'decision',
            entryId: entry.id,
            title: entry.title,
            optionCount: entry.options.length,
          }
        : null
    default:
      return { kind: 'other', entryId: entry.id, entry: entry.kind }
  }
}

/** The requests among a session's waiting entries, in thread order. */
export function pendingRequests(entries: readonly ThreadEntry[]): PendingRequest[] {
  return entries.flatMap((entry) => pendingRequest(entry) ?? [])
}
