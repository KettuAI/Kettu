// Takes a fresh snapshot of public model data for model providers: how much context a chat model
// takes, which names are image, video, speech, embedding or rerank models, and what the company
// that makes a model says about it: its price, longest output, effort levels and whether it reads
// images. Most relays list only names, so Kettu fills in the rest from here. The Release workflow
// runs it before the build, and the app reads models.dev again once a day. A failed fetch keeps the
// committed snapshot and warns in the run.

import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SOURCE as LITELLM } from './update-prices.mjs'

const MODELS_DEV = 'https://models.dev/api.json'
const TARGET = resolve(import.meta.dirname, '../../src/agent-host/providers/model-facts.json')

/** The app's own cut, so that the snapshot and what the app reads later never differ. */
const { cutModelData } = await import(
  new URL('../../src/agent-host/providers/public-model-data.ts', import.meta.url).href
)

/** @param {string} url */
async function read(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`${new URL(url).host} answered HTTP ${response.status}`)
  return response.json()
}

async function main() {
  let next
  try {
    const [litellm, modelsDev] = await Promise.all([read(LITELLM), read(MODELS_DEV)])
    next = cutModelData(modelsDev, litellm, new Date().toISOString().slice(0, 10))
    if (Object.keys(next.context).length < 1_000 || Object.keys(next.models).length < 150) {
      throw new Error('the lists came back short')
    }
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
    `Wrote the context of ${Object.keys(next.context).length} models as of ${next.asOf}, what their makers say about ${Object.keys(next.models).length}, and ${next.notChat.length} names that are not chat models`,
  )
}

await main()
