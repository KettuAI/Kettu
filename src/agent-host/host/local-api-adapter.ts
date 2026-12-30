// Adapter wiring LocalApiService onto AgentHost's sessions, bots, projects, and agents
// without growing host.ts or sessions.ts.

import type { HostMethod } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import type { AgentId, OlderPage, ThreadEntry, UserContent } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { BotManager } from '../bots/manager'
import { HostError } from '../errors'
import {
  LocalApiService,
  type LocalImageInput,
  type LocalMessageImage,
  type LocalMessageItem,
  type LocalSendResult,
  type LocalSessionDetail,
} from '../local-api'
import type { Projects } from '../projects'
import type { Handlers } from '../rpc'
import type { SessionManager } from '../sessions'
import { modeOptionId } from '../sessions/config-values'
import type { LogFn } from '../storage'

const MAX_HISTORY_PAGES = 8

export interface HostLocalApiDeps {
  userDataPath: string
  appVersion: string
  defaultAgent: () => AgentId | null
  agents: AgentManager
  projects: Projects
  sessions: SessionManager
  bots: BotManager
  onListeningChange: (port: number | null) => void
  log: LogFn
}

function buildUserContent(prompt: string, images?: readonly LocalImageInput[]): UserContent[] {
  const content: UserContent[] = []
  if (images && images.length > 0) {
    for (const img of images) {
      content.push({
        type: 'ref',
        ref: { kind: 'image', mimeType: img.mimeType, data: img.data },
      })
    }
  }
  if (prompt) {
    content.push({ type: 'text', text: prompt })
  }
  return content
}

function extractMessages(
  sessionId: string,
  entries: readonly ThreadEntry[],
  limit: number,
  totalTurnsHint: number | null,
  hasOlderPages: boolean,
): { messages: LocalMessageItem[]; itemCount: number; turnCount: number } {
  let tailTurns = 0
  for (const entry of entries) {
    if (entry.kind === 'user' && !entry.approval) tailTurns += 1
  }
  const baseTurnOrd =
    totalTurnsHint !== null && totalTurnsHint > tailTurns ? totalTurnsHint - tailTurns : 0

  const all: LocalMessageItem[] = []
  let turnOrd = baseTurnOrd
  for (const entry of entries) {
    if (entry.kind === 'user') {
      if (entry.approval) continue
      turnOrd += 1
      const text = entry.content
        .map((part) => (part.type === 'text' ? part.text : ''))
        .filter((part) => part.length > 0)
        .join('\n')
        .trim()
      const images: LocalMessageImage[] = []
      for (const part of entry.content) {
        if (part.type !== 'ref') continue
        if (part.ref.kind === 'image') {
          if ('blob' in part.ref) {
            images.push({ mimeType: part.ref.mimeType, blob: part.ref.blob })
          } else if ('data' in part.ref) {
            images.push({ mimeType: part.ref.mimeType, data: part.ref.data })
          }
        } else if (
          part.ref.kind === 'attachment' &&
          part.ref.attachment.type === 'image' &&
          part.ref.attachment.blob
        ) {
          images.push({
            mimeType: part.ref.attachment.mimeType || 'image/png',
            blob: part.ref.attachment.blob,
          })
        }
      }
      if (text || images.length > 0) {
        all.push({
          role: 'user',
          text,
          runId: `${sessionId}:ordinal:${turnOrd}`,
          at: entry.at ?? null,
          ...(images.length > 0 ? { images } : {}),
        })
      }
      continue
    }
    if (entry.kind === 'agent') {
      const text = entry.markdown.trim()
      if (text) {
        all.push({
          role: 'assistant',
          text,
          runId: `${sessionId}:ordinal:${Math.max(1, turnOrd)}`,
          at: entry.at ?? null,
        })
      }
    }
  }
  const capped = limit > 0 ? all.slice(-limit) : all
  const totalTurns = Math.max(turnOrd, totalTurnsHint ?? 0)
  const itemCount = hasOlderPages && baseTurnOrd > 0 ? baseTurnOrd * 2 + all.length : all.length
  return { messages: capped, itemCount, turnCount: totalTurns }
}

function resolveStartOptions(
  agentId: AgentId,
  model?: string,
  mode?: string,
): Record<string, string | boolean> {
  const options: Record<string, string | boolean> = {}
  if (model) options.model = model
  const optionId = modeOptionId(agentId)
  if (optionId !== null) {
    const harness = harnessOf(agentId)
    const requested = mode ?? 'full-access'
    if (requested === 'full-access') {
      if (harness === 'antigravity') options[optionId] = 'dangerously-skip-permissions'
      else if (harness === 'claude-code') options[optionId] = 'bypassPermissions'
      else if (harness === 'codex') options[optionId] = 'agent-full-access'
      else if (harness === 'deepseek') options[optionId] = 'auto'
    } else if (requested === 'read-only') {
      options[optionId] = harness === 'codex' ? 'read-only' : 'default'
    } else if (requested === 'auto') {
      options[optionId] = harness === 'codex' ? 'agent' : 'auto'
    } else {
      options[optionId] = requested
    }
  }
  return options
}

