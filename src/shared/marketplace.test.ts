import { describe, expect, it } from 'vitest'
import { displayTitle } from './marketplace'

describe('displayTitle', () => {
  it('formats common technical acronyms and brand slugs cleanly', () => {
    expect(displayTitle('aspnet-core')).toBe('ASP.NET Core')
    expect(displayTitle('cf-cli')).toBe('CF CLI')
    expect(displayTitle('chatgpt-apps')).toBe('ChatGPT Apps')
    expect(displayTitle('gh-fix-ci')).toBe('gh fix CI')
    expect(displayTitle('oauth-helper')).toBe('OAuth helper')
    expect(displayTitle('nextjs-patterns')).toBe('Next.js patterns')
    expect(displayTitle('code-review')).toBe('Code review')
    expect(displayTitle('brand-guidelines')).toBe('Brand guidelines')
  })

  it('leaves already formatted or mixed-case titles untouched', () => {
    expect(displayTitle('GitHub Issues')).toBe('GitHub Issues')
    expect(displayTitle('Test-first feature')).toBe('Test-first feature')
  })
})
