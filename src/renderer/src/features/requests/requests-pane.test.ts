import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ModelRequest,
  ModelRequestsOverview,
  RequestTurn,
  RequestsSource,
} from '@shared/model-requests'
import type { SessionView } from '@shared/thread'

type MockModelRequestsResult = {
  available: boolean | null
  source: RequestsSource | null
  overview: ModelRequestsOverview | null
  turns: RequestTurn[]
  more: boolean
  loadingOlder: boolean
  error: string | null
  loadOlder: () => void
  retry: () => void
}

let mockSession: SessionView | undefined
let mockRequests: MockModelRequestsResult

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  isHosted: false,
  hasBand: false,
}))

vi.mock('@renderer/stores/overlays', () => ({
  useOverlayRoot: () => () => {},
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

vi.mock('@renderer/features/session/use-thread', () => ({
  useSessionView: () => mockSession,
}))

vi.mock('./use-model-requests', () => ({
  useModelRequests: () => mockRequests,
  useRequestRaw: () => ({
    value: null,
    error: null,
    full: async () => ({ records: [], folded: false }),
    showFull: () => {},
  }),
}))

vi.mock('@renderer/lib/format', () => ({
  bytes: (n: number) => `${n} B`,
  clockTime: () => '10:00',
  daysBefore: () => 0,
  exactCount: (n: number) => String(n),
  monthDay: () => 'Dec 1',
  shortDuration: (ms: number) => `${Math.round(ms / 1000)}s`,
  tokens: (n: number) => String(n),
  usd: (amount: number) => `US$${amount.toFixed(2)}`,
}))

const { default: RequestsPane } = await import('./requests-pane')

const RENDERER_SRC = path.resolve(import.meta.dirname, '../..')

/** Extracts the declaration block for an exact CSS selector. */
function cssRule(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = source.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`))
  expect(match, `expected CSS rule for ${selector}`).not.toBeNull()
  return match![1]
}

/** Extracts the full body of a @container block matching the exact header. */
function containerBlock(source: string, query: string): string {
  const start = source.indexOf(query)
  expect(start, `expected container query ${query}`).toBeGreaterThan(-1)
  const openBrace = source.indexOf('{', start)
  expect(openBrace).toBeGreaterThan(-1)
  let depth = 0
  for (let i = openBrace; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}') {
      depth--
      if (depth === 0) return source.slice(openBrace + 1, i)
    }
  }
  throw new Error(`unterminated block for ${query}`)
}

function makeRequest(id: string, turnId: string): ModelRequest {
  return {
    id,
    turnId,
    sentAt: Date.UTC(2026, 11, 1, 10, 0, 0),
    endedAt: Date.UTC(2026, 11, 1, 10, 0, 3),
    status: 'done',
    model: 'claude-sonnet-4',
    params: [],
    stop: 'end_turn',
    requestId: 'req_test_1',
    error: null,
    tokens: {
      input: 1200,
      cacheRead: 8400,
      cacheWrite: 400,
      cacheWrite1h: null,
      output: 320,
      reasoning: null,
    },
    actions: [{ kind: 'read', label: 'Read', count: 1 }],
    kept: 2,
    added: 1,
    sent: [],
    received: [],
    records: 2,
    raw: 'req:1',
  }
}

function makeTurn(id: string): RequestTurn {
  return {
    id,
    index: 1,
    prompt: 'Inspect the narrow layout',
    startedAt: Date.UTC(2026, 11, 1, 10, 0, 0),
    requests: [makeRequest(`${id}-r1`, id)],
  }
}

describe('RequestsPane narrow layout regressions (#3340)', () => {
  const css = readFileSync(path.join(RENDERER_SRC, 'features/requests/requests-pane.css'), 'utf8')

  beforeEach(() => {
    mockSession = undefined
    mockRequests = {
      available: true,
      source: 'claude',
      overview: {
        source: 'claude',
        requests: 1,
        tokens: {
          input: 1200,
          cacheRead: 8400,
          cacheWrite: 400,
          cacheWrite1h: null,
          output: 320,
          reasoning: null,
        },
        costUsd: 0.16,
        system: null,
        turns: { 'turn-1': 1 },
      },
      turns: [makeTurn('turn-1')],
      more: false,
      loadingOlder: false,
      error: null,
      loadOlder: () => {},
      retry: () => {},
    }
  })

  it('defines an inline-size container on the requests body and prevents pane-wide horizontal overflow', () => {
    const bodyRule = cssRule(css, '.kr-body')
    expect(bodyRule).toContain('min-width: 0;')
    expect(bodyRule).toContain('container: kr-pane / inline-size;')

    const scrollRule = cssRule(css, '.kr-scroll')
    expect(scrollRule).toContain('min-width: 0;')
    expect(scrollRule).toContain('overflow-x: hidden;')
    expect(scrollRule).toContain('overflow-y: auto;')
  })

  it('contains summary card cells and reflows into 3-col medium and 2-col narrow grids without Cost+API overflow', () => {
    const totalsRule = cssRule(css, '.kr-totals')
    expect(totalsRule).toContain('min-width: 0;')
    expect(totalsRule).toContain('max-width: 100%;')
    expect(totalsRule).toContain('overflow: hidden;')

    const cellRule = cssRule(css, '.kr-totals > div')
    expect(cellRule).toContain('min-width: 0;')
    expect(cellRule).toContain('overflow: hidden;')

    const costRule = cssRule(css, '.kr-totals b.kr-totals__cost')
    expect(costRule).toContain('display: flex;')
    expect(costRule).toContain('flex-wrap: wrap;')
    expect(costRule).toContain('min-width: 0;')
    expect(costRule).toContain('max-width: 100%;')

    const medium = containerBlock(css, '@container kr-pane (max-width: 460px)')
    expect(medium).toContain('grid-template-columns: repeat(3, minmax(0, 1fr));')
    expect(medium).toContain('grid-column: span 2;')

    const compactDetail = containerBlock(css, '@container kr-pane (max-width: 360px)')
    expect(compactDetail).toContain('grid-template-columns: repeat(2, minmax(0, 1fr));')

    const narrow = containerBlock(css, '@container kr-pane (max-width: 320px)')
    expect(narrow).toContain('grid-template-columns: repeat(2, minmax(0, 1fr));')
    expect(narrow).toContain('grid-column: 1 / -1;')
  })

  it('keeps all request table column headers single-line and scopes horizontal scroll to the table wrapper', () => {
    const headerSpanRule = cssRule(css, '.kr-cols > span')
    expect(headerSpanRule).toContain('white-space: nowrap;')
    expect(headerSpanRule).toContain('word-break: keep-all;')

    const tableWrapRule = cssRule(css, '.kr-table-wrap')
    expect(tableWrapRule).toContain('max-width: 100%;')
    expect(tableWrapRule).toContain('min-width: 0;')
    expect(tableWrapRule).toContain('overflow-x: auto;')

    const gridRule = cssRule(css, '.kr-cols,\n.kr-row')
    expect(gridRule).not.toContain('minmax(0, 1fr)')
    expect(gridRule).toContain('min-width: var(--kr-table-min-width);')
  })

  it('wraps request headers and rows inside .kr-table-wrap while keeping summary and turn header outside', () => {
    const html = renderToStaticMarkup(createElement(RequestsPane, { panel: 'session:s1' }))

    expect(html).toContain('class="kr-totals"')
    expect(html).toContain('class="tabular kr-totals__cost"')
    expect(html).toContain('<span>\u2248 US$0.16</span><em>totals.api</em>')

    const turnHeadIdx = html.indexOf('class="kr-turn__head"')
    const tableWrapIdx = html.indexOf('class="kr-table-wrap"')
    const colsIdx = html.indexOf('class="kr-cols"')
    const rowIdx = html.indexOf('class="kr-row"')

    expect(turnHeadIdx).toBeGreaterThan(-1)
    expect(tableWrapIdx).toBeGreaterThan(turnHeadIdx)
    expect(colsIdx).toBeGreaterThan(tableWrapIdx)
    expect(rowIdx).toBeGreaterThan(colsIdx)
  })

  it('also wraps ACP table headers and rows inside .kr-table-wrap', () => {
    mockRequests = {
      ...mockRequests,
      source: 'acp',
      overview: null,
      turns: [makeTurn('acp-turn-1')],
    }

    const html = renderToStaticMarkup(createElement(RequestsPane, { panel: 'session:s2' }))

    const totalsIdx = html.indexOf('class="kr-totals"')
    const tableWrapIdx = html.indexOf('class="kr-table-wrap"')
    const colsIdx = html.indexOf('class="kr-cols"')
    const rowIdx = html.indexOf('class="kr-row"')

    expect(totalsIdx).toBeGreaterThan(-1)
    expect(tableWrapIdx).toBeGreaterThan(totalsIdx)
    expect(colsIdx).toBeGreaterThan(tableWrapIdx)
    expect(rowIdx).toBeGreaterThan(colsIdx)
  })
})
