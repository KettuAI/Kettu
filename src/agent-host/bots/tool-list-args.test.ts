import { describe, expect, it } from 'vitest'
import type { BotToolFields, BotToolItem } from '@shared/bot-tools'
import type { MarketSkill } from '@shared/marketplace'
import { onlyTakesTools, toolListChanges } from './tool-list-args'

const pdf = {
  id: 'a/b:pdf',
  name: 'pdf',
  source: 'catalog',
  agents: 'all',
  on: true,
} as MarketSkill
const own: BotToolItem = { kind: 'skill', id: 'a/b:docs', name: 'docs', source: 'catalog' }
const bot: BotToolFields = { ownTools: [own] }
const library = { skills: [pdf], mcp: [] }

describe('the tool list arguments of update_bot', () => {
  it('adds what is installed, takes off what is listed, and refuses a name nothing has', () => {
    expect(toolListChanges({ addTools: ['pdf'], removeTools: ['docs'] }, bot, library)).toEqual({
      toolsEdit: {
        put: [
          {
            kind: 'skill',
            id: 'a/b:pdf',
            name: 'pdf',
            source: 'catalog',
            via: 'computer',
            title: 'PDF',
          },
        ],
        remove: [{ kind: 'skill', id: 'a/b:docs' }],
        uninstall: true,
      },
    })
    expect(() => toolListChanges({ addTools: ['nope'] }, bot, library)).toThrow(/nope/)
    expect(() => toolListChanges({ removeTools: ['pdf'] }, bot, library)).toThrow(/pdf/)
  })

  it('counts only taking away as a change a Bot may make to itself', () => {
    const change = (args: Record<string, unknown>) =>
      onlyTakesTools(
        toolListChanges(args, { ...bot, ...(args.off ? { installedTools: false } : {}) }, library),
      )
    expect(change({ removeTools: ['docs'] })).toBe(true)
    expect(change({ useInstalledTools: false })).toBe(true)
    expect(change({ addTools: ['pdf'] })).toBe(false)
    expect(change({ off: true, useInstalledTools: true })).toBe(false)
  })
})
