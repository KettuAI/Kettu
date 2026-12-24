import { describe, expect, it } from 'vitest'
import { withRuntime } from './artifact-page'
import { RUNTIME_VERSION, type RuntimeConfig } from './artifact-runtime/page-messages'
import { doctypeEnd, startsWithSvg } from './leading-markup'

const NOTES = '<!-- a note -->\n'.repeat(5_000)

/** Runs `check`, which has a second for what takes a few milliseconds. */
function atOnce(check: () => void): void {
  const started = performance.now()
  check()
  expect(performance.now() - started).toBeLessThan(1_000)
}

describe('doctypeEnd', () => {
  it('finds a doctype after spaces and comments alone', () => {
    for (const before of ['', '\uFEFF \n', '<!-- a -->', '<!-- > <p> -- -->\n<!----> ']) {
      const start = `${before}<!DOCTYPE html>`
      expect(doctypeEnd(`${start}<html>`), start).toBe(start.length)
    }
    for (const html of [
      '',
      '<html>',
      '<p>a</p><!doctype html>',
      '<!doctype html',
      '<!-- <!doctype html>',
      // The comment ends at its first `-->`, and text is no part of a page's start.
      '<!-- a --> b --><!doctype html>',
    ]) {
      expect(doctypeEnd(html), html).toBe(0)
    }
  })

  it('reads thousands of comments at once', () => {
    atOnce(() => {
      expect(doctypeEnd(`${NOTES}<!doctype html><p>`)).toBe(NOTES.length + 15)
      expect(doctypeEnd(`${NOTES}<div>`)).toBe(0)
      expect(doctypeEnd(`<!-- a -->${'<p></p><!-- a --><!-- b -->'.repeat(5_000)}`)).toBe(0)
      expect(doctypeEnd(`${NOTES}<!-- open`)).toBe(0)
    })
  })
})

describe('withRuntime', () => {
  it('puts the runtime after a doctype that follows thousands of comments, or first', () => {
    const config: RuntimeConfig = {
      v: RUNTIME_VERSION,
      transport: 'port',
      path: 'index.html',
      mark: 'a',
    }
    atOnce(() => {
      const page = withRuntime(`${NOTES}<!doctype html><p>Hi</p>`, config)
      expect(page.startsWith(`${NOTES}<!doctype html><script>`)).toBe(true)
      expect(withRuntime(`${NOTES}<p>Hi</p>`, config).startsWith('<script>')).toBe(true)
    })
  })
})

describe('startsWithSvg', () => {
  it('takes what may stand before the first element', () => {
    for (const text of [
      '<svg>',
      '\uFEFF\n<SVG xmlns="a">',
      '<?xml version="1.0"?>\n<!-- a --><!DOCTYPE svg PUBLIC "a" "b">\n<svg/>',
      '<!DOCTYPE svg [ <!ENTITY a "[b]"> ] >\n<!-- a -->\n<svg\n>',
    ]) {
      expect(startsWithSvg(text), text).toBe(true)
    }
    for (const text of [
      '',
      '<svgs>',
      '<html><svg>',
      'a <svg>',
      '<!-- <svg>',
      '<!-- a --> b --><svg>',
      '<!DOCTYPE svg [ <svg>',
      '<!DOCTYPE svg [ a ]> b ]><svg>',
      '<!-- a --><?xml version="1.0"?><svg>',
    ]) {
      expect(startsWithSvg(text), text).toBe(false)
    }
  })

  it('reads thousands of comments and doctypes at once', () => {
    const types = '<!DOCTYPE svg [ a ]>\n'.repeat(5_000)
    atOnce(() => {
      for (const before of [NOTES, types, `${types}${NOTES}`]) {
        expect(startsWithSvg(`${before}<svg>`)).toBe(true)
        expect(startsWithSvg(`${before}<html>`)).toBe(false)
      }
    })
  })
})
