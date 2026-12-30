import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import MarkdownImpl from '@renderer/features/session/markdown/markdown-impl'
import { rehypePlugins } from '@renderer/features/session/markdown/rehype'
import { cjkPlugin, remarkPlugins } from '@renderer/features/session/markdown/remark'
import { applyLanguage } from '@renderer/lib/i18n'
import { mountGuard, seedStores, settle } from './fixtures'

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
})

describe('Markdown bound plugin pipelines (#14474)', () => {
  it('pre-binds static plugin option tuples so Streamdown processor cache skips JSON.stringify', () => {
    for (const entry of rehypePlugins) expect(Array.isArray(entry)).toBe(false)
    for (const entry of remarkPlugins) expect(Array.isArray(entry)).toBe(false)
    for (const entry of cjkPlugin.remarkPluginsBefore) expect(Array.isArray(entry)).toBe(false)
    for (const entry of cjkPlugin.remarkPluginsAfter) expect(Array.isArray(entry)).toBe(false)
  })

  it('preserves HTML sanitization, single-tilde safety, and double-tilde strikethrough', async () => {
    const md = [
      'Home paths ~/a and ~/b stay plain, while ~~removed~~ strikes through.',
      '',
      '<script>alert(1)</script><a href="javascript:alert(2)">bad</a>',
    ].join('\n')

    const { container } = render(
      <TooltipProvider>
        <MarkdownImpl markdown={md} streaming />
      </TooltipProvider>,
      guard.rootOptions,
    )

    await waitFor(() => expect(container.querySelector('del')?.textContent).toBe('removed'))
    expect(container.querySelectorAll('del')).toHaveLength(1)
    expect(container.textContent).toContain('~/a and ~/b')
    expect(container.querySelector('script')).toBeNull()
    const badLink = container.querySelector('a[href^="javascript:"]')
    expect(badLink).toBeNull()
  })
})
