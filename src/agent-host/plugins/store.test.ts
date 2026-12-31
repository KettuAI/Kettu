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

  it('preserves >32 card locale entries (including zh-CN at the end) identically across restart', () => {
    const locales: Record<string, { name?: string; description?: string }> = {}
    for (let i = 0; i < 40; i++) {
      locales[`lang-${i}`] = { name: `Board ${i}`, description: `Shows tasks (${i}).` }
    }
    locales['zh-CN'] = { name: '冲刺看板', description: '按状态展示冲刺任务。' }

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
                locales,
                path: 'cards/board',
              },
            ],
          },
        },
      },
    }
    const parsed = parsePluginsFile(JSON.parse(JSON.stringify(file)) as Record<string, unknown>)
    if (typeof parsed === 'string') throw new Error(parsed)
    const restored = Object.values(parsed.plugins)[0]?.contents.cards?.[0]?.locales
    expect(Object.keys(restored ?? {})).toHaveLength(41)
    expect(restored?.['zh-CN']).toEqual({ name: '冲刺看板', description: '按状态展示冲刺任务。' })
    expect(restored).toEqual(locales)
  })

  it('enforces card folder path shapes, drops empty titles, and blocks __proto__ locale keys on restore', () => {
    const raw = JSON.parse(
      JSON.stringify({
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
                  title: '   ',
                  description: 'Valid card.',
                  path: 'sh.kettu/cards/board',
                  locales: JSON.parse(
                    '{"zh-CN":{"name":"看板"},"__proto__":{"name":"Evil"},"constructor":{"name":"Bad"}}',
                  ),
                },
                { name: 'wrong-folder', description: 'not in cards/', path: 'skills/board' },
                { name: 'nested-too-deep', description: 'nested', path: 'cards/a/b' },
                { name: 'hidden', description: 'dot dir', path: 'cards/.board' },
              ],
            },
          },
        },
      }),
    ) as Record<string, unknown>
    const parsed = parsePluginsFile(raw)
    if (typeof parsed === 'string') throw new Error(parsed)
    const cards = Object.values(parsed.plugins)[0]?.contents.cards
    expect(cards).toEqual([
      {
        name: 'board',
        description: 'Valid card.',
        locales: { 'zh-CN': { name: '看板' } },
        path: 'sh.kettu/cards/board',
      },
    ])
    expect(Object.prototype.hasOwnProperty.call(cards?.[0]?.locales ?? {}, '__proto__')).toBe(false)
  })
})
