// One question to a model of a model provider, over http and with no agent between: how
// `models.ask` reaches a provider the plugin names. The answer always comes as a stream, so a slow
// model is not taken for a dead one, and no tools are ever offered to the model.

import { createRedactor } from '@shared/log/redact'
import {
  modelProtocols,
  type ModelProvider,
  type ProviderModel,
  type ProviderProtocol,
} from '@shared/providers'
import type { TokenTotals } from '@shared/thread'
import { AgentRequestError } from '../connection'
import { buildProviderAuthHeaders, inferenceEndpointUrl } from '../providers/probe'
import type { HttpAnswer, HttpExchange, HttpOpener } from './http-open'

/** Characters of an answer kept, which cross to the script in one message. */
export const MODEL_ANSWER_CHARS = 800_000
/** What an answer may hold when the plugin names no `maxTokens` and one has to be sent. */
const DEFAULT_MAX_TOKENS = 8192
const ERROR_BODY_BYTES = 16 * 1024
const EVENT_CHARS = 8 * 1024 * 1024

export interface ModelMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface ModelQuestion {
  system: string | null
  messages: readonly ModelMessage[]
  maxTokens: number | null
}

export interface ModelReply {
  text: string
  tokens: TokenTotals
  /** The answer stopped at a limit and is not whole. */
  truncated: boolean
}

export interface AskProviderRequest {
  open: HttpOpener
  provider: ModelProvider
  /** The provider's key, which goes nowhere but to the provider. */
  key: string | null
  model: ProviderModel
  /** The user typed the address, so it may be on this computer or a private network. */
  custom: boolean
  question: ModelQuestion
  onText(text: string): void
  signal: AbortSignal
}

type Json = Record<string, unknown>

function record(value: unknown): Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {}
}

