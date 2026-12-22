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
