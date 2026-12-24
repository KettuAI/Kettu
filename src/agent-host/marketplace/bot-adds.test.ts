import { describe, expect, it } from 'vitest'
import { editBotTools, type BotToolItem, type BotToolsEdit } from '@shared/bot-tools'
import type { SessionRecord } from '../storage'
import { BotAdds } from './bot-adds'

const pdf: BotToolItem = { kind: 'skill', id: 'a/b:pdf', name: 'pdf', source: 'catalog' }

function harness(record: Partial<SessionRecord>, outside = false) {
  const bot = { id: 'bot-1', name: 'Researcher', ownTools: [] as BotToolItem[] }
  const uninstalled: string[] = []
  const adds = new BotAdds({
    record: () => record as SessionRecord,
    botAbove: (r) => (r.bot ? r : null),
    fromOutside: () => outside,
    bot: (id) => (id === bot.id ? bot : undefined),
    change: async (_id, edit: BotToolsEdit) => {
      bot.ownTools = editBotTools(bot.ownTools, edit)
    },
    uninstall: async (item) => void uninstalled.push(item.id),
  })
  return { adds, bot, uninstalled }
}

const inBot = { bot: { botId: 'bot-1' } } as Partial<SessionRecord>

describe('installs in a Bot’s session', () => {
  it('are for that Bot, unless the user asked for everyone; elsewhere for every session', () => {
    expect(harness(inBot).adds.targetOf('s', false)).toEqual({ id: 'bot-1', name: 'Researcher' })
    expect(harness(inBot).adds.targetOf('s', true)).toBeNull()
    expect(harness({}).adds.targetOf('s', false)).toBeNull()
  })

  it('are refused in work that came from outside, and in work of another computer’s Bot', () => {
    expect(() => harness(inBot, true).adds.targetOf('s', false)).toThrow(/outside/)
    expect(() => harness(inBot, true).adds.targetOf('s', true)).toThrow(/outside/)
    const away = { bot: { botId: 'bot-9' } } as Partial<SessionRecord>
    expect(() => harness(away).adds.targetOf('s', false)).toThrow(/another computer/)
  })

  it('are undone from the list, and off the computer only when the install brought them', async () => {
    const { adds, bot, uninstalled } = harness(inBot)
    const target = adds.targetOf('s', false)!
    await adds.give(target, pdf)
    expect(adds.has(target, pdf)).toBe(true)
    await adds.undo({ ...target, had: true }, pdf)
    expect([bot.ownTools, uninstalled]).toEqual([[], []])
    await adds.give(target, pdf)
    await adds.undo(target, pdf)
    expect([bot.ownTools, uninstalled]).toEqual([[], [pdf.id]])
    await expect(adds.undo(target, pdf)).rejects.toThrow()
  })
})
