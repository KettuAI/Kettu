// An account at cue, through its public API. Each assistant of the account has one conversation,
// so in Kettu they are the account's conversations.

import { EXTERNAL_ABILITIES, type ExternalConversation } from '@shared/external-bots'
import {
  ExternalError,
  IMAGE_TYPES,
  list,
  MAIN_CONVERSATION,
  record,
  text,
  time,
  type ExternalAccountInfo,
  type ExternalClient,
  type ExternalMessage,
  type ExternalRead,
  type ExternalSend,
  type ExternalSent,
  type Json,
} from '../types'
import type { CueApi } from './api'
import { cueAnswer, readCueEvents } from './events'

/** The API's name for the main task of the account's first assistant. */
const MAIN_TASK = 'agent-default-main_task'
const MAX_IMAGE = 20 * 1024 * 1024
const MAX_FILE = 20 * 1024 * 1024
/** How many tasks an assistant started are shown with their conversation. */
const SUBTASKS = 20
/** They change slowly, and each look counts against the reads the API takes. */
const SUBTASKS_MS = 15_000

export class CueClient implements ExternalClient {
  readonly provider = 'cue' as const
  readonly abilities = EXTERNAL_ABILITIES.cue
  // The API takes 100 reads a minute.
  readonly turnPollMs = 2000
  readonly idlePollMs = 45_000
  private readonly askTypes = new Map<string, string>()
  /** Each conversation's assistant, by the task it is. */
  private readonly agents = new Map<string, string>()
  private readonly started = new Map<string, { at: number; tasks: Json[] }>()

  constructor(
    private readonly api: CueApi,
    private readonly fetch: typeof globalThis.fetch,
  ) {}

  async account(): Promise<ExternalAccountInfo> {
    const answer = await this.api.get('user.me')
    const id = text(answer.user_id)
    if (!id) throw new ExternalError('unreachable', 'cue did not say whose key this is')
    return { id, name: text(answer.name), email: text(answer.email) }
  }

  async conversations(): Promise<ExternalConversation[]> {
    const answer = await this.api.get('agent.list')
    const agents = list(answer.data)
    const main = await this.mainTask(agents)
    const found = agents.flatMap((item): (ExternalConversation & { agent: string })[] => {
      const id = text(item.task_id)
      const agent = text(item.id)
      if (!id || !agent) return []
      this.agents.set(id === main ? MAIN_CONVERSATION : id, agent)
      if (id === main) return []
      return [
        { id, agent, title: text(item.nickname) ?? text(item.about) ?? '', updatedAt: null },
      ]
    })
    return Promise.all(
      found.map(async ({ id, title }) => {
        const task = record(
          (await this.api.get('task.detail', { task_id: id }).catch((): Json => ({}))).task,
        )
        return { id, title, updatedAt: time(task.updated_at) }
      }),
    )
  }

  async read(conversation: string, limit: number): Promise<ExternalRead> {
    const answer = await this.api.get('task.listMessages', {
      task_id: this.task(conversation),
      limit: String(Math.min(200, Math.max(1, limit))),
      order: 'desc',
      verbose: 'true',
    })
    const read = readCueEvents(list(answer.messages), this.askTypes)
    const steps = await this.subtasks(conversation, read)
    return steps.length > 0 ? { ...read, messages: inOrder([...read.messages, ...steps]) } : read
  }

  async send(conversation: string | null, message: ExternalSend): Promise<ExternalSent> {
    const target = conversation ?? MAIN_CONVERSATION
    const images = message.images.map((image, index): Json => {
      if (image.data.length > MAX_IMAGE) throw new ExternalError('refused', 'The image is too large')
      return {
        type: 'file',
        file_data: `data:${image.mimeType};base64,${image.data.toString('base64')}`,
        filename: `image-${index + 1}${IMAGE_TYPES[image.mimeType] ?? '.png'}`,
        mime_type: image.mimeType,
      }
    })
    const words: Json[] = message.text.trim() ? [{ type: 'text', text: message.text }] : []
    const content = images.length > 0 ? [...words, ...images] : message.text
    await this.api
      .post('task.sendMessage', { task_id: this.task(target), message: { content } })
      .catch((error: unknown) => {
        if (error instanceof ExternalError && error.kind === 'unreachable') {
          throw new ExternalError('unknown_outcome', error.message)
        }
        throw error
      })
    return { conversation: target, messageId: null, ref: null }
  }

