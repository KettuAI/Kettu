import { describe, expect, it } from 'vitest'
import {
  CARD_DOCUMENT_CHARS,
  CARD_HEIGHT,
  CARD_KEEP_CHARS,
  CARD_SEND_CHARS,
  cardDocument,
  readCardSaid,
  withCardAssets,
} from './market-card-page'

const TOKEN = 'token'
const said = (message: Record<string, unknown>) =>
  readCardSaid({ channel: 'kettu-card', token: TOKEN, ...message }, TOKEN)

describe('readCardSaid', () => {
  it('takes nothing without the token of its frame', () => {
    expect(said({ type: 'ready' })).toEqual({ type: 'ready' })
    expect(readCardSaid({ channel: 'kettu-card', token: 'x', type: 'ready' }, TOKEN)).toBeNull()
    expect(readCardSaid({ channel: 'other', token: TOKEN, type: 'ready' }, TOKEN)).toBeNull()
    for (const data of [null, 'ready', 1, []]) expect(readCardSaid(data, TOKEN)).toBeNull()
    expect(said({ type: 'open', url: 'https://example.com' })).toBeNull()
  })

  it('holds what a card says to its limits', () => {
    expect(said({ type: 'size', height: 1e9 })).toEqual({ type: 'size', height: CARD_HEIGHT.most })
    expect(said({ type: 'size', height: -1 })).toEqual({ type: 'size', height: CARD_HEIGHT.least })
    expect(said({ type: 'size', height: 240.8 })).toEqual({ type: 'size', height: 240.8 })
    expect(said({ type: 'size', height: 240.6667 })).toEqual({ type: 'size', height: 240.67 })
    expect(said({ type: 'size', height: '10' })).toBeNull()
    expect(said({ type: 'size', height: Number.NaN })).toBeNull()
    expect(said({ type: 'send', text: 'x'.repeat(CARD_SEND_CHARS + 9) })).toEqual({
      type: 'send',
      text: 'x'.repeat(CARD_SEND_CHARS),
    })
    expect(said({ type: 'send', text: '  ' })).toBeNull()
    expect(said({ type: 'send', text: { toString: () => 'x' } })).toBeNull()
    expect(said({ type: 'keep', value: 'x'.repeat(CARD_KEEP_CHARS) })).toBeNull()
    expect(said({ type: 'keep', value: { at: 1 } })).toEqual({ type: 'keep', value: { at: 1 } })
  })
})

describe('the document of a card', () => {
  it('puts the policy ahead of everything the card brings', () => {
    const theme = { mode: 'light' as const, vars: { '--text-primary': '</script><b>' } }
    for (const page of [
      '<script>go()</script>',
      '<!doctype html><html><head><script>go()</script></head></html>',
      '<!-- <head> --><html lang="en"><body><script>go()</script></body></html>',
    ]) {
      const document = cardDocument(page, TOKEN, theme)
      expect(document).toMatch(/^\s*(?:<!--.*?-->\s*)?<!doctype html>/i)
      expect(document.indexOf('Content-Security-Policy')).toBeGreaterThan(0)
      expect(document.indexOf('Content-Security-Policy')).toBeLessThan(document.indexOf('go()'))
      expect(document).not.toContain('</script><b>')
      expect(document).toContain('body.getBoundingClientRect().height')
      expect(document).toContain('Math.abs(next - height) >= 0.25')
    }
  })

  it('puts in its own files only, and no more than there is room for', () => {
    const page =
      '<img src="assets/a.png"><img src=\'./assets/b.png\'><i style="x:url(assets/a.png)">'
    expect(withCardAssets(page, { 'assets/a.png': 'data:A' })).toBe(
      '<img src="data:A"><img src=\'./assets/b.png\'><i style="x:url(data:A)">',
    )
    expect(withCardAssets('<img src="assets/constructor">', {})).toContain('assets/constructor')
    const many = '<img src="assets/a.png">'.repeat(50)
    const filled = withCardAssets(many, { 'assets/a.png': 'x'.repeat(CARD_DOCUMENT_CHARS / 10) })
    expect(filled.length).toBeLessThan(CARD_DOCUMENT_CHARS * 1.01)
  })
})
