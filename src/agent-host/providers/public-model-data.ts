// Cuts the public model lists down to what Kettu uses: how much context a chat model takes, which
// names are image, video, speech, embedding or rerank models, and what the company that makes a
// model says about it. `tools/usage/update-model-facts.mjs` makes the bundled snapshot with it and
// `model-facts-feed.ts` keeps that fresh, so it runs in plain Node too: only types are imported.

import type { ModelReasoningLevel } from '@shared/providers'

/** What a maker says about its own model. */
export interface MakerEntry {
  /** Dollars per million tokens. */
  price?: { input: number; output: number; cacheRead?: number; cacheWrite?: number }
  maxOutput?: number
  reasoning?: boolean
  levels?: readonly ModelReasoningLevel[]
  images?: boolean
}

export interface PublicModelData {
  /** The day the lists were read. */
  asOf: string
  context: Record<string, number>
  models: Record<string, MakerEntry>
  notChat: string[]
}

/** The services on models.dev run by the companies that make the models, whose numbers go first. */
const MAKERS = new Set([
  'alibaba',
  'anthropic',
  'cohere',
  'deepseek',
  'google',
  'meta',
  'minimax',
  'mistral',
  'moonshotai',
  'openai',
  'stepfun',
  'tencent',
  'xai',
  'xiaomi',
  'zai',
  'zhipuai',
])

/** The name models.dev gives a maker's models where it is not that of the maker's own service. */
const MAKER_NAMES: Readonly<Record<string, string>> = { zai: 'zhipuai' }

/** The companies' own services on LiteLLM's list, for models they no longer list on models.dev. */
const LITELLM_MAKERS = new Set<unknown>([
  'anthropic',
  'cohere_chat',
  'deepseek',
  'gemini',
  'minimax',
  'mistral',
  'moonshot',
  'openai',
  'xai',
  'zai',
])

const EFFORT_MAP: Record<Exclude<ModelReasoningLevel, 'none'>, true> = {
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
  ultra: true,
  persistent: true,
}

/** The effort levels the app knows, besides the one for none. */
export const EFFORTS = Object.keys(EFFORT_MAP) as readonly ModelReasoningLevel[]

const CHAT_MODES = new Set<unknown>(['chat', 'responses', 'completion'])
/** Names of models for something else, which the lists often give a text output all the same. */
const MEDIA =
  /image|audio|tts|speech|video|voice|realtime|transcri|whisper|embed|rerank|moderation|guard|ocr|^bge|^flux|^lyria/

/** The name the data lists a model under. */
export function modelFactKey(id: string): string {
  const name = id.trim().toLowerCase().split('/').filter(Boolean).pop() ?? ''
  return name
    .replace(/:(?:free|beta|thinking|online|nitro|extended|exacto)$/, '')
    .replace(/-\d{8}$/, '')
    .replace(/-\d{4}-\d{2}-\d{2}$/, '')
}

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const object = (value: unknown): Json => (isObject(value) ? value : {})
const usable = (key: string): boolean => /^[a-z0-9][a-z0-9._:-]{1,79}$/.test(key)
const tokens = (value: unknown): number | null =>
  Number.isSafeInteger(value) && (value as number) >= 1_000 ? (value as number) : null
const cost = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

/** Null without both an input and an output price. */
function prices(
  input: number | null,
  output: number | null,
  cacheRead: number | null,
  cacheWrite: number | null,
): MakerEntry['price'] | null {
  if (input === null || output === null) return null
  // LiteLLM counts by the token, which leaves a tail such as 0.09999999999999999.
  const tidy = (value: number): number => Number(value.toPrecision(10))
  return {
    input: tidy(input),
    output: tidy(output),
    // A cache for nothing on a model that costs something means the list does not say.
    ...(cacheRead ? { cacheRead: tidy(cacheRead) } : {}),
    ...(cacheWrite ? { cacheWrite: tidy(cacheWrite) } : {}),
  }
}

/** What a maker's own service on models.dev says about one of its models. */
function devFacts(model: Json): MakerEntry {
  const said = object(model.cost)
  const price = prices(
    cost(said.input),
    cost(said.output),
    cost(said.cache_read),
    cost(said.cache_write),
  )
  const options = Array.isArray(model.reasoning_options) ? model.reasoning_options : []
  const offered = options.flatMap((option: unknown): unknown[] => {
    const { type, values } = object(option)
    return type === 'effort' && Array.isArray(values) ? values : []
  })
  const levels = EFFORTS.filter((level) => offered.includes(level))
  const maxOutput = tokens(object(model.limit).output)
  const takes = object(model.modalities).input
  return {
    ...(price ? { price } : {}),
    ...(maxOutput !== null ? { maxOutput } : {}),
    ...(typeof model.reasoning === 'boolean' ? { reasoning: model.reasoning } : {}),
    ...(model.reasoning === true && levels.length > 0 ? { levels } : {}),
    ...(Array.isArray(takes) ? { images: takes.includes('image') } : {}),
  }
}

/** The same from LiteLLM, which leaves out what it does not know, so a missing mark says nothing. */
function litellmFacts(entry: Json): MakerEntry {
  const million = (value: unknown): number | null => {
    const each = cost(value)
    return each === null ? null : each * 1_000_000
  }
  const price = prices(
    million(entry.input_cost_per_token),
    million(entry.output_cost_per_token),
    million(entry.cache_read_input_token_cost),
    million(entry.cache_creation_input_token_cost),
  )
  const maxOutput = tokens(entry.max_output_tokens)
  return {
    ...(price ? { price } : {}),
    ...(maxOutput !== null ? { maxOutput } : {}),
    ...(entry.supports_reasoning === true ? { reasoning: true } : {}),
    ...(entry.supports_vision === true ? { images: true } : {}),
  }
}

