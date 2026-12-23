// The four protocols `models.ask` speaks to a model provider, each against a server that answers
// as one of its kind does.

import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { ModelProvider, ProviderProtocol } from '@shared/providers'
import { createHttpOpener } from './http-open'
import { askProvider, type ModelQuestion } from './model-request'

const KEY = 'provider-key-0123456789'
const QUESTION: ModelQuestion = {
  system: 'Be short.',
  messages: [
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Hello' },
    { role: 'user', content: 'And?' },
  ],
  maxTokens: 50,
}

interface Case {
  path: string
  auth: [string, string]
  events: object[]
  asked: object
}

const CASES: Record<ProviderProtocol, Case> = {
  anthropic: {
    path: '/v1/messages',
    auth: ['x-api-key', KEY],
    events: [
      {
        type: 'message_start',
        message: { usage: { input_tokens: 10, cache_read_input_tokens: 4 } },
      },
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Hm' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'So ' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'far' } },
      { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 6 } },
    ],
    asked: { system: 'Be short.', max_tokens: 50, messages: QUESTION.messages },
  },
  chat: {
    path: '/v1/chat/completions',
    auth: ['authorization', `Bearer ${KEY}`],
    events: [
      { choices: [{ delta: { role: 'assistant', content: 'So ' } }] },
      { choices: [{ delta: { content: 'far' }, finish_reason: 'length' }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 14,
          completion_tokens: 6,
          prompt_tokens_details: { cached_tokens: 4 },
        },
      },
    ],
    asked: {
      max_tokens: 50,
      messages: [{ role: 'system', content: 'Be short.' }, ...QUESTION.messages],
    },
  },
  responses: {
    path: '/v1/responses',
    auth: ['authorization', `Bearer ${KEY}`],
    events: [
      { type: 'response.output_text.delta', delta: 'So ' },
      { type: 'response.output_text.delta', delta: 'far' },
      {
        type: 'response.incomplete',
        response: {
          usage: {
            input_tokens: 14,
            output_tokens: 6,
            input_tokens_details: { cached_tokens: 4 },
          },
        },
      },
    ],
    asked: { instructions: 'Be short.', max_output_tokens: 50, store: false },
  },
  gemini: {
    path: '/v1beta/models/small:streamGenerateContent?alt=sse',
    auth: ['x-goog-api-key', KEY],
    events: [
      { candidates: [{ content: { parts: [{ text: 'Hm', thought: true }, { text: 'So ' }] } }] },
      {
        candidates: [{ content: { parts: [{ text: 'far' }] }, finishReason: 'MAX_TOKENS' }],
        usageMetadata: {
          promptTokenCount: 14,
          candidatesTokenCount: 6,
          cachedContentTokenCount: 4,
        },
      },
    ],
    asked: { generationConfig: { maxOutputTokens: 50 } },
  },
}

describe('asking a model provider', () => {
  const servers: Server[] = []
  afterEach(() => {
    for (const server of servers.splice(0)) server.close()
  })

  async function ask(
    protocol: ProviderProtocol,
    answers: { status: number; body: string }[],
    signal = AbortSignal.timeout(10_000),
  ) {
    const seen: { url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }[] = []
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk: Buffer) => (body += chunk.toString()))
      request.on('end', () => {
        const { status, body: text } = answers[Math.min(seen.length, answers.length - 1)]!
        const sent = JSON.parse(body) as Record<string, unknown>
        seen.push({ url: request.url!, headers: request.headers, body: sent })
        response.writeHead(status, { 'content-type': 'text/event-stream' })
        response.end(text)
      })
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const model = { id: 'small', contextWindow: null, price: null, enabled: true, source: 'custom' }
    const provider = {
      id: 'mine',
      name: 'Mine',
      endpoints: {
        [protocol]: `${base}${{ gemini: '/v1beta', anthropic: '' }[protocol as string] ?? '/v1'}`,
      },
      authKind: protocol === 'anthropic' ? 'x-api-key' : 'bearer',
      headers: {},
      isLocal: true,
      models: [model],
    } as unknown as ModelProvider
    const pieces: string[] = []
    const reply = askProvider({
      open: createHttpOpener(),
      provider,
      key: KEY,
      model: provider.models[0]!,
      custom: true,
      question: QUESTION,
      onText: (text) => pieces.push(text),
      signal,
    })
    return { reply, pieces, seen }
  }

  const stream = (events: object[]) => ({
    status: 200,
    body: events.map((event) => `event: x\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join(''),
  })

  it.each(Object.entries(CASES) as [ProviderProtocol, Case][])(
    'speaks %s',
    async (protocol, { path, auth, events, asked }) => {
      const { reply, pieces, seen } = await ask(protocol, [stream(events)])
      expect(await reply).toMatchObject({
        text: 'So far',
        truncated: true,
        tokens: { input: 10, output: 6, cacheRead: 4 },
      })
      expect(pieces).toEqual(['So ', 'far'])
      expect(seen[0]).toMatchObject({ url: path, body: asked, headers: { [auth[0]]: auth[1] } })
      expect(seen[0]!.body).not.toHaveProperty('tools')
    },
  )

  it('asks again where a server takes the limit under its newer name', async () => {
    const refusal = { error: { message: "Use 'max_completion_tokens' instead." } }
    const { reply, seen } = await ask('chat', [
      { status: 400, body: JSON.stringify(refusal) },
      stream(CASES.chat.events),
    ])
    expect((await reply).text).toBe('So far')
    expect(seen[1]!.body).toMatchObject({ max_completion_tokens: 50 })
    expect(seen[1]!.body).not.toHaveProperty('max_tokens')
  })

  it('says why a provider refused, without the key it was sent', async () => {
    const error = { error: { message: `The key ${KEY} is not valid` } }
    const { reply } = await ask('chat', [{ status: 401, body: JSON.stringify(error) }])
    const message = await reply.then(
      () => '',
      (refused: Error) => refused.message,
    )
    expect(message).toContain('Mine answered 401: The key')
    expect(message).not.toContain(KEY)
  })
})
