import { beforeEach, describe, expect, it, vi } from 'vitest'

// Each test starts without the list of public suffixes, as the app does.
async function fresh() {
  vi.resetModules()
  const [links, domains] = await Promise.all([
    import('./link-open'),
    import('@renderer/lib/site-domain'),
  ])
  return { ...links, ...domains }
}

describe('remembered link sites', () => {
  let app: Awaited<ReturnType<typeof fresh>>
  beforeEach(async () => {
    app = await fresh()
  })

  const remembered = { 'example.com': 'session', 'mine.vercel.app': 'browser' } as const

  it('cover no more than their own host before the list of domains is read', () => {
    expect(app.rememberedDestination('https://example.com/a', remembered)).toBe('session')
    expect(app.rememberedDestination('https://docs.example.com/', remembered)).toBeUndefined()
    expect(app.rememberedDestination('https://example.com.evil.test/', remembered)).toBeUndefined()
    expect(app.linkHost('https://docs.example.com:8080/')).toEqual({
      prefix: '',
      domain: 'docs.example.com',
      port: ':8080',
    })
    // Nothing is remembered by a host whose domain cannot be told yet.
    expect(app.linkSite('https://docs.example.com/')).toBeNull()
  })

  it('cover their domain, but no other customer of a shared one, once it is read', async () => {
    await app.loadSiteDomains()
    expect(app.rememberedDestination('https://docs.example.com/', remembered)).toBe('session')
    expect(app.rememberedDestination('https://example.com.evil.test/', remembered)).toBeUndefined()
    expect(app.rememberedDestination('https://mine.vercel.app/', remembered)).toBe('browser')
    expect(app.rememberedDestination('https://other.vercel.app/', remembered)).toBeUndefined()
    expect(app.linkSite('https://docs.example.com/')).toBe('example.com')
  })

  it('are told by the list before a click is planned', async () => {
    const plan = vi.fn(() => app.hasSiteDomains())
    app.withSiteDomains(plan)
    expect(plan).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(plan).toHaveReturnedWith(true))
    app.withSiteDomains(plan)
    expect(plan).toHaveBeenCalledTimes(2)
  })
})
