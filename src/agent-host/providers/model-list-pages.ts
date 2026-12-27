// Reads a provider's model list to its end. Anthropic pages with `has_more` and `last_id`, Gemini
// with `nextPageToken`. A list that may lack models says so, since the models a complete one lacks
// are marked as gone.

import type { ProviderDiscoveredModel, ProviderProtocol } from '@shared/providers'

/** Anthropic lists 20 models a page by default; 1000 is its largest page. */
const ANTHROPIC_PAGE_SIZE = '1000'
const MAX_PAGES = 20

/** What one request for a list came to. */
export interface ModelsPage {
  models: ProviderDiscoveredModel[]
  result: { status: string; httpStatus?: number | null; errorKind?: string | null }
  /** The parsed answer, when it is JSON. */
  body?: unknown
  networkFailed?: boolean
  redirectBlocked?: boolean
  noModelsEndpoint?: boolean
  /** The service may have models that are not in `models`. */
  modelsPartial?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The address with one more parameter; one it already has stays as the user typed it. */
function withParameter(url: string, name: string, value: string): string {
  const [address = '', ...hash] = url.split('#')
  const at = address.indexOf('?')
  if (at !== -1 && new URLSearchParams(address.slice(at)).has(name)) return url
  const added = `${address}${at === -1 ? '?' : '&'}${name}=${encodeURIComponent(value)}`
  return [added, ...hash].join('#')
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

/** Whether an answer says that more models follow, and the parameter that asks for them. */
function following(
  body: unknown,
  protocol: ProviderProtocol,
): { more: boolean; next: [name: string, cursor: string] | null } {
  if (!isRecord(body)) return { more: false, next: null }
  const token = text(body.nextPageToken)
  const lastId = body.has_more === true ? text(body.last_id) : null
  return {
    more: body.has_more === true || token !== null,
    next:
      protocol === 'anthropic' && lastId !== null
        ? ['after_id', lastId]
        : protocol === 'gemini' && token !== null
          ? ['pageToken', token]
          : null,
  }
}

/** Whether a service may have failed a request because of a parameter it does not know. */
function mayRefuseLimit(page: ModelsPage): boolean {
  const status = page.result.httpStatus ?? null
  if (
    page.networkFailed ||
    page.noModelsEndpoint ||
    page.result.errorKind === 'region_blocked' ||
    status === null ||
    status < 400
  ) {
    return false
  }
  return ![401, 402, 403, 429, 451].includes(status)
}

/** Google leaves an empty list out of its answer. */
function isEmptyGeminiPage(page: ModelsPage, protocol: ProviderProtocol): boolean {
  return (
    protocol === 'gemini' &&
    isRecord(page.body) &&
    page.body.models === undefined &&
    page.body.error === undefined
  )
}

/**
 * The list at `url`, read page by page. The first page's outcome is the list's; a later one that
 * fails, comes back or lies past the last allowed leaves what was read, as partial.
 */
export async function readModelPages<Page extends ModelsPage>(
  url: string,
  protocol: ProviderProtocol,
  read: (url: string) => Promise<Page>,
): Promise<Page> {
  const listUrl = protocol === 'anthropic' ? withParameter(url, 'limit', ANTHROPIC_PAGE_SIZE) : url
  const first = await read(listUrl)
  if (listUrl !== url && mayRefuseLimit(first)) {
    const plain = await read(url)
    if (plain.redirectBlocked) return plain
    if (plain.result.status === 'ok') return { ...plain, modelsPartial: true }
    // An outage is no word on the limit, so what it said stands: a 404 now would pass for a service
    // that has no list.
    return (first.result.httpStatus ?? 0) >= 500 ? first : plain
  }
  if (first.result.status !== 'ok') return first

  const models = [...first.models]
  const seen = new Set(models.map((model) => model.id))
  const cursors = new Set<string>()
  const partial = (): Page => ({ ...first, models, modelsPartial: true })
  let { more, next } = following(first.body, protocol)
  for (let pages = 1; more; pages += 1) {
    if (next === null || cursors.has(next[1]) || pages === MAX_PAGES) return partial()
    cursors.add(next[1])
    const page = await read(withParameter(listUrl, ...next))
    if (page.redirectBlocked) return page
    if (page.result.status !== 'ok' && !isEmptyGeminiPage(page, protocol)) return partial()
    const added = page.models.filter((model) => !seen.has(model.id))
    // A service that ignores the cursor sends the same page again.
    if (page.models.length > 0 && added.length === 0) return partial()
    for (const model of added) seen.add(model.id)
    models.push(...added)
    ;({ more, next } = following(page.body, protocol))
  }
  return { ...first, models }
}

/**
 * Reads a plain (non-`anthropic-version`) `/v1/models` list to resolve disguised Anthropic ids.
 * Starts from `url` without adding `limit` (or reuses an already-fetched `initial` page) so plain
 * OpenAI endpoints work in one request, and follows Anthropic-style `has_more`/`last_id` cursors
 * when the gateway paginates its plain list too.
 */
export async function readPlainModelPages<Page extends ModelsPage>(
  url: string,
  read: (url: string) => Promise<Page>,
  initial?: Page,
): Promise<Page> {
  const first = initial && initial.result.status === 'ok' ? initial : await read(url)
  if (first.result.status !== 'ok') return first

  let { more, next } = following(first.body, 'anthropic')
  if (!more) return first

  const models = [...first.models]
  const seen = new Set(models.map((model) => model.id))
  const cursors = new Set<string>()
  const partial = (): Page => ({ ...first, models, modelsPartial: true })
  let pageBaseUrl = withParameter(url, 'limit', ANTHROPIC_PAGE_SIZE)
  let limitRefused = pageBaseUrl === url
  let triedWide = false

  for (let pages = 1; more; pages += 1) {
    if (next === null) {
      if (!triedWide && !limitRefused && isRecord(first.body) && first.body.has_more === true) {
        triedWide = true
        const wide = await read(pageBaseUrl)
        if (wide.redirectBlocked) return wide
        if (wide.result.status !== 'ok') return partial()
        const added = wide.models.filter((model) => !seen.has(model.id))
        if (wide.models.length > 0 && added.length === 0) return partial()
        for (const model of added) seen.add(model.id)
        models.push(...added)
        ;({ more, next } = following(wide.body, 'anthropic'))
        continue
      }
      return partial()
    }
    if (cursors.has(next[1]) || pages === MAX_PAGES) return partial()
    cursors.add(next[1])
    let page = await read(withParameter(pageBaseUrl, ...next))
    if (page.redirectBlocked) return page
    if (!limitRefused && mayRefuseLimit(page)) {
      limitRefused = true
      pageBaseUrl = url
      page = await read(withParameter(url, ...next))
      if (page.redirectBlocked) return page
    }
    if (page.result.status !== 'ok') return partial()
    const added = page.models.filter((model) => !seen.has(model.id))
    if (page.models.length > 0 && added.length === 0) return partial()
    for (const model of added) seen.add(model.id)
    models.push(...added)
    ;({ more, next } = following(page.body, 'anthropic'))
  }

  return { ...first, models, modelsPartial: undefined }
}
