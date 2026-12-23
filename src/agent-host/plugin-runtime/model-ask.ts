// `models.ask`: one question to a model, with no tools. By default it goes where Kettu's own small
// questions go, to the light model of an agent that can answer with no tools at all; the plugin
// may name one of the user's model providers instead, which is then asked directly.

import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { harnessOf } from '@shared/agents'
import { pluginProvider } from '@shared/plugin-additions'
import { PLUGIN_MODEL_DELTA_EVENT } from '@shared/plugin-events'
import { PLUGIN_MODEL_WAIT_MS } from '@shared/plugin-host'
import {
  defaultProviderModelId,
  offeredProviderModels,
  type ModelProvider,
  type ProviderModel,
} from '@shared/providers'
import type { AgentId, TokenTotals } from '@shared/thread'
import { pluginProject } from '@shared/usage'
import { answerJson } from '../artifacts/runtime/sample-capability'
import type { CollectedTurn } from '../connection'
import { QUESTION_HARNESSES } from '../host/helpers'
import type { PluginHostParts } from '../host/plugin-domains'
import {
  HiddenLightExecutionError,
  HiddenLightTargetError,
  inspectLightAgent,
  runHiddenLightTask,
} from '../light-model'
import { modelRefusal, RefusedLightModels } from '../light-refusals'
import { askSmallModelWithModel, SMALL_MODEL, SMALL_MODELS_ASKED } from '../outline-titles'
import { providerOwner } from '../providers/light-launches'
import { NON_CHAT_MODEL_RE } from '../providers/probe'
import { recordHidden } from '../usage/record'
import { flag, oneOf, options, optionalText, whole } from './args'
import type { PluginCallContext } from './call'
import type { PluginLives } from './lives'
import {
  askProvider,
  MODEL_ANSWER_CHARS,
  type ModelMessage,
  type ModelQuestion,
} from './model-request'
import { addedServer } from './network'

const TEXT_CHARS = 1_000_000
const MESSAGES_MAX = 500
const SCHEMA_CHARS = 100_000
const ID_CHARS = 100
/** Past this long without an answer the question is given up, a wait for its turn included. */
const TIMEOUT_MS = PLUGIN_MODEL_WAIT_MS - 10_000
/** How long the light model may be silent. */
const IDLE_MS = 120_000
/** Questions of one plugin the models work on at once; the others wait their turn. */
const AT_ONCE = 4
/** Text that comes in within this long goes to the script together. */
const DELTA_MS = 50

const JSON_INSTRUCTION =
  'Answer with only a JSON value, with no other text and no code fence around it.'

interface Ask {
  question: ModelQuestion
  json: boolean
  provider: string | null
  model: string | null
  /** Names the `models.delta` events; null when the answer comes whole. */
  stream: string | null
}

export interface ModelAnswer {
  text: string
  /** What the text holds, when JSON was asked for. */
  json?: unknown
  /** The model that answered; null when its agent does not say. */
  model: string | null
  /** The model provider asked, or the agent whose light model it was. */
  provider: string | null
  agent: AgentId | null
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number } | null
  truncated: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messagesOf(value: unknown): ModelMessage[] {
  const wrong = new Error(
    `messages must be a list of 1 to ${MESSAGES_MAX} { role, content }, the role "user" or ` +
      '"assistant" and the last one of the user',
  )
  if (!Array.isArray(value) || value.length === 0 || value.length > MESSAGES_MAX) throw wrong
  const messages = value.map((item: unknown): ModelMessage => {
    if (!isRecord(item) || typeof item.content !== 'string' || item.content.trim() === '') {
      throw wrong
    }
    if (item.role !== 'user' && item.role !== 'assistant') throw wrong
    return { role: item.role, content: item.content }
  })
  if (messages.at(-1)!.role !== 'user') throw wrong
  return messages
}

