// An account at cue, through its public API. Each assistant of the account has one conversation,
// so in Kettu they are the account's conversations.

import {
  EXTERNAL_ABILITIES,
  type ExternalConversation,
  type ExternalSubtask,
} from '@shared/external-bots'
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
import { isPrivateDnsError } from '../../marketplace/mcp-fetch'
import { isPublicHost } from '../../plugin-runtime/public-address'
import type { CueApi } from './api'
import { cueAnswer, readCueEvents } from './events'

/** The API's name for the main task of the account's first assistant. */
const MAIN_TASK = 'agent-default-main_task'
const MAX_IMAGE = 20 * 1024 * 1024
const MAX_FILE = 20 * 1024 * 1024
const FILE_TIMEOUT_MS = 60_000
const MAX_FILE_REDIRECTS = 5
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
/** How many tasks an assistant started are shown with their conversation. */
const SUBTASKS = 20
/** They change slowly, and each look counts against the reads the API takes. */
const SUBTASKS_MS = 6_000
/** What a subtask did takes a read of its own, so a long history is filled in bit by bit. */
const SUBTASK_READS = 4
const SUBTASK_EVENTS = 60
const SUBTASK_STEPS = 12
const STEP_CHARS = 400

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
  /** What each subtask did, as of the state it was read in. */
  private readonly steps = new Map<string, { of: string; steps: ExternalSubtask['steps'] }>()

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
      return [{ id, agent, title: text(item.nickname) ?? text(item.about) ?? '', updatedAt: null }]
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
    const tasks = await this.subtasks(conversation, read)
    return tasks.length > 0 ? { ...read, messages: inOrder([...read.messages, ...tasks]) } : read
  }

  async send(conversation: string | null, message: ExternalSend): Promise<ExternalSent> {
    const target = conversation ?? MAIN_CONVERSATION
    const images = message.images.map((image, index): Json => {
      if (image.data.length > MAX_IMAGE)
        throw new ExternalError('refused', 'The image is too large')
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

  /** A file of an answer lies at a public HTTPS address of its own, which gets no key. */
  async file(source: string): Promise<Buffer> {
    let current = parsePublicFileUrl(source)
    const abort = new AbortController()
    const timeout = setTimeout(
      () => abort.abort(new ExternalError('unreachable', 'File download timed out')),
      FILE_TIMEOUT_MS,
    )
    timeout.unref?.()
    try {
      for (let hops = 0; ; hops++) {
        let response: Response
        try {
          response = await this.fetch(current, {
            redirect: 'manual',
            signal: abort.signal,
          })
        } catch (error) {
          if (error instanceof ExternalError) throw error
          if (
            isPrivateDnsError(error) ||
            (error instanceof Error && error.name === 'McpEndpointError')
          ) {
            throw new ExternalError('refused', 'Not a permitted file address')
          }
          throw new ExternalError('unreachable', (error as Error).message)
        }
        const location = response.headers.get('location')
        if (REDIRECT_STATUSES.has(response.status) && location !== null) {
          void response.body?.cancel()
          if (hops >= MAX_FILE_REDIRECTS) {
            throw new ExternalError('refused', 'Too many redirects')
          }
          current = parsePublicFileUrl(location, current.href)
          continue
        }
        if (!response.ok) {
          void response.body?.cancel()
          throw new ExternalError('not_found', `Status ${response.status}`)
        }
        const announced = Number(response.headers.get('content-length') ?? 0)
        if (Number.isFinite(announced) && announced > MAX_FILE) {
          void response.body?.cancel()
          abort.abort()
          throw new ExternalError('refused', 'The file is too large')
        }
        return await readBoundedBody(response, MAX_FILE, abort)
      }
    } finally {
      clearTimeout(timeout)
    }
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

  /** The tasks the assistant started since the oldest message shown. */
  private async subtasks(conversation: string, read: ExternalRead): Promise<ExternalMessage[]> {
    const agent =
      this.agents.get(conversation) ??
      (conversation === MAIN_CONVERSATION ? 'agent-default' : undefined)
    const from = read.messages.find((message) => message.at !== null)?.at
    if (!agent || from == null) return []
    const tasks = (await this.startedBy(agent)).filter((task) => {
      const at = time(task.created_at)
      return text(task.id) !== null && at !== null && at >= from && task.status !== 'deleted'
    })
    await this.readSteps(tasks)
    return tasks.flatMap((task): ExternalMessage[] => {
      const id = text(task.id)
      if (!id) return []
      const status =
        task.status === 'error' ? 'failed' : task.status === 'stopped' ? 'completed' : 'in_progress'
      const title = text(task.title) ?? ''
      return [
        {
          id: `task:${id}`,
          at: time(task.created_at),
          kind: 'subtask',
          title,
          status,
          subtask: { title, at: time(task.updated_at), steps: this.steps.get(id)?.steps ?? [] },
        },
      ]
    })
  }

  /** Reads what the tasks did that changed since they were last read, the latest ones first. */
  private async readSteps(tasks: readonly Json[]): Promise<void> {
    const stateOf = (task: Json): string => `${text(task.status)} ${time(task.updated_at)}`
    const changed = tasks
      .filter((task) => this.steps.get(text(task.id) ?? '')?.of !== stateOf(task))
      .sort((a, b) => (time(b.created_at) ?? 0) - (time(a.created_at) ?? 0))
      .slice(0, SUBTASK_READS)
    await Promise.all(
      changed.map(async (task) => {
        const id = text(task.id) ?? ''
        const query = { task_id: id, limit: String(SUBTASK_EVENTS), order: 'desc', verbose: 'true' }
        const answer = await this.api.get('task.listMessages', query).catch(() => null)
        if (answer) this.steps.set(id, { of: stateOf(task), steps: stepsOf(list(answer.messages)) })
      }),
    )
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

/** What a subtask said on the way; for one that said nothing, the tools it used. */
function stepsOf(events: readonly Json[]): ExternalSubtask['steps'] {
  const { messages } = readCueEvents(events, new Map())
  const said = messages.flatMap((message) =>
    message.kind === 'agent' || message.kind === 'error' ? [message] : [],
  )
  const steps =
    said.length > 0
      ? said.map(({ at, text: words }) => ({ at, text: words }))
      : messages.flatMap((one) => (one.kind === 'step' ? [{ at: one.at, text: one.title }] : []))
  return steps
    .map(({ at, text: words }) => ({ at, text: words.replace(/\s+/g, ' ').trim() }))
    .filter((step) => step.text !== '')
    .slice(-SUBTASK_STEPS)
    .map(({ at, text: words }) => ({
      at,
      text: words.length > STEP_CHARS ? `${words.slice(0, STEP_CHARS)}\u2026` : words,
    }))
}

const inOrder = (messages: ExternalMessage[]): ExternalMessage[] =>
  messages
    .map((message, index) => ({ message, index }))
    .sort((a, b) => (a.message.at ?? 0) - (b.message.at ?? 0) || a.index - b.index)
    .map(({ message }) => message)

function parsePublicFileUrl(source: string, base?: string): URL {
  const url = base ? URL.parse(source, base) : URL.parse(source)
  if (
    !url ||
    url.protocol !== 'https:' ||
    !isPublicHost(url.hostname) ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new ExternalError('refused', 'Not a permitted file address')
  }
  return url
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
  abort: AbortController,
): Promise<Buffer> {
  if (!response.body) {
    const data = Buffer.from(await response.arrayBuffer())
    if (data.length > maxBytes) throw new ExternalError('refused', 'The file is too large')
    return data
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        abort.abort()
        throw new ExternalError('refused', 'The file is too large')
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks, total)
  } finally {
    reader.releaseLock()
  }
}
