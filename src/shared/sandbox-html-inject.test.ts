import { describe, expect, it } from 'vitest'
import {
  buildGenUiSandboxedSrcDoc,
  buildGenUiStandaloneArtifactHtml,
  GENUI_SANDBOX_CSP,
  wrapDecisionSandboxedHtml,
} from './genui'
import {
  findDocumentHeadTarget,
  injectSandboxedHtmlHead,
  safeInlineJson,
} from './sandbox-html-inject'

const LIGHT_THEME = { mode: 'light' as const, vars: { '--text-primary': '#111111' } }

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

describe('sandbox HTML head injection (#6232)', () => {
  it("preserves $, $$, $&, $', $`, $1, and </script> verbatim in GenUI initialState and theme", () => {
    const trickyState = {
      price: 'cost $$100',
      matched: 'before $& after',
      tail: "explode $' suffix",
      prefix: 'lead $` prefix',
      group: 'attr $1 ref',
      breakout: '</script><script>alert(1)</script><!--',
    }
    const trickyTheme = {
      mode: 'dark' as const,
      vars: { '--accent': "$$100 $' $1 </script>" },
    }
    const html =
      '<!doctype html><html lang="en"><head data-x="1"><title>Card</title></head><body>TAIL_MARKER</body></html>'

    const doc = buildGenUiSandboxedSrcDoc(html, 'tok-1', trickyState, false, trickyTheme)

    // Exact single injection right after `<head data-x="1">`.
    expect(countOccurrences(doc, 'http-equiv="Content-Security-Policy"')).toBe(1)
    expect(countOccurrences(doc, 'window.kettuGenUi = api;')).toBe(1)
    expect(doc.startsWith('<!doctype html><html lang="en"><head data-x="1"><meta ')).toBe(true)

    // Extract the injected `var state = ...;` and `var currentTheme = ...;` literals and verify
    // they parse back to the exact original objects with zero `$` expansion or script breakout.
    const stateMatch = /var state = (\{[^\n]+\});/.exec(doc)
    expect(stateMatch).not.toBeNull()
    expect(JSON.parse(stateMatch![1]!)).toEqual(trickyState)
    expect(stateMatch![1]).not.toContain('</script>')
    expect(stateMatch![1]).not.toContain('TAIL_MARKER')
    expect(stateMatch![1]).not.toContain('data-x="1"')

    const themeMatch = /var currentTheme = (\{[^\n]+\});/.exec(doc)
    expect(themeMatch).not.toBeNull()
    expect(JSON.parse(themeMatch![1]!)).toEqual(trickyTheme)

    // Also verified on standalone Artifact promotion HTML.
    const standalone = buildGenUiStandaloneArtifactHtml('Tricky', html, trickyState)
    const standaloneMatch = /var s=(\{[^\n]+\});window\.kettuGenUi=/.exec(standalone)
    expect(standaloneMatch).not.toBeNull()
    expect(JSON.parse(standaloneMatch![1]!)).toEqual(trickyState)
    expect(standaloneMatch![1]).not.toContain('</script>')
    expect(standaloneMatch![1]).not.toContain('TAIL_MARKER')
  })

  it('skips leading and inline HTML comments containing <head> or <html> so CSP and bridge are never commented out', () => {
    const commentedDoc =
      '<!-- custom <head> -->\n<!doctype html>\n<!-- <html><head> -->\n<html lang="en"><!-- <head> --><head data-real="1"><title>Hi</title></head><body>ok</body></html>'

    const genuiDoc = buildGenUiSandboxedSrcDoc(
      commentedDoc,
      'tok-2',
      { ok: true },
      false,
      LIGHT_THEME,
    )
    const realHeadEnd = genuiDoc.indexOf('<head data-real="1">') + '<head data-real="1">'.length
    const cspIdx = genuiDoc.indexOf(`content="${GENUI_SANDBOX_CSP}"`)
    const bridgeIdx = genuiDoc.indexOf('window.kettuGenUi = api;')
    expect(cspIdx).toBeGreaterThan(realHeadEnd)
    expect(bridgeIdx).toBeGreaterThan(realHeadEnd)
    expect(genuiDoc.slice(0, genuiDoc.indexOf('<html lang="en">'))).not.toContain(
      'Content-Security-Policy',
    )
    expect(countOccurrences(genuiDoc, 'http-equiv="Content-Security-Policy"')).toBe(1)

    const decisionDoc = wrapDecisionSandboxedHtml(commentedDoc)
    const decHeadEnd = decisionDoc.indexOf('<head data-real="1">') + '<head data-real="1">'.length
    expect(decisionDoc.indexOf(`content="${GENUI_SANDBOX_CSP}"`)).toBeGreaterThan(decHeadEnd)
    expect(decisionDoc.slice(0, decisionDoc.indexOf('<html lang="en">'))).not.toContain(
      'Content-Security-Policy',
    )
    expect(countOccurrences(decisionDoc, 'http-equiv="Content-Security-Policy"')).toBe(1)

    // Commented <head> before <html> without a real <head> synthesizes <head> after real <html>.
    const noRealHead = '<!-- <head></head> --><html lang="zh"><body><p>Body</p></body></html>'
    const decNoHead = wrapDecisionSandboxedHtml(noRealHead)
    expect(decNoHead).toContain(
      '<!-- <head></head> --><html lang="zh"><head><meta http-equiv="Content-Security-Policy"',
    )
    expect(countOccurrences(decNoHead, 'http-equiv="Content-Security-Policy"')).toBe(1)

    // Abruptly-closed HTML5 comments (`<!-->` and `<!--->`) still locate the following real <head>.
    expect(findDocumentHeadTarget('<!--><head></head><body>x</body>')).toEqual({
      kind: 'head',
      end: '<!--><head>'.length,
    })
    expect(findDocumentHeadTarget('<!---><head></head><body>x</body>')).toEqual({
      kind: 'head',
      end: '<!---><head>'.length,
    })
  })

  it('does not inject into fake <head>/<html> inside raw-text elements, body markup, or unclosed comments', () => {
    const cases = [
      '<script>const x = "<head></head>";</script><div>hi</div>',
      '<style>/* <head> */</style><head></head><body>hi</body>',
      '<textarea><head></head></textarea>',
      '<div>body first</div><head></head>',
      'leading text <html><head></head></html>',
      '<!-- unclosed comment <head></head>',
    ]
    for (const html of cases) {
      expect(findDocumentHeadTarget(html), html).toBeNull()
      const genui = buildGenUiSandboxedSrcDoc(html, 'tok-3', {}, false, LIGHT_THEME)
      expect(genui.startsWith('<!doctype html><html><head><meta ')).toBe(true)
      expect(genui.endsWith(`</head><body>${html}</body></html>`)).toBe(true)
      expect(countOccurrences(genui, 'http-equiv="Content-Security-Policy"')).toBe(1)

      const dec = wrapDecisionSandboxedHtml(html)
      expect(dec.startsWith('<!doctype html><html><head><meta charset="utf-8"><meta ')).toBe(true)
      expect(dec.endsWith(`</head><body>${html}</body></html>`)).toBe(true)
      expect(countOccurrences(dec, 'http-equiv="Content-Security-Policy"')).toBe(1)
    }
  })

  it('handles explicit <head lang=...>, quoted > attributes, <html> without <head>, and raw fragments cleanly', () => {
    // Explicit <head lang="en"> without <html> wrapper.
    const headOnly = '<head lang="en"><title>Only Head</title></head><body>hi</body>'
    const headInjected = buildGenUiSandboxedSrcDoc(headOnly, 'tok-4', { a: 1 }, true, LIGHT_THEME)
    expect(headInjected.startsWith('<head lang="en"><meta ')).toBe(true)
    expect(countOccurrences(headInjected, 'http-equiv="Content-Security-Policy"')).toBe(1)
    expect(countOccurrences(headInjected, 'window.kettuGenUi = api;')).toBe(1)

    // Attribute value containing `>` must not split the <head> open tag.
    const quotedGt = '<head data-title="a>b"><title>Ok</title></head><body>hi</body>'
    const injectedQuoted = injectSandboxedHtmlHead(quotedGt, '<meta name="k" content="$$1">')
    expect(injectedQuoted).toBe(
      '<head data-title="a>b"><meta name="k" content="$$1"><title>Ok</title></head><body>hi</body>',
    )

    // <html> without <head>.
    const htmlOnly = '<!doctype html><html dir="rtl"><body><main>hi</main></body></html>'
    const htmlInjected = buildGenUiSandboxedSrcDoc(htmlOnly, 'tok-5', {}, false, LIGHT_THEME)
    expect(htmlInjected.startsWith('<!doctype html><html dir="rtl"><head><meta ')).toBe(true)
    expect(htmlInjected).toContain('</head><body><main>hi</main></body></html>')
    expect(countOccurrences(htmlInjected, 'http-equiv="Content-Security-Policy"')).toBe(1)

    // Raw HTML fragment.
    const fragment = '<canvas id="c"></canvas><script>window.kettuGenUi.resize(240)</script>'
    const fragInjected = buildGenUiSandboxedSrcDoc(fragment, 'tok-6', {}, false, LIGHT_THEME)
    expect(fragInjected.startsWith('<!doctype html><html><head><meta ')).toBe(true)
    expect(fragInjected.endsWith(`</head><body>${fragment}</body></html>`)).toBe(true)
    expect(countOccurrences(fragInjected, 'http-equiv="Content-Security-Policy"')).toBe(1)
    expect(countOccurrences(fragInjected, 'window.kettuGenUi = api;')).toBe(1)
  })

  it('escapes <, >, and Unicode line separators in safeInlineJson', () => {
    const raw = safeInlineJson({ s: '</script><!--\u2028\u2029-->' })
    expect(raw).not.toContain('<')
    expect(raw).not.toContain('>')
    expect(raw).not.toContain('\u2028')
    expect(raw).not.toContain('\u2029')
    expect(JSON.parse(raw)).toEqual({ s: '</script><!--\u2028\u2029-->' })
  })
})