export function createHostLocalApi(
  options: { userDataPath: string; appVersion: string },
  defaultAgent: () => AgentId | null,
  agents: AgentManager,
  projects: Projects,
  sessions: SessionManager,
  bots: BotManager,
  onListeningChange: (port: number | null) => void,
  log: LogFn,
): LocalApiService {
  const deps: HostLocalApiDeps = {
    userDataPath: options.userDataPath,
    appVersion: options.appVersion,
    defaultAgent,
    agents,
    projects,
    sessions,
    bots,
    onListeningChange,
    log,
  }

  const readSession = async (sessionId: string, limit = 16): Promise<LocalSessionDetail | null> => {
    const lookup = sessions.summaryLookup(sessionId)
    if (!lookup.summary) return null
    let snapshot
    try {
      snapshot = await sessions.snapshot(sessionId, undefined, 'refs', false)
    } catch (error) {
      if (error instanceof HostError && error.code === 'not_found') return null
      throw error
    }
    let entries: ThreadEntry[] = [...snapshot.entries]
    let older: number | null = snapshot.older
    let totalTurnsHint: number | null = null
    if (older !== null) {
      const outline = await sessions.outline(sessionId).catch(() => null)
      if (outline) totalTurnsHint = outline.entries.length
      let pagesFetched = 0
      while (older !== null && pagesFetched < MAX_HISTORY_PAGES) {
        if (extractMessages(sessionId, entries, 0, null, false).messages.length >= limit) break
        const pageResult: OlderPage | null = await sessions
          .page(sessionId, older, undefined, 'refs', false)
          .catch(() => null)
        if (!pageResult || pageResult.entries.length === 0) break
        entries = [...pageResult.entries, ...entries]
        older = pageResult.older
        pagesFetched += 1
      }
    }
    const extracted = extractMessages(sessionId, entries, limit, totalTurnsHint, older !== null)
    return {
      session: lookup.summary,
      messages: extracted.messages,
      itemCount: extracted.itemCount,
      turnCount: extracted.turnCount,
    }
  }

  const sendSession = async (
    sessionId: string,
    prompt: string,
    now = false,
    images?: readonly LocalImageInput[],
  ): Promise<LocalSendResult> => {
    sessions.assertUserWritable(sessionId)
    const outlineBefore = await sessions.outline(sessionId).catch(() => null)
    const beforeTurns = outlineBefore ? outlineBefore.entries.length : 0
    const content = buildUserContent(prompt, images)
    const result = await sessions.sendWithOptionalUnarchive(sessionId, true, () =>
      sessions.queue(sessionId, content),
    )
    let delivered: LocalSendResult['delivered'] = result.itemId ? 'queued' : 'sent'
    if (result.itemId && now) {
      try {
        await sessions.steer(sessionId, result.itemId)
        delivered = 'steered'
      } catch {
        delivered = 'queued'
      }
    }
    return {
      sessionId,
      delivered,
      runId: `${sessionId}:ordinal:${beforeTurns + 1}`,
    }
  }

  return new LocalApiService({
    userDataPath: deps.userDataPath,
    appVersion: deps.appVersion,
    defaultAgent: deps.defaultAgent,
    agents: () => agents.list(),
    projects: () => projects.listScanned(),
    addProject: (folderPath) => projects.add(folderPath, { own: true }),
    listSessions: (projectPath) => sessions.list(projectPath),
    readSession,
    startSession: async (params) => {
      const options = resolveStartOptions(params.agentId, params.model, params.mode)
      const summary = await sessions.create({
        agentId: params.agentId,
        projectPath: params.projectPath,
        options,
        prompt: [{ type: 'text', text: params.prompt }],
        ...(params.title === undefined ? {} : { title: params.title }),
      })
      return { session: summary, runId: `${summary.id}:ordinal:1` }
    },
    sendSession,
    sendBotMain: async (botId, prompt, images) => {
      const sent = await bots.sendMain({
        botId,
        text: prompt,
        content: buildUserContent(prompt, images),
      })
      return {
        sessionId: sent.sessionId,
        delivered: 'sent',
        runId: `${sent.sessionId}:ordinal:1`,
      }
    },
    cancelSession: (sessionId) => sessions.cancel(sessionId),
    archiveSession: (sessionId) => sessions.archive(sessionId),
    listBots: async () => (await bots.list()).bots,
    createBotChat: async ({ botId, title, prompt, images }) => {
      const { chatId, bot } = await bots.newChat(botId)
      const cleanTitle = title?.trim()
      if (cleanTitle) {
        await bots.renameChat(botId, chatId, cleanTitle).catch(() => undefined)
      }
      const cleanPrompt = prompt?.trim() ?? ''
      const hasImages = Boolean(images && images.length > 0)
      if (cleanPrompt || hasImages) {
        const sent = await bots.sendChat({
          botId,
          chatId,
          text: cleanPrompt,
          content: buildUserContent(cleanPrompt, images),
        })
        const createdChat = sent.bot.chats?.find((c) => c.id === chatId)
        return {
          botId,
          chatId,
          sessionId: sent.sessionId,
          title: createdChat?.title || cleanTitle || '',
        }
      }
      const createdChat = bot.chats?.find((c) => c.id === chatId)
      return {
        botId,
        chatId,
        sessionId: createdChat?.sessionId ?? null,
        title: createdChat?.title || cleanTitle || '',
      }
    },
    onListeningChange: deps.onListeningChange,
    log: deps.log,
  })
}

export function localApiHandlers(
  localApi: LocalApiService,
): Pick<Handlers, Extract<HostMethod, `localApi.${string}`>> {
  return {
    'localApi.status': () => localApi.status(),
    'localApi.save': (input) => localApi.save(input),
    'localApi.rotateToken': () => localApi.rotateToken(),
  }
}
