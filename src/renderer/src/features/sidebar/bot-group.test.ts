import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SEARCH_ACTIONS } from '../search/search-model'

describe('BotsGroup always-visible sidebar entry', () => {
  const source = readFileSync(join(import.meta.dirname, 'bot-group.tsx'), 'utf8')

  it('keeps the Bots section visible when loaded with 0 Bots so users can create their first Bot', () => {
    expect(source).not.toContain('bots.length === 0) return null')
    expect(source).toContain('if (!loaded) return null')
    expect(source).toContain('bots.length === 0 ?')
    expect(source).toContain('openBotEditor(null)')
  })

  it('exposes newBot in the global Cmd+K search action list', () => {
    expect(SEARCH_ACTIONS).toContain('newBot')
  })
})
