// Export conversation…: reads the thread from its host a page at a time, as the thread reads older
// pages, writes it as Markdown and saves it, through the save dialog or as a browser download.

import type { SessionSummary } from '@shared/agent-host'
import type { AgentId, SessionView } from '@shared/thread'
import { exportWith } from '@renderer/features/artifacts/menu-entries'
import type { Exported } from '@renderer/features/slots/export-slot'
import { fullTime } from '@renderer/lib/format'
import { host } from '@renderer/lib/host'
import { hostPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { hostOfSession, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  conversationMarkdown,
  exportItems,
  modelName,
  recordedModelName,
  sideChatExportItems,
  type ExportContext,
  type ExportItem,
  type SideChatExportContext,
} from './conversation-markdown'
import { toolLabel } from './entries/helpers'

function agentNameOf(agentId: AgentId, hostId: string | null): string {
  const agent = agentsOn(useAgentsStore.getState(), hostId).byId[agentId]
  if (!agent) return agentId
  const harness = agent.harnessName ?? agent.name
  return agent.name !== harness
    ? i18n.t('sidebar:row.agentOf', { harness, agent: agent.name })
    : harness
}

function agentName(summary: SessionSummary): string {
  return agentNameOf(summary.agentId, hostOfSession(summary))
}

function exportContext(summary: SessionSummary): ExportContext {
  const t = i18n.t
  const projectPath = hostPath(summary.projectPath)
  return {
    toolLabel: (entry) => toolLabel(entry, projectPath, true),
    sessionTitle: (id) => {
      const found = useSessionsStore.getState().byId[id]
      return found ? sessionTitle(found) : null
    },
    words: {
      you: t('sidebar:export.you'),
      kettu: t('sidebar:export.fromKettu'),
      from: (title) => t('sidebar:export.from', { title }),
      fromParent: t('sidebar:export.fromParent'),
      attachments: t('sidebar:export.attachments'),
      image: (number) => t('sidebar:export.image', { number }),
      audio: t('sidebar:export.audio'),
      video: t('sidebar:export.video'),
      subagent: t('sidebar:export.subagent'),
      startedSession: (title) =>
        title
          ? t('sidebar:export.startedSession', { title })
          : t('sidebar:export.startedSessionMissing'),
      emptyReply: t('sidebar:export.emptyReply'),
      failed: t('session:status.failed'),
      cancelled: t('session:status.cancelled'),
      separator: t('session:summary.separator'),
    },
  }
}

function sideChatExportContext(hostId: string | null): SideChatExportContext {
  const t = i18n.t
  return {
    agentName: (id) => agentNameOf(id, hostId),
    stepLabel: (step) => t(`session:sideChat.step.${step.kind}`, { title: step.title }),
    words: {
      you: t('sidebar:export.you'),
      attachments: t('sidebar:export.attachments'),
      image: (number) => t('sidebar:export.image', { number }),
      emptyReply: t('sidebar:export.emptyReply'),
      failed: t('session:status.failed'),
      stopped: t('session:sideChat.stopped'),
      answering: t('session:sideChat.answering'),
    },
  }
}

async function conversationOf(summary: SessionSummary, title: string): Promise<string> {
  const sessionId = summary.id
  const context = exportContext(summary)
  const snapshot = await host('sessions.snapshot', { sessionId })
  // Newest first; each page is turned into text as it arrives, so its entries are not kept.
  const pages: ExportItem[][] = [exportItems(snapshot.entries, context)]
  let older = snapshot.older
  while (older !== null) {
    const page = await host('sessions.page', { sessionId, before: older })
    pages.push(exportItems(page.entries, context))
    older = page.older
  }
  const agent = agentName(summary)
  const model = modelName(snapshot.session)
  const facts = [
    i18n.t('sidebar:export.agent', { name: agent }),
    ...(model ? [i18n.t('sidebar:export.model', { name: model })] : []),
    ...(summary.scratch
      ? []
      : [i18n.t('sidebar:export.project', { path: hostPath(summary.projectPath) })]),
    i18n.t('sidebar:export.started', { date: fullTime(summary.createdAt) }),
    i18n.t('sidebar:export.exportedAt', { date: fullTime(Date.now()) }),
  ]
  return conversationMarkdown({ title, facts, agent }, pages.reverse().flat())
}

function sideChatTitle(summary: SessionSummary): string {
  return i18n.t('sidebar:export.sideChatTitle', { title: sessionTitle(summary) })
}

async function sideChatSnapshotOf(sessionId: string): Promise<SessionView> {
  try {
    return (await host('sessions.snapshot', { sessionId })).session
  } catch (error) {
    const replica = useThreadsStore.getState().replicas[sessionId]?.state?.session
    if (replica?.sideChat) return replica
    throw error
  }
}

async function sideChatOf(summary: SessionSummary, title: string): Promise<string> {
  const session = await sideChatSnapshotOf(summary.id)
  const hostId = hostOfSession(summary)
  const entries = session.sideChat?.entries ?? []
  const parentTitle = sessionTitle(summary)
  const uniqueAgents: string[] = []
  for (const entry of entries) {
    const label = agentNameOf(entry.agentId, hostId)
    if (!uniqueAgents.includes(label)) uniqueAgents.push(label)
  }
  const defaultAgent = uniqueAgents[0] ?? agentName(summary)
  const agentLine = uniqueAgents.length > 0 ? uniqueAgents.join(', ') : defaultAgent
  const allOptions = optionsOn(useAgentOptionsStore.getState(), hostId)
  // Attribute exported side chats strictly from each entry's recorded model; omit when absent
  // on legacy entries or when multiple models answered rather than guessing from parent config.
  const recordedModels = new Set(
    entries.map((entry) => {
      const raw = entry.answeredModel ?? entry.model ?? null
      if (!raw) return null
      return recordedModelName(raw, [
        entry.agentId === summary.agentId ? session.config : undefined,
        allOptions[entry.agentId]?.config,
      ])
    }),
  )
  const model =
    recordedModels.size === 1 && !recordedModels.has(null) ? [...recordedModels][0]! : null
  const startedAt = entries[0]?.askedAt ?? summary.createdAt
  const facts = [
    i18n.t('sidebar:export.sideChatFrom', { title: parentTitle }),
    i18n.t('sidebar:export.agent', { name: agentLine }),
    ...(model ? [i18n.t('sidebar:export.model', { name: model })] : []),
    ...(summary.scratch
      ? []
      : [i18n.t('sidebar:export.project', { path: hostPath(summary.projectPath) })]),
    i18n.t('sidebar:export.started', { date: fullTime(startedAt) }),
    i18n.t('sidebar:export.exportedAt', { date: fullTime(Date.now()) }),
  ]
  return conversationMarkdown(
    { title, facts, agent: defaultAgent },
    sideChatExportItems(entries, sideChatExportContext(hostId)),
  )
}

/** The session's conversation for a plugin's format. */
export function exportedConversation(summary: SessionSummary): Exported {
  const title = sessionTitle(summary)
  return { of: 'conversation', title, text: () => conversationOf(summary, title) }
}

/** Saves the session's conversation as a Markdown file, with a toast that says how it went. */
export function exportConversation(summary: SessionSummary): void {
  const title = sessionTitle(summary)
  exportWith(
    title,
    async () =>
      window.kettu.dialogs.exportConversation(title, await conversationOf(summary, title)),
    {
      exporting: i18n.t('sidebar:export.exporting', { title }),
      exported: i18n.t('sidebar:export.exported', { title }),
      failed: (error) => i18n.t('sidebar:export.failed', { title, error }),
    },
  )
}

/** The session's side chat for a plugin's conversation export format. */
export function exportedSideChat(summary: SessionSummary): Exported {
  const title = sideChatTitle(summary)
  return { of: 'conversation', title, text: () => sideChatOf(summary, title) }
}

/** Saves the session's side chat as a Markdown file using the same export pipeline as conversations. */
export function exportSideChat(summary: SessionSummary): void {
  const title = sideChatTitle(summary)
  exportWith(
    title,
    async () => window.kettu.dialogs.exportConversation(title, await sideChatOf(summary, title)),
    {
      exporting: i18n.t('sidebar:export.exporting', { title }),
      exported: i18n.t('sidebar:export.exported', { title }),
      failed: (error) => i18n.t('sidebar:export.failed', { title, error }),
    },
  )
}
