import { expect, it } from 'vitest'
import { PLUGIN_FRAME_CSP } from '@shared/plugin-frame/policy'
import { frameDocument } from '@renderer/lib/plugin-frame/document'

const config = {
  view: 'desk',
  params: { q: '</script><script>alert(1)</script>' },
  locale: 'en',
  theme: { mode: 'dark' as const, tokens: {} },
  fit: false,
}

it('puts the policy and Kettu’s script before anything of the page', () => {
  const html = frameDocument('<html><head><script>own()</script>', config)
  const policy = html.indexOf(PLUGIN_FRAME_CSP)
  const script = html.indexOf('__kettuPluginFrame.start(')
  expect(policy).toBeGreaterThan(0)
  expect(script).toBeGreaterThan(policy)
  expect(html.indexOf('own()')).toBeGreaterThan(script)
  // Nothing the page is opened with closes the script it is written in.
  expect(html.match(/<\/script>/g)).toHaveLength(2)
})

it('leaves no frame written into the page', () => {
  const html = frameDocument('<iframe srcdoc="a"></iframe><IFRAME SrcDoc=b>', config)
  const page = html.slice(html.lastIndexOf('</style>'))
  expect(page).not.toMatch(/srcdoc[^_]/i)
})

it('writes no element into the page that can hold a document', () => {
  const kinds = ['iframe', 'FRAME', 'frameset', 'fencedframe', 'Object', 'embed']
  const own = kinds.map((kind) => `<${kind}></${kind}><${kind}/a><template><${kind}\n>`).join('')
  const html = frameDocument(
    `${own}<script>if(i<frame )go()</script><x-frame></x-frame><embed`,
    config,
  )
  const page = html.slice(html.lastIndexOf('</style>'))
  expect(page).not.toMatch(/<(?:i?frame|frameset|fencedframe|object|embed)(?:[\s/>]|$)/i)
  // A script means the same after it, and an element of the page's own is no frame.
  expect(page).toContain('if(i< frame )go()')
  expect(page).toContain('<x-frame></x-frame>')
})
