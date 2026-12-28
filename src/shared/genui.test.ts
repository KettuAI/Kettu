import { describe, expect, it } from 'vitest'
import {
  buildGenUiBridgeScript,
  buildGenUiFallbackMarkdown,
  buildGenUiSandboxedSrcDoc,
  buildGenUiStandaloneArtifactHtml,
  clampGenUiHeight,
  evalGenUiCondition,
  evalGenUiExpr,
  formatGenUiActionNotice,
  GENUI_LIMITS,
  interpolateGenUiText,
  parseGenUiActionNotice,
  validateGenUiHeight,
  validateGenUiHtml,
  validateGenUiSpec,
  validateGenUiState,
  type GenUiSpec,
} from './genui'

describe('genui expression evaluator (zero-eval AST)', () => {
  it('evaluates arithmetic, ternary, comparisons, and allowlisted helpers', () => {
    const state = { nodes: 3, price: 32, ha: true, selected: ['r1', 'r2', 'r3'], mult: 1.15 }
    expect(evalGenUiExpr('nodes * price', state)).toBe(96)
    expect(evalGenUiExpr('round((nodes + (ha ? 1 : 0)) * price * mult)', state)).toBe(147)
    expect(evalGenUiExpr('ha ? "99.99%" : (nodes >= 3 ? "99.95%" : "99.5%")', state)).toBe('99.99%')
    expect(evalGenUiExpr('count(selected)', state)).toBe(3)
    expect(evalGenUiExpr('len(selected)', state)).toBe(3)
    expect(evalGenUiExpr('includes(selected, "r2")', state)).toBe(true)
    expect(evalGenUiExpr('if(ha, "HA", "STD")', state)).toBe('HA')
    expect(evalGenUiExpr('selected.length', state)).toBe(3)
    expect(evalGenUiExpr('formatNum(nodes * 20000)', state)).toBe('60,000')
    expect(evalGenUiExpr('clamp(nodes * 50, 0, 100)', state)).toBe(100)
    expect(evalGenUiExpr('nodes / 0', state)).toBe(0)
  })

  it('rejects prototype access and unknown functions safely', () => {
    expect(evalGenUiExpr('constructor', {})).toBeNull()
    expect(evalGenUiExpr('__proto__', {})).toBeNull()
    expect(evalGenUiExpr('eval("1+1")', {})).toBeNull()
    expect(evalGenUiExpr('1 +', {})).toBeNull()
  })

  it('interpolates templates and checks visibleWhen conditions', () => {
    const state = { nodes: 4, price: 25, ha: true, region: 'sg-1' }
    expect(interpolateGenUiText('共 {{nodes}} 台 · ${{nodes * price}}/月', state)).toBe(
      '共 4 台 · $100/月',
    )
    expect(evalGenUiCondition({ key: 'ha', eq: true }, state)).toBe(true)
    expect(evalGenUiCondition({ key: 'ha', eq: false }, state)).toBe(false)
    expect(evalGenUiCondition({ key: 'region', in: ['sg-1', 'jp-1'] }, state)).toBe(true)
    expect(evalGenUiCondition({ key: 'region', neq: 'sg-1' }, state)).toBe(false)
  })
})