function list(value: unknown): Json[] {
  return Array.isArray(value) ? value.map(record) : []
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

function requestBody(
  protocol: ProviderProtocol,
  model: ProviderModel,
  question: ModelQuestion,
): Json {
  const { system, messages, maxTokens } = question
  switch (protocol) {
    case 'anthropic':
      return {
        model: model.id,
        stream: true,
        max_tokens: maxTokens ?? Math.min(model.maxOutputTokens ?? DEFAULT_MAX_TOKENS, 32_000),
        ...(system === null ? {} : { system }),
        messages,
      }
    case 'responses':
      return {
        model: model.id,
        stream: true,
        store: false,
        ...(system === null ? {} : { instructions: system }),
        ...(maxTokens === null ? {} : { max_output_tokens: maxTokens }),
        input: messages.map(({ role, content }) => ({
          role,
          content: [{ type: role === 'user' ? 'input_text' : 'output_text', text: content }],
        })),
      }
    case 'gemini':
      return {
        ...(system === null ? {} : { systemInstruction: { parts: [{ text: system }] } }),
        contents: messages.map(({ role, content }) => ({
          role: role === 'user' ? 'user' : 'model',
          parts: [{ text: content }],
        })),
        ...(maxTokens === null ? {} : { generationConfig: { maxOutputTokens: maxTokens } }),
      }
    case 'chat':
      return {
        model: model.id,
        stream: true,
        stream_options: { include_usage: true },
        ...(maxTokens === null ? {} : { max_tokens: maxTokens }),
        messages: [...(system === null ? [] : [{ role: 'system', content: system }]), ...messages],
      }
  }
}

/** What a server that takes the other form of an option says; null when it is about anything else. */
function amended(protocol: ProviderProtocol, body: Json, error: string): Json | null {
  if (protocol !== 'chat') return null
  if (body.max_tokens !== undefined && error.includes('max_completion_tokens')) {
    const { max_tokens: limit, ...rest } = body
    return { ...rest, max_completion_tokens: limit }
  }
  if (body.stream_options !== undefined && error.includes('stream_options')) {
    const rest = { ...body }
    delete rest.stream_options
    return rest
  }
  return null
}

interface Reading {
  text: string
  input: number
  output: number
  thought: number | null
  cacheRead: number | null
  cacheWrite: number | null
  truncated: boolean
}

/** Takes one event of the stream into what was read so far; gives the text it adds. */
function take(protocol: ProviderProtocol, event: Json, into: Reading): string {
  const failed = event.error ?? record(event.response).error
  if (failed) throw new Error(errorText(event) || 'The model provider reported an error')
  switch (protocol) {
    case 'anthropic': {
      const usage = record(event.usage ?? record(event.message).usage)
      if (usage.input_tokens !== undefined) into.input = count(usage.input_tokens)
      if (usage.output_tokens !== undefined) into.output = count(usage.output_tokens)
      if (usage.cache_read_input_tokens !== undefined) {
        into.cacheRead = count(usage.cache_read_input_tokens)
      }
      if (usage.cache_creation_input_tokens !== undefined) {
        into.cacheWrite = count(usage.cache_creation_input_tokens)
      }
      const delta = record(event.delta)
      if (delta.stop_reason === 'max_tokens') into.truncated = true
      return delta.type === 'text_delta' && typeof delta.text === 'string' ? delta.text : ''
    }
    case 'responses': {
      const response = record(event.response)
      const usage = record(response.usage)
      if (usage.input_tokens !== undefined) {
        into.cacheRead = count(record(usage.input_tokens_details).cached_tokens)
        into.input = Math.max(0, count(usage.input_tokens) - into.cacheRead)
        into.output = count(usage.output_tokens)
      }
      if (event.type === 'response.incomplete') into.truncated = true
      return event.type === 'response.output_text.delta' && typeof event.delta === 'string'
        ? event.delta
        : ''
    }
    case 'gemini': {
      const usage = record(event.usageMetadata)
      if (usage.promptTokenCount !== undefined) {
        into.cacheRead = count(usage.cachedContentTokenCount)
        into.input = Math.max(0, count(usage.promptTokenCount) - into.cacheRead)
        into.thought = count(usage.thoughtsTokenCount)
        into.output = count(usage.candidatesTokenCount) + into.thought
      }
      const candidate = list(event.candidates)[0] ?? {}
      if (candidate.finishReason === 'MAX_TOKENS') into.truncated = true
      return list(record(candidate.content).parts)
        .filter((part) => part.thought !== true && typeof part.text === 'string')
        .map((part) => part.text as string)
        .join('')
    }
    case 'chat': {
      const usage = record(event.usage)
      if (usage.prompt_tokens !== undefined) {
        into.cacheRead = count(record(usage.prompt_tokens_details).cached_tokens)
        into.input = Math.max(0, count(usage.prompt_tokens) - into.cacheRead)
        into.output = count(usage.completion_tokens)
      }
      const choice = list(event.choices)[0] ?? {}
      if (choice.finish_reason === 'length') into.truncated = true
      const { content } = record(choice.delta)
      return typeof content === 'string' ? content : ''
    }
  }
}

/** The message in an error's JSON, whatever a provider calls it. */
function errorText(value: unknown): string {
  const body = record(value)
  const error = body.error ?? record(body.response).error ?? body
  if (typeof error === 'string') return error
  const { message, type } = record(error)
  if (typeof message === 'string' && message !== '') return message
  return typeof type === 'string' && type !== 'error' ? type : ''
}

/** What comes in, an error of the connection told as the plugin is told it. */
async function* chunks(answer: HttpAnswer, exchange: HttpExchange): AsyncGenerator<Buffer> {
  try {
    yield* answer.stream as AsyncIterable<Buffer>
  } catch (error) {
    throw exchange.explain(error)
  }
}

/** The `data:` of each server-sent event. */
async function* events(answer: HttpAnswer, exchange: HttpExchange): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let rest = ''
  let data: string[] = []
  for await (const chunk of chunks(answer, exchange)) {
    rest += decoder.decode(chunk, { stream: true })
    if (rest.length > EVENT_CHARS) throw new Error('One event of the answer is too large')
    const lines = rest.split(/\r\n|\n|\r(?!$)/)
    rest = lines.pop()!
    for (const line of lines) {
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
      else if (line === '' && data.length > 0) {
        yield data.join('\n')
        data = []
      }
    }
  }
  if (rest.startsWith('data:')) data.push(rest.slice(5).trimStart())
  if (data.length > 0) yield data.join('\n')
}