  async cancel(conversation: string): Promise<void> {
    await this.api.post('task.stop', { task_id: this.task(conversation) })
  }

  async answer(conversation: string, askId: string, optionId: string): Promise<void> {
    await this.api.post('task.confirmAction', {
      task_id: this.task(conversation),
      event_id: askId,
      input: cueAnswer(this.askTypes.get(askId) ?? '', optionId),
    })
  }

  /** A file of an answer lies at an address of its own, which gets no key. */
  async file(source: string): Promise<Buffer> {
    const url = URL.parse(source)
    if (url?.protocol !== 'https:') throw new ExternalError('refused', 'Not a secure address')
    const response = await this.fetch(url, { signal: AbortSignal.timeout(60_000) })
    if (!response.ok) throw new ExternalError('not_found', `Status ${response.status}`)
    const size = Number(response.headers.get('content-length') ?? 0)
    if (size > MAX_FILE) throw new ExternalError('refused', 'The file is too large')
    const data = Buffer.from(await response.arrayBuffer())
    if (data.length > MAX_FILE) throw new ExternalError('refused', 'The file is too large')
    return data
  }

  close(): void {}

  private task(conversation: string): string {
    return conversation === MAIN_CONVERSATION ? MAIN_TASK : conversation
  }

  /** The id of the task `MAIN_TASK` stands for; the first assistant's where cue does not say. */
  private async mainTask(agents: readonly Json[]): Promise<string | null> {
    const answer = await this.api.get('task.detail', { task_id: MAIN_TASK }).catch((): Json => ({}))
    return text(record(answer.task).id) ?? text(agents[0]?.task_id)
  }

  /** The tasks the assistant started since the oldest message shown, one line each. */
  private async subtasks(conversation: string, read: ExternalRead): Promise<ExternalMessage[]> {
    const agent =
      this.agents.get(conversation) ??
      (conversation === MAIN_CONVERSATION ? 'agent-default' : undefined)
    const from = read.messages.find((message) => message.at !== null)?.at
    if (!agent || from == null) return []
    const tasks = await this.startedBy(agent)
    return tasks.flatMap((task): ExternalMessage[] => {
      const id = text(task.id)
      const at = time(task.created_at)
      if (!id || at === null || at < from || task.status === 'deleted') return []
      const status =
        task.status === 'error' ? 'failed' : task.status === 'stopped' ? 'completed' : 'in_progress'
      return [
        {
          id: `task:${id}`,
          at,
          kind: 'step',
          title: text(task.title) ?? '',
          detail: text(task.task_url) ?? '',
          status,
        },
      ]
    })
  }

  private async startedBy(agent: string): Promise<Json[]> {
    const known = this.started.get(agent)
    if (known && Date.now() - known.at < SUBTASKS_MS) return known.tasks
    const query = { scope: 'agent_subtask', agent_id: agent, limit: String(SUBTASKS) }
    const answer = await this.api.get('task.list', query).catch((): Json => ({}))
    const tasks = Array.isArray(answer.data) ? list(answer.data) : (known?.tasks ?? [])
    this.started.set(agent, { at: Date.now(), tasks })
    return tasks
  }
}

const inOrder = (messages: ExternalMessage[]): ExternalMessage[] =>
  messages
    .map((message, index) => ({ message, index }))
    .sort((a, b) => (a.message.at ?? 0) - (b.message.at ?? 0) || a.index - b.index)
    .map(({ message }) => message)
