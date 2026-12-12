// Pure UI helpers shared by Home's blocking and non-blocking detail components.

import type { AgentInboxFact, AgentInboxItem } from '@shared/agent-inbox'
import { relativePath } from '@renderer/lib/format'
import { hostPath } from '@renderer/lib/host-paths'
import type { InboxEntryItem } from './inbox-model'

export interface MessageDraft {
  option?: string
  text: string
}

export function initialDraftForMessage(item: AgentInboxItem): MessageDraft {
  const recommended = item.options?.find((o) => o.recommended)?.id
  return { option: recommended ?? item.options?.[0]?.id, text: '' }
}

/** Extracts monospace facts for plain permission / ssh_exec requests to display in the reading column. */
export function blockingFactsOf(
  item: InboxEntryItem,
  remoteHostName: string | null,
  labels: { command: string; directory: string; target: string; host: string },
): AgentInboxFact[] {
  const facts: AgentInboxFact[] = []
  const { entry } = item
  if (entry.kind === 'tool' || entry.kind === 'bot_work_request') {
    const rawCommand = entry.rawInput?.trim()
    const toolKind = entry.toolKind
    if (toolKind === 'execute' && rawCommand) {
      facts.push({ label: labels.command, value: rawCommand.split('\n')[0]!.trim(), mono: true })
    } else if (entry.locations.length > 0) {
      const files = entry.locations
        .slice(0, 3)
        .map((loc) => relativePath(loc.path, item.projectPath) || loc.path)
        .join(', ')
      if (files) facts.push({ label: labels.target, value: files, mono: true })
    }
    const dir = hostPath(item.projectPath)
    if (dir && !item.summary.scratch) {
      facts.push({ label: labels.directory, value: dir, mono: true })
    }
    if (remoteHostName) {
      facts.push({ label: labels.host, value: remoteHostName })
    }
  } else if (entry.kind === 'ssh_exec') {
    if (entry.command) facts.push({ label: labels.command, value: entry.command, mono: true })
    if (entry.cwd) facts.push({ label: labels.directory, value: entry.cwd, mono: true })
    const hostList = entry.targets.map((t) => t.alias || t.endpoint).join(', ')
    if (hostList) {
      facts.push({ label: labels.host, value: hostList, mono: true })
    }
  }
  return facts
}
