import { describe, expect, it } from 'vitest'
import type { MarketListing } from './market-publish'
import {
  communityAbout,
  communityDescription,
  communityName,
  hasCommunityLocaleText,
  itemText,
  mergeCommunityLocales,
  pluginContentsLocales,
  resolveCommunityAbout,
  workflowLocalesToMarket,
  type CommunityItem,
} from './market-community'

function makeItem(overrides: Partial<CommunityItem> = {}): CommunityItem {
  return {
    id: 'abc2345672',
    handle: 'kettu-labs',
    slug: 'telegram-bot',
    name: 'Telegram Bot',
    kind: 'agent-plugin',
    description: 'Bidirectional Telegram Bot channel for Kettu Bots over direct long polling.',
    visibility: 'public',
    official: true,
    version: '1.0.0',
    installs: 120,
    updatedAt: '2026-12-09T00:00:00Z',
    ...overrides,
  }
}

function makeListing(overrides: Partial<MarketListing> = {}): MarketListing {
  return {
    id: 'abc2345672',
    handle: 'kettu-labs',
    slug: 'telegram-bot',
    name: 'Telegram Bot',
    kind: 'agent-plugin',
    description: 'Bidirectional Telegram Bot channel for Kettu Bots over direct long polling.',
    about:
      'Bidirectional Telegram Bot channel for Kettu Bots over direct long polling without exposing a public port.',
    visibility: 'public',
    official: true,
    version: '1.0.0',
    versions: ['1.0.0'],
    installs: 120,
    updatedAt: '2026-12-09T00:00:00Z',
    mine: false,
    ...overrides,
  }
}

describe('communityName & communityDescription localization', () => {
  it('优先匹配精确 locale，随后按语言前缀与默认英文逐级回退', () => {
    const item = makeItem({
      locales: {
        'zh-CN': {
          title: 'Telegram 机器人',
          description: '通过本机直连长轮询接入 Kettu Bots。',
        },
        zh: {
          title: 'Telegram 通用中文',
          description: '通用中文短简介。',
        },
        en: {
          title: 'Telegram Bot (EN)',
          description: 'English locale description.',
        },
      },
    })

    expect(communityName(item, 'zh-CN')).toBe('Telegram 机器人')
    expect(communityDescription(item, 'zh-CN')).toBe('通过本机直连长轮询接入 Kettu Bots。')
    expect(communityName(item, 'zh_cn')).toBe('Telegram 机器人')

    expect(communityName(item, 'zh-TW')).toBe('Telegram 通用中文')
    expect(communityDescription(item, 'zh-TW')).toBe('通用中文短简介。')

    expect(communityName(item, 'ja-JP')).toBe('Telegram Bot (EN)')
    expect(communityDescription(item, 'ja-JP')).toBe('English locale description.')
  })

  it('跳过空白字段并防御原型链属性名', () => {
    const item = makeItem({
      locales: {
        'zh-CN': { title: 'Telegram 机器人', description: '   ' },
      },
    })

    expect(communityName(item, 'zh-CN')).toBe('Telegram 机器人')
    expect(communityDescription(item, 'zh-CN')).toBe(
      'Bidirectional Telegram Bot channel for Kettu Bots over direct long polling.',
    )
    expect(communityName(item, 'constructor')).toBe('Telegram Bot')
    expect(communityDescription(item, 'toString')).toBe(
      'Bidirectional Telegram Bot channel for Kettu Bots over direct long polling.',
    )

    const empty = makeItem({ description: '  ' })
    expect(communityDescription(empty, 'zh-CN')).toBeNull()
  })
})

describe('resolveCommunityAbout & communityAbout (#4709)', () => {
  it('按精确 locale -> 语言前缀 -> en -> 原始 about 解析并区分是否回退英文', () => {
    const listing = makeListing({
      locales: {
        'zh-CN': {
          about: '基于本机直连长轮询的双向 Telegram Bot 渠道插件，无需暴露公网端口。',
        },
        zh: {
          about: '通用中文长简介。',
        },
        en: {
          about: 'English locale long about text.',
        },
      },
    })

    expect(resolveCommunityAbout(listing, 'zh-CN')).toEqual({
      text: '基于本机直连长轮询的双向 Telegram Bot 渠道插件，无需暴露公网端口。',
      source: 'exact',
      englishFallback: false,
    })
    expect(communityAbout(listing, 'zh_cn')).toBe(
      '基于本机直连长轮询的双向 Telegram Bot 渠道插件，无需暴露公网端口。',
    )

    expect(resolveCommunityAbout(listing, 'zh-TW')).toEqual({
      text: '通用中文长简介。',
      source: 'prefix',
      englishFallback: false,
    })

    expect(resolveCommunityAbout(listing, 'ja-JP')).toEqual({
      text: 'English locale long about text.',
      source: 'en',
      englishFallback: true,
    })

    expect(resolveCommunityAbout(listing, 'en')).toEqual({
      text: 'English locale long about text.',
      source: 'exact',
      englishFallback: false,
    })
    expect(resolveCommunityAbout(listing, 'en-US')).toEqual({
      text: 'English locale long about text.',
      source: 'prefix',
      englishFallback: false,
    })
  })

  it('中文界面下仅有短简介译文、缺少 about 译文时回退英文并标记 englishFallback', () => {
    const listing = makeListing({
      locales: {
        'zh-CN': {
          title: 'Telegram Bot',
          description: '通过本机直连长轮询，把 Telegram 接入 Kettu Bots。',
          about: '   ',
        },
      },
    })

    expect(resolveCommunityAbout(listing, 'zh-CN')).toEqual({
      text: 'Bidirectional Telegram Bot channel for Kettu Bots over direct long polling without exposing a public port.',
      source: 'raw',
      englishFallback: true,
    })

    // 英文界面下绝不展示 EN 回退标记
    expect(resolveCommunityAbout(listing, 'en')).toEqual({
      text: 'Bidirectional Telegram Bot channel for Kettu Bots over direct long polling without exposing a public port.',
      source: 'raw',
      englishFallback: false,
    })
  })

  it('中文作者直接填写的中文原始 about 不误标为 EN，夹杂少量中文示例的英文仍标为 EN', () => {
    const chineseOriginal = makeListing({
      about: 'Kettu MCP 插件，支持 GitHub / Slack / Discord 通知与双向消息审批。',
      locales: undefined,
    })
    expect(resolveCommunityAbout(chineseOriginal, 'zh-CN')).toEqual({
      text: 'Kettu MCP 插件，支持 GitHub / Slack / Discord 通知与双向消息审批。',
      source: 'raw',
      englishFallback: false,
    })

    const englishWithHint = makeListing({
      about:
        'Connect GitHub issues and pull requests to Kettu Bots. Supports Chinese (中文) labels.',
      locales: undefined,
    })
    expect(resolveCommunityAbout(englishWithHint, 'zh-CN')).toEqual({
      text: 'Connect GitHub issues and pull requests to Kettu Bots. Supports Chinese (中文) labels.',
      source: 'raw',
      englishFallback: true,
    })
  })

  it('无原始 about 但 locales 含 about 时仍可解析；两者皆空时返回 null', () => {
    const localesOnly = makeListing({
      about: undefined,
      locales: { 'zh-CN': { about: '仅写在 locales 中的中文长简介。' } },
    })
    expect(resolveCommunityAbout(localesOnly, 'zh-CN')).toEqual({
      text: '仅写在 locales 中的中文长简介。',
      source: 'exact',
      englishFallback: false,
    })

    const empty = makeListing({ about: '   ', locales: { 'zh-CN': { title: '仅标题' } } })
    expect(resolveCommunityAbout(empty, 'zh-CN')).toBeNull()
    expect(communityAbout(empty, 'zh-CN')).toBeNull()
  })
})