async function errorBody(
  answer: HttpAnswer,
  exchange: HttpExchange,
): Promise<{ status: number; text: string }> {
  let text = ''
  for await (const chunk of chunks(answer, exchange)) {
    text += chunk.toString('utf8')
    if (text.length > ERROR_BODY_BYTES) break
  }
  return { status: answer.status, text }
}

/** Asks and gives the whole answer, telling `onText` each piece of it as it comes. */
export async function askProvider(request: AskProviderRequest): Promise<ModelReply> {
  const { open, provider, key, model, custom, question, signal } = request
  const protocol = modelProtocols(provider, model)[0]
  if (!protocol) throw new Error(`${provider.name} has no address for ${model.id}`)
  const secrets = [...(key ? [key] : []), ...Object.values(provider.headers)]
  const redact = createRedactor({ secrets: () => secrets })
  const address = inferenceEndpointUrl(provider.endpoints[protocol]!, protocol, model.id)
  const url = new URL(
    protocol === 'gemini'
      ? address.replace(/:generateContent$/, ':streamGenerateContent?alt=sse')
      : address,
  )
  const headers = {
    ...buildProviderAuthHeaders(
      protocol,
      provider.isLocal && !key ? 'none' : provider.authKind,
      key,
      provider.headers,
    ),
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'accept-encoding': 'identity',
    'user-agent': 'Kettu',
  }

  let body = requestBody(protocol, model, question)
  let answer: HttpAnswer
  let exchange: HttpExchange
  for (;;) {
    exchange = await open({
      url,
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      custom,
      signal,
    })
    answer = await exchange.answer
    if (answer.status >= 200 && answer.status < 300) break
    const { status, text } = await errorBody(answer, exchange)
    const next = status === 400 ? amended(protocol, body, text) : null
    if (next) {
      body = next
      continue
    }
    let detail = ''
    let code: unknown
    try {
      const said: unknown = JSON.parse(text)
      detail = errorText(said)
      code = record(record(said).error).code
    } catch {
      // Not JSON: a proxy's page, which says nothing the status does not.
    }
    const why = redact(detail).slice(0, 500)
    const message = `${provider.name} answered ${status}${why ? `: ${why}` : ''}`
    const data = { status, ...(typeof code === 'string' ? { code } : {}) }
    throw new AgentRequestError('agent_error', message, null, data)
  }

  const reading: Reading = {
    text: '',
    input: 0,
    output: 0,
    thought: null,
    cacheRead: null,
    cacheWrite: null,
    truncated: false,
  }
  let seen = 0
  try {
    for await (const data of events(answer, exchange)) {
      if (data === '[DONE]') continue
      let event: unknown
      try {
        event = JSON.parse(data)
      } catch {
        continue
      }
      seen++
      const text = take(protocol, record(event), reading)
      if (text === '') continue
      reading.text += text
      request.onText(text)
      if (reading.text.length > MODEL_ANSWER_CHARS) {
        reading.truncated = true
        break
      }
    }
  } catch (error) {
    throw new Error(redact((error as Error).message).slice(0, 700), { cause: error })
  } finally {
    answer.stream.destroy()
  }
  if (seen === 0) throw new Error(`${provider.name} did not answer as a stream`)
  const { input, output, thought, cacheRead, cacheWrite } = reading
  return {
    text: reading.text,
    truncated: reading.truncated,
    tokens: {
      total: input + output + (cacheRead ?? 0) + (cacheWrite ?? 0),
      input,
      output,
      thought,
      cacheRead,
      cacheWrite,
    },
  }
}