type Votes = Map<string, Map<number, number>>

/** The number most sources give, and the larger one of two given equally often. */
function settled(votes: Votes): Record<string, number> {
  const result: Record<string, number> = {}
  for (const [key, counts] of votes) {
    const [[value]] = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0]) as [[number, number]]
    result[key] = value
  }
  return result
}

/** What the lists say, before it is settled which of them is right. */
class Tally {
  readonly makers: Votes = new Map()
  readonly others: Votes = new Map()
  readonly chat = new Set<string>()
  readonly media = new Set<string>()
  /** What each maker says about its own models, by how surely the service is the maker's. */
  private readonly own = new Map<string, { rank: number; facts: MakerEntry }>()

  get models(): Record<string, MakerEntry> {
    const own = [...this.own].filter(([key]) => this.chat.has(key))
    return Object.fromEntries(own.map(([key, { facts }]) => [key, facts]))
  }

  private say(key: string, rank: number, facts: MakerEntry): void {
    const known = this.own.get(key)
    if (Object.keys(facts).length > 0 && (!known || rank < known.rank)) {
      this.own.set(key, { rank, facts })
    }
  }

  private vote(votes: Votes, key: string, value: number | null): void {
    if (value === null) return
    const counts = votes.get(key) ?? new Map<number, number>()
    counts.set(value, (counts.get(value) ?? 0) + 1)
    votes.set(key, counts)
  }

  readModelsDev(list: unknown): this {
    for (const [service, entry] of Object.entries(object(list))) {
      for (const [id, said] of Object.entries(object(object(entry).models))) {
        const key = modelFactKey(id)
        if (!usable(key)) continue
        const model = object(said)
        const gives = object(model.modalities).output
        if ((Array.isArray(gives) && !gives.includes('text')) || MEDIA.test(key)) {
          this.media.add(key)
          continue
        }
        this.chat.add(key)
        const fromMaker = MAKERS.has(service)
        this.vote(fromMaker ? this.makers : this.others, key, tokens(object(model.limit).context))
        if (!fromMaker) continue
        // A maker's service may sell others' models as well, at prices of its own.
        const { canonical_model_id: canonical } = model
        const maker = typeof canonical === 'string' ? canonical.split('/')[0] : undefined
        if (maker === undefined) this.say(key, 2, devFacts(model))
        else if (maker === MAKER_NAMES[service]) this.say(key, 0, devFacts(model))
        else if (maker === service) this.say(key, 1, devFacts(model))
      }
    }
    return this
  }

  readLitellm(list: unknown): this {
    for (const [id, said] of Object.entries(object(list))) {
      const key = modelFactKey(id)
      const entry = object(said)
      if (!usable(key) || typeof entry.mode !== 'string') continue
      if (!CHAT_MODES.has(entry.mode) || MEDIA.test(key)) {
        this.media.add(key)
        continue
      }
      this.chat.add(key)
      this.vote(this.others, key, tokens(entry.max_input_tokens) ?? tokens(entry.max_tokens))
      if (LITELLM_MAKERS.has(entry.litellm_provider)) this.say(key, 3, litellmFacts(entry))
    }
    return this
  }
}

function sorted<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, record[key]!]),
  )
}

/** Without the context of the names that turned out to be no chat models. */
function finished(data: PublicModelData): PublicModelData {
  const context = { ...data.context }
  for (const key of data.notChat) delete context[key]
  return {
    asOf: data.asOf,
    context: sorted(context),
    models: sorted(data.models),
    notChat: [...data.notChat].sort(),
  }
}

/** The snapshot a release carries, from both lists. */
export function cutModelData(modelsDev: unknown, litellm: unknown, asOf: string): PublicModelData {
  const tally = new Tally().readModelsDev(modelsDev).readLitellm(litellm)
  return finished({
    asOf,
    context: { ...settled(tally.others), ...settled(tally.makers) },
    models: tally.models,
    notChat: [...tally.media].filter((key) => !tally.chat.has(key)),
  })
}

/** Far fewer than models.dev lists: an answer with less is not the list. */
const FEWEST_CHAT = 1_000
const FEWEST_FROM_MAKERS = 100

/**
 * The bundled snapshot with what models.dev says today, or null when that is not its list. A number
 * only resellers give stays as bundled, since that was settled among more of them.
 */
export function freshModelData(
  bundled: PublicModelData,
  modelsDev: unknown,
  asOf: string,
): PublicModelData | null {
  const tally = new Tally().readModelsDev(modelsDev)
  const { models } = tally
  if (tally.chat.size < FEWEST_CHAT || Object.keys(models).length < FEWEST_FROM_MAKERS) return null
  const isChat = (key: string): boolean => tally.chat.has(key) || key in bundled.context
  return finished({
    asOf,
    context: { ...settled(tally.others), ...bundled.context, ...settled(tally.makers) },
    models: { ...bundled.models, ...models },
    notChat: [...new Set([...bundled.notChat, ...tally.media])].filter((key) => !isChat(key)),
  })
}

/** Data Kettu wrote itself, read back; null when the file holds something else. */
export function readModelData(value: unknown): PublicModelData | null {
  if (!isObject(value)) return null
  const { asOf, context, models, notChat } = value
  if (typeof asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return null
  if (!isObject(context) || !Object.values(context).every((each) => tokens(each) !== null)) {
    return null
  }
  if (!isObject(models) || !Object.values(models).every(isObject)) return null
  if (!Array.isArray(notChat) || !notChat.every((each) => typeof each === 'string')) return null
  return value as unknown as PublicModelData
}
