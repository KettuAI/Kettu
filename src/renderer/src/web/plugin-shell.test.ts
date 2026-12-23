import { afterEach, expect, it, vi } from 'vitest'
import { sandboxFrameCsp } from '@shared/artifact-policy'
import { NO_CONNECTIONS } from '@shared/plugin-frame/policy'
import { claimFeature, hello } from '@shared/remote/link'
import { PLUGIN_FRAMES_FEATURE } from '@shared/remote/protocol'
import { hasPluginShell } from './plugin-shell'

afterEach(() => vi.unstubAllGlobals())

function serve(answer: () => Promise<Response>): Promise<boolean> {
  const fetched = vi.fn<(address: string) => Promise<Response>>(answer)
  vi.stubGlobal('trustedTypes', {})
  vi.stubGlobal('fetch', fetched)
  return hasPluginShell().finally(() =>
    expect(fetched.mock.calls[0]![0]).toBe('/_kettu/frame-strict'),
  )
}

it('draws plugins’ pages only where the server refuses them every connection', async () => {
  const page = (headers: Record<string, string>, status = 200) =>
    serve(async () => new Response('', { status, headers }))
  const policy = { 'Content-Security-Policy': sandboxFrameCsp('strict') }
  expect(await page({ ...policy, ...NO_CONNECTIONS })).toBe(true)
  // A server that does not send the header yet, one that lets something through, and one without
  // the page.
  expect(await page(policy)).toBe(false)
  expect(await page({ ...policy, 'Connection-Allowlist': '(*)' })).toBe(false)
  expect(await page({ ...policy, ...NO_CONNECTIONS }, 404)).toBe(false)
  expect(await serve(async () => Promise.reject(new TypeError('Failed to fetch')))).toBe(false)
})

it('says so to the host only once that is known', () => {
  const said = () => hello({ kind: 'web', version: '1.0.0', platform: 'macOS' }).features
  expect(said()).not.toContain(PLUGIN_FRAMES_FEATURE)
  claimFeature(PLUGIN_FRAMES_FEATURE)
  expect(said()).toContain(PLUGIN_FRAMES_FEATURE)
})