describe('genui schema validator', () => {
  it('accepts a rich declarative configurator + table + chart spec', () => {
    const spec: GenUiSpec = {
      subtitle: 'Live cluster estimator',
      body: [
        {
          type: 'grid',
          columns: 3,
          children: [
            { type: 'metric', label: 'Monthly cost', expr: 'nodes * 32', prefix: '$' },
            { type: 'metric', label: 'Peak conns', expr: 'formatNum(nodes * 20000)' },
            { type: 'progress', label: 'Capacity', expr: 'nodes * 12', max: 100, tone: 'ok' },
          ],
        },
        {
          type: 'slider',
          bind: 'nodes',
          label: 'Replicas',
          min: 1,
          max: 8,
          step: 1,
          unit: ' nodes',
        },
        { type: 'switch', bind: 'ha', label: 'Cross-region failover' },
        {
          type: 'segmented',
          bind: 'backupRegion',
          label: 'Failover region',
          visibleWhen: { key: 'ha', eq: true },
          options: [
            { value: 'jp-2', label: 'Tokyo' },
            { value: 'hk-1', label: 'Hong Kong' },
          ],
        },
        {
          type: 'table',
          columns: [
            { key: 'name', label: 'Test' },
            { key: 'ms', label: 'Duration', numeric: true, sortable: true },
          ],
          rows: [{ id: 'r1', name: 'relay.test.ts', ms: 14.8 }],
          searchable: true,
          selectable: 'multi',
          bindSelection: 'picked',
        },
        {
          type: 'chart',
          chartType: 'bar',
          data: [
            { label: '11-25', value: 2.2 },
            { label: '11-26', value: 3.1, tone: 'fox' },
          ],
          unit: 'M',
          bindSelected: 'day',
        },
      ],
      footer: {
        summaryTemplate: '{{nodes}} nodes',
        actions: [
          {
            type: 'button',
            actionId: 'apply',
            label: 'Apply',
            variant: 'primary',
            behavior: 'submit',
          },
        ],
      },
    }
    const res = validateGenUiSpec(spec)
    expect(res.ok).toBe(true)
  })

  it('rejects unsupported node types, invalid keys, and excessive nesting', () => {
    expect(validateGenUiSpec({ body: [{ type: 'script', content: 'alert(1)' }] }).ok).toBe(false)
    expect(validateGenUiState(JSON.parse('{"__proto__":"bad"}')).ok).toBe(false)
    expect(validateGenUiState({ '1bad': 1 }).ok).toBe(false)

    // Exceed max nesting depth
    let node: Record<string, unknown> = { type: 'text', content: 'leaf' }
    for (let i = 0; i <= GENUI_LIMITS.maxDepth + 1; i++) {
      node = { type: 'stack', children: [node] }
    }
    expect(validateGenUiSpec({ body: [node] }).ok).toBe(false)
  })
})

describe('genui semantic action notice & fallback markdown', () => {
  it('round-trips passive action notice cleanly', () => {
    const text = formatGenUiActionNotice({
      entryId: 'e:42',
      title: 'Slow Tests',
      action: 'optimize',
      summary: 'Optimize 3 suites (31.4 s saved)',
      state: { picked: ['r1', 'r2', 'r3'] },
      payload: { estSavedSec: 31.4 },
    })
    const parsed = parseGenUiActionNotice(text)
    expect(parsed).toEqual({
      entryId: 'e:42',
      title: 'Slow Tests',
      action: 'optimize',
      summary: 'Optimize 3 suites (31.4 s saved)',
      state: { picked: ['r1', 'r2', 'r3'] },
      payload: { estSavedSec: 31.4 },
    })
    expect(parseGenUiActionNotice('normal user prompt')).toBeNull()
  })

  it('produces readable fallback markdown', () => {
    const md = buildGenUiFallbackMarkdown(
      'Cluster Config',
      { subtitle: 'Estimate', body: [] },
      { nodes: 3, ha: true },
    )
    expect(md).toContain('**Cluster Config**')
    expect(md).toContain('- nodes: 3')
  })
})