/** What a script asks, checked. */
export function askOf(input: unknown): Ask {
  const o = options(
    input,
    [
      'prompt',
      'messages',
      'system',
      'format',
      'schema',
      'model',
      'provider',
      'maxTokens',
      'stream',
      'id',
    ],
    'The question',
  )
  if ((o.prompt === undefined) === (o.messages === undefined)) {
    throw new Error('Give either prompt or messages')
  }
  const prompt = optionalText(o, 'prompt', TEXT_CHARS)
  const messages: ModelMessage[] =
    prompt === undefined ? messagesOf(o.messages) : [{ role: 'user', content: prompt }]
  const json = oneOf(o, 'format', ['text', 'json'] as const) === 'json'
  let system = optionalText(o, 'system', TEXT_CHARS) ?? null
  if (o.schema !== undefined && (!json || !isRecord(o.schema))) {
    throw new Error('schema must be a JSON Schema object, together with format "json"')
  }
  if (json) {
    const schema = o.schema === undefined ? null : JSON.stringify(o.schema)
    if (schema !== null && schema.length > SCHEMA_CHARS) {
      throw new Error(`schema may be at most ${SCHEMA_CHARS} characters of JSON`)
    }
    const wanted = schema === null ? '' : ` It must fit this JSON Schema: ${schema}`
    system = [...(system === null ? [] : [system]), JSON_INSTRUCTION + wanted].join('\n\n')
  }
  const provider = optionalText(o, 'provider', 128) ?? null
  const model = optionalText(o, 'model', 256) ?? null
  if (model !== null && provider === null) {
    throw new Error(
      'model goes with provider, an id of providers.list; leave both out for the light model',
    )
  }
  const maxTokens = whole(o, 'maxTokens', 1, 1_000_000, 0)
  const id = optionalText(o, 'id', ID_CHARS) ?? null
  const stream = flag(o, 'stream')
  if (stream && id === null) {
    throw new Error('With stream, give an id: the "models.delta" events carry it')
  }
  return {
    question: { system, messages, maxTokens: maxTokens === 0 ? null : maxTokens },
    json,
    provider,
    model,
    stream: stream ? id : null,
  }
}

/** A conversation as the one prompt an agent takes. */
export function onePrompt({ system, messages }: ModelQuestion): string {
  const only = messages.length === 1 ? messages[0]!.content : null
  if (system === null && only !== null) return only
  const parts = system === null ? [] : [`<instructions>\n${system}\n</instructions>`]
  if (only !== null) parts.push(only)
  else {
    for (const { role, content } of messages) parts.push(`<${role}>\n${content}\n</${role}>`)
    parts.push('Write the next answer of the assistant, with no tag around it.')
  }
  return parts.join('\n\n')
}

/** Gives the text of an answer to the script as it comes, a little at a time. */
class Deltas {
  private text = ''
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly tell: ((text: string) => void) | null) {}

  add(text: string): void {
    if (!this.tell) return
    this.text += text
    this.timer ??= setTimeout(() => this.flush(), DELTA_MS)
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.text !== '') this.tell?.(this.text)
    this.text = ''
  }
}

/** Lets a few of a plugin's questions run at once and has the others wait. */
class Turns {
  private readonly running = new Map<string, number>()
  private readonly waiting = new Map<string, Set<() => void>>()

  async take<T>(pluginId: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    while ((this.running.get(pluginId) ?? 0) >= AT_ONCE) {
      const queue = this.waiting.get(pluginId) ?? new Set()
      this.waiting.set(pluginId, queue)
      await new Promise<void>((resolve) => {
        const go = (): void => {
          queue.delete(go)
          signal.removeEventListener('abort', go)
          resolve()
        }
        queue.add(go)
        signal.addEventListener('abort', go, { once: true })
      })
      signal.throwIfAborted()
    }
    this.running.set(pluginId, (this.running.get(pluginId) ?? 0) + 1)
    try {
      return await run()
    } finally {
      this.running.set(pluginId, this.running.get(pluginId)! - 1)
      this.waiting.get(pluginId)?.values().next().value?.()
    }
  }
}

function usageOf(tokens: TokenTotals | null): ModelAnswer['usage'] {
  if (!tokens) return null
  return {
    input: tokens.input,
    output: tokens.output,
    cacheRead: tokens.cacheRead ?? 0,
    cacheWrite: tokens.cacheWrite ?? 0,
  }
}

/**
 * The models of a provider to ask, in order: the small ones not refused before, and last the one
 * it starts with; none when it offers none that chats.
 */
function lightModels(provider: ModelProvider, refused: ReadonlySet<string>): ProviderModel[] {
  const models = offeredProviderModels(provider).filter((m) => !NON_CHAT_MODEL_RE.test(m.id))
  const small = models.filter(
    (m) => (SMALL_MODEL.test(m.name ?? '') || SMALL_MODEL.test(m.id)) && !refused.has(m.id),
  )
  return [...new Set([...small.slice(0, SMALL_MODELS_ASKED), ...models.slice(0, 1)])]
}

