import { describe, expect, it } from 'vitest'
import { parseBotChannels } from './manifest'
import { parsePluginsFile } from './store'

const both = (en: string, zh: string) => ({ en, 'zh-CN': zh })

describe('the stored Bot channels', () => {
  it('keep every language of their connection fields when read back (#10658)', () => {
    const botChannels = parseBotChannels(
      [
        {
          id: 'chat',
          title: both('Chat', '聊天'),
          connection: {
            ownerIdentity: 'platform',
            noun: both('app', '应用'),
            fields: [
              {
                key: 'region',
                type: 'select',
                title: both('Service region', '服务区域'),
                description: both('Where the app is', '应用所在的区域'),
                options: [
                  { value: 'cn', title: both('China', '中国') },
                  { value: 'other', title: 'Other' },
                ],
                default: 'cn',
              },
              { key: 'secret', type: 'secret', title: 'App secret', required: true },
            ],
          },
        },
      ],
      'botChannels',
      [],
    )
    expect(botChannels[0]!.connection!.fields[0]).toMatchObject({
      title: 'Service region',
      titles: both('Service region', '服务区域'),
    })
    const read = (stored: unknown) => {
      const file = {
        plugins: {
          p0123456789ab: {
            source: { kind: 'github', url: 'https://github.com/example/chat' },
            dir: 'v-0123456789ab',
            installedAt: 1,
            updatedAt: 1,
            contents: { name: 'chat', permissions: ['bots.bridge'], botChannels: stored },
          },
        },
      }
      const parsed = parsePluginsFile(JSON.parse(JSON.stringify(file)) as Record<string, unknown>)
      if (typeof parsed === 'string') throw new Error(parsed)
      return Object.values(parsed.plugins)[0]?.contents.botChannels
    }
    expect(read(botChannels)).toEqual(botChannels)
    // Once more, as the next start reads what this one saved.
    expect(read(read(botChannels))).toEqual(botChannels)
  })
})

describe('the stored plugin cards', () => {
  it('persists valid card entries and drops invalid ids or traversal paths', () => {
    const file = {
      plugins: {
        p0123456789ab: {
          source: { kind: 'github', url: 'https://github.com/example/sprint-kit' },
          dir: 'v-0123456789ab',
          installedAt: 1,
          updatedAt: 1,
          contents: {
            name: 'sprint-kit',
            cards: [
              {
                name: 'board',
                title: 'Sprint board',
                description: 'Shows sprint tasks.',
                locales: { 'zh-CN': { name: '冲刺看板' } },
                path: 'cards/board',
              },
              { name: '../evil', description: 'bad id', path: 'cards/evil' },
              { name: 'escape', description: 'bad path', path: '../escape' },
            ],
          },
        },
      },
    }
    const parsed = parsePluginsFile(JSON.parse(JSON.stringify(file)) as Record<string, unknown>)
    if (typeof parsed === 'string') throw new Error(parsed)
    expect(Object.values(parsed.plugins)[0]?.contents.cards).toEqual([
      {
        name: 'board',
        title: 'Sprint board',
        description: 'Shows sprint tasks.',
        locales: { 'zh-CN': { name: '冲刺看板' } },
        path: 'cards/board',
      },
    ])
  })

  it('restores more than 500 accepted plugin cards without truncating at MAX_ITEMS', () => {
    const cards = Array.from({ length: 550 }, (_, i) => ({
      name: `card-${i}`,
      title: `Card ${i}`,
      description: 'Valid card.',
      path: `cards/card-${i}`,
    }))
    const file = {
      plugins: {
        p0123456789ab: {
          source: { kind: 'github', url: 'https://github.com/example/sprint-kit' },
          dir: 'v-0123456789ab',
          installedAt: 1,
          updatedAt: 1,
          contents: { name: 'sprint-kit', cards },
        },
      },
    }
    const parsed = parsePluginsFile(JSON.parse(JSON.stringify(file)) as Record<string, unknown>)
    if (typeof parsed === 'string') throw new Error(parsed)
    expect(Object.values(parsed.plugins)[0]?.contents.cards).toHaveLength(550)
  })
})
