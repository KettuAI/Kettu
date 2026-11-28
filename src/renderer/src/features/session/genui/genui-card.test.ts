import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  formatGenUiActionNotice,
  GENUI_FORMAT,
  parseGenUiActionNotice,
  type GenUiSpec,
} from '@shared/genui'
import type { GenUiEntry } from '@shared/thread'
import enHost from '@shared/locales/en/host.json'
import enSession from '@shared/locales/en/session.json'
import zhHost from '@shared/locales/zh-CN/host.json'
import zhSession from '@shared/locales/zh-CN/session.json'
import { GenUiActionRow } from './genui-action-row'
import { GenUiCardView } from './genui-card'

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}))

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  isMod: () => false,
}))

vi.mock('@renderer/lib/host', () => ({
  host: vi.fn(),
  errorMessage: (err: unknown) => String(err),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

vi.mock('../entries/helpers', () => ({
  revealWaiting: vi.fn(),
}))

vi.mock('../use-thread', () => ({
  useEntry: () => undefined,
  useEntryAnimation: () => '',
}))

vi.mock('@renderer/stores/view', () => ({
  openArtifactTab: vi.fn(),
}))

const CONFIGURATOR_SPEC: GenUiSpec = {
  format: 1,
  subtitle: 'Preview monthly cost for {{region}}',
  body: [
    {
      type: 'grid',
      columns: 3,
      children: [
        {
          type: 'metric',
          label: 'Monthly cost',
          prefix: '$',
          expr: '(tier == "2c4g" ? 18 : 32) * (replicas + (failover ? 1 : 0))',
          deltaExpr: 'failover ? "Includes standby" : "Single region"',
          deltaTone: 'ok',
        },
        {
          type: 'metric',
          label: 'Peak connections',
          expr: 'replicas * 20000',
        },
        {
          type: 'badge',
          text: '{{region}}',
          tone: 'accent',
        },
      ],
    },
    {
      type: 'segmented',
      bind: 'region',
      label: 'Primary region',
      options: [
        { value: 'sh-1', label: 'Shanghai' },
        { value: 'sg-1', label: 'Singapore' },
      ],
    },
    {
      type: 'slider',
      bind: 'replicas',
      label: 'Replicas',
      min: 1,
      max: 8,
      step: 1,
      unit: 'nodes',
    },
    {
      type: 'switch',
      bind: 'failover',
      label: 'Auto-failover',
      description: 'Adds 1 standby node',
    },
    {
      type: 'callout',
      title: 'Standby enabled',
      content: 'Failover will take over in 15s.',
      tone: 'ok',
      visibleWhen: { key: 'failover', truthy: true },
    },
    {
      type: 'progress',
      label: 'Cluster headroom',
      expr: 'min(100, replicas * 25)',
      max: 100,
      tone: 'ok',
    },
  ],
  footer: {
    summaryTemplate: '{{region}} · {{replicas}}x {{tier}}',
    actions: [
      {
        type: 'button',
        actionId: 'apply',
        label: 'Apply config',
        variant: 'primary',
        behavior: 'submit',
      },
    ],
  },
}

function makeEntry(overrides: Partial<GenUiEntry> = {}): GenUiEntry {
  return {
    kind: 'genui',
    id: 'g-1',
    format: GENUI_FORMAT,
    mode: 'spec',
    title: 'Relay cluster sizing',
    interaction: 'blocking',
    status: 'waiting',
    spec: CONFIGURATOR_SPEC,
    state: { region: 'sg-1', replicas: 3, tier: '4c8g', failover: false },
    initialState: { region: 'sg-1', replicas: 3, tier: '4c8g', failover: false },
    after: null,
    ...overrides,
  }
}

describe('GenUiCardView', () => {
  it('renders Style A blocking card with live expression metrics and visibleWhen', () => {
    const html = renderToStaticMarkup(createElement(GenUiCardView, { entry: makeEntry() }))
    expect(html).toContain('ks-genui')
    expect(html).toContain('ks-genui__wait-dot')
    expect(html).toContain('genui.waiting')
    expect(html).toContain('$96')
    expect(html).toContain('60,000')
    expect(html).toContain('Single region')
    expect(html).toContain('sg-1 · 3x 4c8g')
    // Callout is hidden while failover is false
    expect(html).not.toContain('Standby enabled')

    const withFailover = renderToStaticMarkup(
      createElement(GenUiCardView, {
        entry: makeEntry({ state: { region: 'sg-1', replicas: 3, tier: '4c8g', failover: true } }),
      }),
    )
    expect(withFailover).toContain('$128')
    expect(withFailover).toContain('Includes standby')
    expect(withFailover).toContain('Standby enabled')
  })

  it('collapses submitted cards into a compact recessed summary bar', () => {
    const html = renderToStaticMarkup(
      createElement(GenUiCardView, {
        entry: makeEntry({
          status: 'submitted',
          submission: {
            action: 'apply',
            summary: 'sg-1 · 4x 4c8g · auto-failover',
            state: { region: 'sg-1', replicas: 4, tier: '4c8g', failover: true },
            submittedAt: 1000,
          },
        }),
      }),
    )
    expect(html).toContain('ks-genui-settled')
    expect(html).toContain('Relay cluster sizing')
    expect(html).toContain('sg-1 · 4x 4c8g · auto-failover')
    expect(html).not.toContain('ks-genui__wait-dot')
    expect(html).not.toContain('type="range"')
  })

  it('renders interactive table and all three chart types cleanly', () => {
    const dataSpec: GenUiSpec = {
      format: 1,
      body: [
        {
          type: 'table',
          searchable: true,
          selectable: 'multi',
          bindSelection: 'picked',
          filters: [{ label: 'Error', key: 'status', value: 'error' }],
          columns: [
            { key: 'name', label: 'Node', sortable: true },
            { key: 'latency', label: 'RTT', numeric: true, sortable: true },
          ],
          rows: [
            { id: 'sg-1', name: 'Singapore', latency: 38, status: 'ok' },
            { id: 'sh-1', name: 'Shanghai', latency: 14, status: 'error' },
          ],
        },
        {
          type: 'chart',
          chartType: 'bar',
          unit: 'ms',
          bindSelected: 'barPick',
          data: [
            { label: 'sh-1', value: 14, tone: 'ok', note: 'Lowest latency' },
            { label: 'sg-1', value: 38, tone: 'accent' },
          ],
        },
        {
          type: 'chart',
          chartType: 'line',
          data: [
            { label: 'Mon', value: 12 },
            { label: 'Tue', value: 24 },
          ],
        },
        {
          type: 'chart',
          chartType: 'donut',
          unit: '%',
          data: [
            { label: 'Desktop', value: 65, tone: 'accent' },
            { label: 'iOS', value: 35, tone: 'fox' },
          ],
        },
      ],
    }

    const html = renderToStaticMarkup(
      createElement(GenUiCardView, {
        entry: makeEntry({
          interaction: 'passive',
          status: 'active',
          spec: dataSpec,
          state: { picked: ['sh-1'], barPick: 'sh-1' },
        }),
      }),
    )
    expect(html).toContain('ks-genui-table')
    expect(html).toContain('data-selected="true"')
    expect(html).toContain('Lowest latency')
    expect(html).toContain('<polyline')
    expect(html).toContain('<circle')
  })

  it('renders GenUiActionRow as a quiet semantic line without raw JSON expanded', () => {
    const text = formatGenUiActionNotice({
      entryId: 'g-9',
      title: 'Relay cluster sizing',
      action: 'apply',
      summary: 'sg-1 · 3x 4c8g',
      state: { region: 'sg-1', replicas: 3 },
    })
    const parsed = parseGenUiActionNotice(text)
    expect(parsed).not.toBeNull()

    const html = renderToStaticMarkup(createElement(GenUiActionRow, { notice: parsed! }))
    expect(html).toContain('ks-genui-action__row')
    expect(html).toContain('Relay cluster sizing')
    expect(html).toContain('sg-1 · 3x 4c8g')
    expect(html).not.toContain('"replicas"')
  })

  it('keeps en and zh-CN locale keys aligned for genui', () => {
    expect(Object.keys(enSession.genui).sort()).toEqual(Object.keys(zhSession.genui).sort())
    expect(Object.keys(enHost.session.waiting.genui).sort()).toEqual(
      Object.keys(zhHost.session.waiting.genui).sort(),
    )
    expect(enHost.attention.genui).toBeTruthy()
    expect(zhHost.attention.genui).toBeTruthy()
  })

  it('renders Tier-2 sandboxed HTML micro-app iframe with strict sandbox and promote button', () => {
    const html = renderToStaticMarkup(
      createElement(GenUiCardView, {
        entry: makeEntry({
          mode: 'html',
          spec: undefined,
          html: '<div id="viz">Interactive Canvas</div>',
          height: 300,
          interaction: 'passive',
          status: 'active',
        }),
        callbacks: { onPromote: vi.fn() },
      }),
    )
    expect(html).toContain('data-genui-mode="html"')
    expect(html).toContain('sandbox="allow-scripts"')
    expect(html).not.toContain('allow-same-origin')
    expect(html).toContain('Content-Security-Policy')
    expect(html).toContain('window.kettuGenUi')
    expect(html).toContain('genui.promoteArtifact')
  })
})