function ready(provider: ModelProvider): boolean {
  if (provider.disabled || provider.key.unconfirmed) return false
  return provider.key.set || provider.authKind === 'none' || provider.isLocal
}

export class ModelAsk {
  private readonly turns = new Turns()
  private readonly refused = new RefusedLightModels()

  constructor(
    private readonly parts: () => PluginHostParts,
    private readonly lives: PluginLives,
  ) {}

  ask(context: PluginCallContext, input: unknown): Promise<ModelAnswer> {
    const asked = askOf(input)
    const { pluginId } = context
    // Named wrong, it fails before it waits for its turn.
    if (asked.provider !== null) this.named(asked.provider, asked.model)
    const signal = AbortSignal.any([this.lives.signal(pluginId), AbortSignal.timeout(TIMEOUT_MS)])
    return this.turns.take(pluginId, signal, async () => {
      const { stream } = asked
      const deltas = new Deltas(
        stream === null
          ? null
          : (text) => this.parts().tell(pluginId, PLUGIN_MODEL_DELTA_EVENT, { id: stream, text }),
      )
      const answer =
        asked.provider !== null
          ? await this.provider(
              context,
              this.named(asked.provider, asked.model),
              asked.question,
              deltas,
              signal,
            )
          : await this.light(context, asked.question, deltas, signal)
      deltas.flush()
      if (!asked.json) return answer
      const json = answerJson(answer.text)
      if (json === undefined) {
        throw new Error(
          answer.truncated
            ? 'The answer stopped at its limit before the JSON was whole; ask for less, or allow more with maxTokens'
            : 'The model did not answer with JSON',
        )
      }
      return { ...answer, json }
    })
  }

  /** The provider and model a script names, or an error that says which of them is wrong. */
  private named(
    id: string,
    model: string | null,
  ): { provider: ModelProvider; model: ProviderModel } {
    const provider = this.parts().providers.get(id)
    if (!provider) {
      throw new Error(`No model provider has the id "${id}"; providers.list gives the ids`)
    }
    if (provider.disabled) throw new Error(`The user switched ${provider.name} off`)
    if (!ready(provider)) throw new Error(`${provider.name} has no key yet`)
    const wanted = model ?? defaultProviderModelId(provider)
    const found = offeredProviderModels(provider).find((item) => item.id === wanted)
    if (!found) {
      throw new Error(
        wanted === ''
          ? `${provider.name} offers no model`
          : `${provider.name} does not offer the model "${wanted}"`,
      )
    }
    return { provider, model: found }
  }

