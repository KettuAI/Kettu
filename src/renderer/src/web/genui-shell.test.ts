// A card of an agent's reply in a browser: the frame it is written into, as the direct port and the
// hosted and relay pages answer it, and the document itself, may reach no address.
import { expect, it } from 'vitest'
import { sandboxFrameHeaders } from '@shared/artifact-policy'
import { buildGenUiSandboxedSrcDoc } from '@shared/genui'
import { PLUGIN_FRAME_CSP } from '@shared/plugin-frame/policy'
import { frameShortcuts, onFrameKey, passFrameKey } from '@renderer/lib/frame-keys'
import { cardDocument } from '@renderer/lib/plugin-frame/card'

const LOCAL = new Set(["'none'", "'unsafe-inline'", "'unsafe-eval'", 'data:', 'blob:'])

/** Whatever a policy lets a page load, connect to or go to. */
function sources(policy: string): string[] {
  return policy
    .split('; ')
    .filter((text) => /^[a-z]+-src |^(?:form-action|base-uri) /.test(text))
    .flatMap((text) => text.split(' ').slice(1))
}

const card = (html: string): string =>
  cardDocument(
    buildGenUiSandboxedSrcDoc(html, 'token', {}, false, { mode: 'light', vars: {} }),
    'en',
  )

it('refuses a card every address, in its frame and in its document', () => {
  const headers = sandboxFrameHeaders('plugin')
  expect(headers['Connection-Allowlist']).toBe('()')
  expect(headers['X-DNS-Prefetch-Control']).toBe('off')
  expect(headers['Content-Security-Policy']).toMatch(/^sandbox /)
  expect(headers['Content-Security-Policy']).not.toContain('allow-same-origin')
  const html = card('<button onclick="go()">Go</button>')
  const written = [...html.matchAll(/http-equiv="Content-Security-Policy" content="([^"]+)"/g)]
  expect(written[0]![1]).toBe(PLUGIN_FRAME_CSP)
  for (const policy of [headers['Content-Security-Policy']!, ...written.map((one) => one[1]!)]) {
    expect(sources(policy).length).toBeGreaterThan(5)
    for (const source of sources(policy)) expect(LOCAL, source).toContain(source)
  }
})

it('takes the ways out no policy covers before anything of the card runs', () => {
  const html = card('<!doctype html><html><head><script>own()</script></head><body></body></html>')
  const policy = html.indexOf(PLUGIN_FRAME_CSP)
  const doors = html.indexOf('__kettuPluginFrame.start(')
  expect(policy).toBeGreaterThan(0)
  expect(doors).toBeGreaterThan(policy)
  expect(html.indexOf('x-dns-prefetch-control')).toBeLessThan(doors)
  expect(html.indexOf('window.kettuGenUi')).toBeGreaterThan(doors)
  expect(html.indexOf('own()')).toBeGreaterThan(html.indexOf('window.kettuGenUi'))
})

it('leaves `window.kettu` to a card, whose own API may have that name', () => {
  expect(card('<p>Hi</p>')).toMatch(/__kettuPluginFrame\.start\(\{[^<]*"card":true\}\)/)
})

it('leaves no frame in a card', () => {
  const html = card('<iframe srcdoc="a"></iframe><object data="b"></object><embed src="c">')
  const page = html.slice(html.lastIndexOf('</script>'))
  expect(page).not.toMatch(/<(?:iframe|object|embed)|srcdoc=/i)
})

it('takes from a frame only the shortcuts of Kettu', () => {
  const heard: string[] = []
  const stop = onFrameKey((key) => heard.push(key.code))
  const shortcuts = frameShortcuts({ newSession: 'Mod+Shift+Y' }, 'linux', 1)
  const press = (code: string, held: { ctrlKey?: boolean; shiftKey?: boolean }): void =>
    passFrameKey(
      {
        key: code.at(-1)!.toLowerCase(),
        code,
        altKey: false,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        ...held,
      },
      shortcuts,
      'linux',
    )
  press('KeyK', { ctrlKey: true })
  press('KeyY', { ctrlKey: true, shiftKey: true })
  // Typed text, copying, the browser's own and what another shortcut replaced.
  press('KeyK', {})
  press('KeyC', { ctrlKey: true })
  press('KeyR', { ctrlKey: true })
  press('KeyN', { ctrlKey: true })
  press('Digit2', { ctrlKey: true })
  stop()
  expect(heard).toEqual(['KeyK', 'KeyY'])
})