describe('genui Tier-2 HTML validator and artifact promotion', () => {
  it('accepts inline HTML/SVG/Canvas and rejects external scripts or empty payloads', () => {
    expect(validateGenUiHtml('<canvas id="c"></canvas><script>console.log(1)</script>').ok).toBe(
      true,
    )
    expect(validateGenUiHtml('').ok).toBe(false)
    expect(validateGenUiHtml('<script src="https://evil.test/a.js"></script>').ok).toBe(false)
    expect(validateGenUiHtml('<script/src="https://evil.test/a.js"></script>').ok).toBe(false)
    expect(validateGenUiHtml('<script title=a\'b src="https://evil.test/a.js"></script>').ok).toBe(
      false,
    )
    expect(validateGenUiHeight(120)).toEqual({ ok: true, value: GENUI_LIMITS.minHeightPx })
    expect(validateGenUiHeight(9999)).toEqual({ ok: true, value: GENUI_LIMITS.maxHeightPx })
    expect(validateGenUiHeight('bad').ok).toBe(false)
  })

  it('rejects external frames, embeds, and objects including HTML5 attribute bypass forms (#12210)', () => {
    const blocked = [
      '<iframe src="https://example.com"></iframe>',
      '<iframe/src="https://example.com"></iframe>',
      '<IFRAME\nSRC="https://example.com"></IFRAME>',
      '<iframe title=a\'b src="https://example.com"></iframe>',
      '<iframe title=a"b src="https://example.com"></iframe>',
      '<iframe title="a>b" src="https://example.com"></iframe>',
      '<iframe title="x"src="https://example.com"></iframe>',
      `<iframe title="${'a'.repeat(500)}" src="https://example.com"></iframe>`,
      '<iframe srcdoc="<p>hi</p>" src="https://example.com"></iframe>',
      '<frame src="https://example.com">',
      '<embed src="https://example.com/demo.svg">',
      '<embed/src="https://example.com/demo.svg">',
      '<object data="https://example.com/app.pdf"></object>',
      '<object/data="https://example.com/app.pdf"></object>',
      '<OBJECT\tDATA="data:application/pdf;base64,AA=="></OBJECT>',
      '<object title=a\'b data="https://example.com/doc"></object>',
      '<script>if (a<b) { const s = "<div title=\'"; }</script><iframe src="https://example.com"></iframe>',
    ]
    for (const html of blocked) {
      const check = validateGenUiHtml(html)
      expect(check.ok, `expected rejection for: ${html}`).toBe(false)
    }

    const allowed = [
      '<iframe srcdoc="<p>Safe inline preview</p>" title="preview"></iframe>',
      '<div data="ok"><img src="data:image/png;base64,AA==" /></div>',
      '<script>if (a<b && c>d) { console.log(1) }</script><div>ok</div>',
      '<!-- <iframe src="https://example.com"></iframe> --><div>ok</div>',
    ]
    for (const html of allowed) {
      const check = validateGenUiHtml(html)
      expect(check.ok, `expected acceptance for: ${html}`).toBe(true)
    }
  })

  it('builds a standalone Artifact HTML document with bootstrapped state', () => {
    const doc = buildGenUiStandaloneArtifactHtml('Wave simulator', '<div id="app">hi</div>', {
      freq: 440,
    })
    expect(doc).toContain('<!doctype html>')
    expect(doc).toContain('Wave simulator')
    expect(doc).toContain('"freq":440')
    expect(doc).toContain('<div id="app">hi</div>')
  })

  it('preserves exact subpixel iframe heights and avoids integer rounding loops under fractional DPI', () => {
    expect(clampGenUiHeight(240.8)).toBe(240.8)
    expect(clampGenUiHeight(320.6666)).toBe(320.67)
    expect(clampGenUiHeight(50)).toBe(GENUI_LIMITS.minHeightPx)
    expect(clampGenUiHeight(9999)).toBe(GENUI_LIMITS.maxHeightPx)

    const bridge = buildGenUiBridgeScript('tok', {}, false, { mode: 'light', vars: {} })
    expect(bridge).toContain('getBoundingClientRect().height')
    expect(bridge).not.toContain('Math.ceil(Math.max(body.scrollHeight, body.offsetHeight))')
    expect(bridge).toContain('Math.abs(h - lastHeight) < 0.25')

    const fragmentDoc = buildGenUiSandboxedSrcDoc('<div>ok</div>', 'tok', {}, false, {
      mode: 'light',
      vars: {},
    })
    expect(fragmentDoc.startsWith('<!doctype html><html><head><meta ')).toBe(true)

    const headOnlyDoc = buildGenUiSandboxedSrcDoc(
      '<head lang="en"><title>Card</title></head><body>ok</body>',
      'tok',
      {},
      false,
      {
        mode: 'light',
        vars: {},
      },
    )
    expect(headOnlyDoc.startsWith('<head lang="en"><meta ')).toBe(true)
  })
})
