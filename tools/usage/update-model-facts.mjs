// Takes a fresh snapshot of public model data for model providers: how much context a chat model
// takes, and which names are image, video, speech, embedding or rerank models. Most relays list
// only names, so Kettu fills in the rest from here. The Release workflow runs it before the build;
// the app never fetches anything. A failed fetch keeps the committed snapshot and warns in the run.

import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { SOURCE as LITELLM } from './update-prices.mjs'

const MODELS_DEV = 'https://models.dev/api.json'
export const TARGET = resolve(
  import.meta.dirname,
  '../../src/agent-host/providers/model-facts.json',
)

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

const CHAT_MODES = new Set(['chat', 'responses', 'completion'])
/** Names of models for something else, which the lists often give a text output all the same. */
const MEDIA =
  /image|audio|tts|speech|video|voice|realtime|transcri|whisper|embed|rerank|moderation|guard|ocr|^bge|^flux|^lyria/

/** The app's `modelFactKey`; it stays here so the tool runs from a checkout with plain Node. */
export function factKey(id) {
  const name = id.trim().toLowerCase().split('/').filter(Boolean).pop() ?? ''
  return name
    .replace(/:(?:free|beta|thinking|online|nitro|extended|exacto)$/, '')
    .replace(/-\d{8}$/, '')
    .replace(/-\d{4}-\d{2}-\d{2}$/, '')
}

const usable = (key) => /^[a-z0-9][a-z0-9._:-]{1,79}$/.test(key)
const tokens = (value) => (Number.isSafeInteger(value) && value >= 1_000 ? value : null)

/** The number most sources give, and the larger one of two given equally often. */
function common(counts) {
  let best = null
  for (const [value, count] of counts) {
    if (!best || count > best[1] || (count === best[1] && value > best[0])) best = [value, count]
  }
  return best[0]
}

/**
 * @param {Record<string, any>} litellm
 * @param {Record<string, any>} modelsDev
 * @param {string} asOf
 */
export function cutFacts(litellm, modelsDev, asOf) {
  const makers = new Map()
  const others = new Map()
  const chat = new Set()
  const media = new Set()
  const vote = (map, key, value) => {
    const counts = map.get(key) ?? new Map()
    counts.set(value, (counts.get(value) ?? 0) + 1)
    map.set(key, counts)
  }

  for (const [service, entry] of Object.entries(modelsDev)) {
    for (const [id, model] of Object.entries(entry?.models ?? {})) {
      const key = factKey(id)
      if (!usable(key)) continue
      const output = model.modalities?.output ?? ['text']
      if (!output.includes('text') || MEDIA.test(key)) {
        media.add(key)
        continue
      }
      chat.add(key)
      const context = tokens(model.limit?.context)
      if (context !== null) vote(MAKERS.has(service) ? makers : others, key, context)
    }
  }
  for (const [id, entry] of Object.entries(litellm)) {
    const key = factKey(id)
    if (!usable(key) || typeof entry?.mode !== 'string') continue
    if (!CHAT_MODES.has(entry.mode) || MEDIA.test(key)) {
      media.add(key)
      continue
    }
    chat.add(key)
    const context = tokens(entry.max_input_tokens) ?? tokens(entry.max_tokens)
    if (context !== null) vote(others, key, context)
  }

  const context = {}
  for (const key of [...new Set([...makers.keys(), ...others.keys()])].sort()) {
    context[key] = common(makers.get(key) ?? others.get(key))
  }
  const notChat = [...media].filter((key) => !chat.has(key)).sort()
  for (const key of notChat) delete context[key]
  return { asOf, context, notChat }
}

async function read(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`${new URL(url).host} answered HTTP ${response.status}`)
  return response.json()
}

async function main() {
  let next
  try {
    const [litellm, modelsDev] = await Promise.all([read(LITELLM), read(MODELS_DEV)])
    next = cutFacts(litellm, modelsDev, new Date().toISOString().slice(0, 10))
    if (Object.keys(next.context).length < 1_000) throw new Error('the lists came back short')
  } catch (error) {
    console.warn(
      `::warning::Could not fetch public model data, keeping the committed snapshot: ${error.message}`,
    )
    return
  }
  if (process.argv.includes('--if-changed')) {
    try {
      const current = JSON.parse(readFileSync(TARGET, 'utf8'))
      if (JSON.stringify({ ...current, asOf: next.asOf }) === JSON.stringify(next)) {
        console.log('Model data unchanged')
        return
      }
    } catch {
      // No usable file yet, so there is something to write either way.
    }
  }
  writeFileSync(TARGET, `${JSON.stringify(next, null, 2)}\n`)
  console.log(
    `Wrote the context of ${Object.keys(next.context).length} models as of ${next.asOf}, and ${next.notChat.length} names that are not chat models`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