  /** The light model, of an agent that answers with no tools, else a small one of a provider. */
  private async light(
    context: PluginCallContext,
    question: ModelQuestion,
    deltas: Deltas,
    signal: AbortSignal,
  ): Promise<ModelAnswer> {
    const parts = this.parts()
    const { agents, light, log } = parts
    const { pluginId } = context
    const dir = path.join(parts.userDataPath, 'agent-reports')
    const used: { turn: CollectedTurn | null } = { turn: null }
    try {
      const { target, value } = await runHiddenLightTask({
        setting: parts.settings.lightModel,
        preferredAgentId: light.preferred(),
        candidates: light.candidates(),
        // What a plugin writes must not have an agent read files or run commands for it.
        inspect: (agentId) =>
          QUESTION_HARNESSES.has(harnessOf(agentId)) ? inspectLightAgent(agents, agentId) : null,
        ensureReady: (agentId) => agents.ensureReady(agentId),
        agentName: (agentId) => agents.name(agentId),
        log: (line) => log('warn', line),
        run: async (runtime, target) => {
          signal.throwIfAborted()
          await mkdir(dir, { recursive: true })
          return light.withProvider(target, (providerLaunch) =>
            askSmallModelWithModel(
              {
                ...runtime,
                used: (turn, sessionId) => {
                  used.turn = turn
                  this.count(pluginId, target.agentId, turn, sessionId)
                },
              },
              {
                dir,
                model: target.model,
                prompt: onePrompt(question),
                name: 'the question of a plugin',
                log: (line) => log('warn', line),
                timeoutMs: IDLE_MS,
                maxTimeoutMs: TIMEOUT_MS,
                signal,
                ...(providerLaunch ? { providerLaunch } : {}),
              },
            ),
          )
        },
      })
      const name = agents.name(target.agentId)
      const model = value.model ?? used.turn?.model ?? null
      this.report(context, `${name}${model ? ` · ${model}` : ''}`, used.turn?.tokens ?? null)
      const whole = value.messages.join('\n\n')
      const text = whole.slice(0, MODEL_ANSWER_CHARS)
      deltas.add(text)
      return {
        text,
        model,
        provider: null,
        agent: target.agentId,
        usage: usageOf(used.turn?.tokens ?? null),
        truncated: text.length < whole.length,
      }
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof HiddenLightExecutionError) {
        throw new Error(`${agents.name(error.agentId)} could not answer: ${error.message}`, {
          cause: error,
        })
      }
      if (!(error instanceof HiddenLightTargetError)) throw error
      const other = this.anyProvider(pluginId)
      if (!other) {
        throw new Error(
          'No model can answer yet. The user has to set up Claude Code, or add a model provider in ' +
            'Settings › Model providers',
          { cause: error },
        )
      }
      return this.lightProvider(context, other, question, deltas, signal)
    }
  }

  /** Asks a small model of the provider, and the next one when its account cannot use that. */
  private async lightProvider(
    context: PluginCallContext,
    { provider, models }: { provider: ModelProvider; models: ProviderModel[] },
    question: ModelQuestion,
    deltas: Deltas,
    signal: AbortSignal,
  ): Promise<ModelAnswer> {
    const refused = this.refused.of('plugin', providerOwner(provider))
    const [model, ...others] = models as [ProviderModel, ...ProviderModel[]]
    try {
      return await this.provider(context, { provider, model }, question, deltas, signal)
    } catch (error) {
      const reason = modelRefusal(error)
      if (reason === null || others.length === 0) throw error
      signal.throwIfAborted()
      refused.add(model.id)
      this.parts().log(
        'warn',
        `The lightweight model "${model.id}" was refused for the question of a plugin (${reason}); asking "${others[0]!.id}" instead`,
      )
      return this.lightProvider(context, { provider, models: others }, question, deltas, signal)
    }
  }

  /** A provider to ask when no agent can answer, but none another plugin brought. */
  private anyProvider(
    pluginId: string,
  ): { provider: ModelProvider; models: ProviderModel[] } | null {
    for (const provider of this.parts().providers.list()) {
      const owner = pluginProvider(provider.id)
      if (!ready(provider) || (owner !== null && owner.pluginId !== pluginId)) continue
      const models = lightModels(provider, this.refused.of('plugin', providerOwner(provider)))
      if (models.length > 0) return { provider, models }
    }
    return null
  }

  private async provider(
    context: PluginCallContext,
    { provider, model }: { provider: ModelProvider; model: ProviderModel },
    question: ModelQuestion,
    deltas: Deltas,
    signal: AbortSignal,
  ): Promise<ModelAnswer> {
    const { http, providers } = this.parts()
    const target = `${provider.name} · ${model.name ?? model.id}`
    let tokens: TokenTotals | null = null
    try {
      const reply = await askProvider({
        open: http,
        provider,
        key: providers.getSecretKey(provider.id),
        model,
        custom: this.custom(provider),
        question,
        onText: (text) => deltas.add(text),
        signal,
      })
      tokens = reply.tokens
      const turn = { texts: [], tokens, model: model.id, durationMs: 0 }
      this.count(context.pluginId, 'plugin', turn, provider.id)
      return {
        text: reply.text,
        model: model.id,
        provider: provider.id,
        agent: null,
        usage: usageOf(tokens),
        truncated: reply.truncated,
      }
    } finally {
      this.report(context, target, tokens)
    }
  }

  /**
   * Whether a provider may be on this computer or a private network: one the user added may, and
   * one a plugin added where the user typed the address into that plugin's settings.
   */
  private custom(provider: ModelProvider): boolean {
    const owner = pluginProvider(provider.id)
    if (!owner) return true
    const { customOrigins, plugins } = this.parts()
    const permissions = plugins.permissionsOf(owner.pluginId)
    const origins = customOrigins(owner.pluginId)
    return Object.values(provider.endpoints).every(
      (address) => addedServer(address, permissions, origins).custom,
    )
  }

  private count(pluginId: string, agentId: AgentId, turn: CollectedTurn, sessionId: string): void {
    const project = pluginProject(pluginId)
    this.parts().usage.record(recordHidden(agentId, turn, sessionId, Date.now(), project))
  }

  private report(context: PluginCallContext, target: string, tokens: TokenTotals | null): void {
    context.record?.({ kind: 'model', target, ...(tokens ? { tokens: tokens.total } : {}) })
  }
}