describe('mergeCommunityLocales & local package locale adapters', () => {
  it('puts the text from the files over a translation of unknown origin, keeping about', () => {
    const item = makeItem({
      locales: {
        'zh-cn': {
          description: '云端中文短简介',
          about: '云端中文长简介',
        },
      },
    })

    const merged = mergeCommunityLocales(
      item,
      pluginContentsLocales({
        titles: { 'zh-CN': '本地插件中文名', en: 'Local Plugin EN' },
        descriptions: { 'zh-CN': '本地中文短简介' },
      }),
    )

    expect(merged.locales?.['zh-cn']).toEqual({
      title: '本地插件中文名',
      description: '本地中文短简介',
      about: '云端中文长简介',
    })
    expect(merged.locales?.en).toEqual({
      title: 'Local Plugin EN',
    })
  })

  it('fills a language that has only example requests, keeping them', () => {
    const item = makeItem({ kind: 'workflow', locales: { 'zh-CN': { examples: ['Review it'] } } })
    expect(hasCommunityLocaleText(item.locales)).toBe(false)
    const merged = mergeCommunityLocales(
      item,
      workflowLocalesToMarket({ 'zh-CN': { name: 'Name', description: 'Line.' } }),
    )
    expect(merged.locales).toEqual({
      'zh-CN': { title: 'Name', description: 'Line.', examples: ['Review it'] },
    })
    expect(hasCommunityLocaleText(merged.locales)).toBe(true)
  })

  it('工作流 locales 转换并合入后无变更时保持原对象引用', () => {
    const wfLocales = workflowLocalesToMarket({
      'zh-CN': { name: '测试先行开发', description: '先写测试再实现。' },
      en: { name: '   ', description: '' },
    })
    expect(wfLocales).toEqual({
      'zh-CN': { title: '测试先行开发', description: '先写测试再实现。' },
    })

    const item = makeItem({
      kind: 'workflow',
      locales: {
        'zh-CN': { title: '测试先行开发', description: '先写测试再实现。', about: '长简介' },
      },
    })
    expect(mergeCommunityLocales(item, wfLocales)).toBe(item)
  })
})

describe('itemText', () => {
  const files = {
    name: 'Release notes',
    description: 'Writes them.',
    locales: { zh: { title: '发布说明', description: '作者写的简介。' } },
  }

  it("shows the author's translation from the files instead of the machine's", () => {
    const listing = makeItem({
      name: 'Release notes',
      locales: { 'zh-CN': { title: '机翻名', description: '机翻简介。', origin: 'machine' } },
    })
    expect(itemText(listing, files, 'zh-CN')).toEqual({
      name: '发布说明',
      description: '作者写的简介。',
    })
    expect(itemText(null, files, 'zh-CN')).toEqual(itemText(listing, files, 'zh-CN'))
  })

  it("keeps the listing's text its author wrote", () => {
    const listing = makeItem({
      locales: { 'zh-CN': { title: '列表名', description: '列表简介。', origin: 'author' } },
    })
    expect(itemText(listing, files, 'zh-CN')).toEqual({ name: '列表名', description: '列表简介。' })
  })

  it("shows the machine's translation where the author wrote none, then the original", () => {
    const listing = makeItem({
      name: 'Release notes',
      description: 'Writes them.',
      locales: { ja: { title: 'リリースノート', description: '機械翻訳。', origin: 'machine' } },
    })
    expect(itemText(listing, files, 'ja')).toEqual({
      name: 'リリースノート',
      description: '機械翻訳。',
    })
    expect(itemText(listing, null, 'ko')).toEqual({
      name: 'Release notes',
      description: 'Writes them.',
    })
  })
})
