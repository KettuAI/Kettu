import { describe, expect, it } from 'vitest'
import type { PublishPlan } from './agent-host'
import { LISTING_LINE_CHARS, type MineListing } from './market-publish'
import {
  followedListing,
  followedOrigins,
  languageState,
  listingTextOf,
  localesOf,
  publishLanguages,
  publishLeft,
  restoreEmptyText,
  textTooLong,
  withDraftText,
  type LeftInput,
  type ListingText,
} from './market-listing-text'

const zh: ListingText = {
  original: 'zh-CN',
  texts: {
    'zh-CN': { name: '重置开发库', description: '重置本地开发数据库。', origin: 'original' },
  },
}

function input(listing: ListingText, rest: Partial<LeftInput> = {}): LeftInput {
  return {
    listing,
    interfaceLanguage: 'zh-CN',
    categoryRequired: true,
    category: 'development',
    failedChecks: 0,
    readme: 'What it does',
    ...rest,
  }
}

describe('languages', () => {
  it('lists the original first, then every interface language once', () => {
    expect(publishLanguages('en', ['en', 'zh-CN'])).toEqual(['en', 'zh-CN'])
    expect(publishLanguages('ja', ['en', 'zh-CN'])).toEqual(['ja', 'en', 'zh-CN'])
  })
})

describe('length', () => {
  it('counts a line past the limit or broken in two as too long', () => {
    const text = (description: string) => ({ name: 'n', description, origin: 'original' as const })
    expect(textTooLong(text('x'.repeat(LISTING_LINE_CHARS)))).toBe(false)
    expect(textTooLong(text('x'.repeat(LISTING_LINE_CHARS + 1)))).toBe(true)
    expect(textTooLong(text('two\nlines'))).toBe(true)
    expect(textTooLong(text(''))).toBe(false)
  })
})

describe('publishLeft', () => {
  it('takes the issues a folder check found while the text is unchanged', () => {
    const left = publishLeft(
      input(zh, {
        issues: [
          {
            path: 'locales.en.description',
            field: 'description',
            language: 'en',
            problem: 'missing',
          },
        ],
      }),
    )
    expect(left.blocking).toEqual([{ id: 'line', language: 'en' }])
  })

  it('blocks a listing without English until one is written', () => {
    const left = publishLeft(input(zh))
    expect(left.blocking).toEqual([
      { id: 'name', language: 'en' },
      { id: 'line', language: 'en' },
    ])
    const withEnglish: ListingText = {
      ...zh,
      texts: {
        ...zh.texts,
        en: { name: 'db-reset', description: 'Reset the dev database.', origin: 'confirmed' },
      },
    }
    expect(publishLeft(input(withEnglish)).blocking).toEqual([])
  })

  it('blocks a missing category, failed checks and text too long for a list', () => {
    const en: ListingText = {
      original: 'en',
      texts: {
        en: { name: 'x', description: 'y'.repeat(LISTING_LINE_CHARS + 1), origin: 'original' },
      },
    }
    const left = publishLeft(input(en, { category: null, failedChecks: 2 }))
    expect(left.blocking.map((item) => item.id)).toEqual(['too-long', 'category', 'checks'])
    expect(publishLeft(input(en, { categoryRequired: false })).blocking.map((i) => i.id)).toEqual([
      'too-long',
    ])
  })

  it('blocks a missing license only where others get the thing', () => {
    const en: ListingText = {
      original: 'en',
      texts: { en: { name: 'x', description: 'y', origin: 'original' } },
    }
    const ids = (more: Partial<LeftInput>) =>
      publishLeft(input(en, more)).blocking.map((item) => item.id)
    expect(ids({ licenseRequired: true, license: null })).toEqual(['license'])
    expect(ids({ licenseRequired: true, license: 'MIT' })).toEqual([])
    expect(ids({ license: null })).toEqual([])
  })

  it('only suggests the README, and leaves other languages to the Marketplace', () => {
    const en: ListingText = {
      original: 'en',
      texts: { en: { name: 'pr', description: 'Write PR descriptions.', origin: 'original' } },
    }
    const left = publishLeft(input(en, { readme: '' }))
    expect(left.blocking).toEqual([])
    expect(left.suggested).toEqual([{ id: 'readme' }])
    // The one README a listing has stays in its own language.
    expect(publishLeft(input(en)).suggested).toEqual([])
    expect(publishLeft(input(en, { ownReadme: ' ' })).suggested).toEqual([
      { id: 'readme-original', language: 'en' },
    ])
    expect(publishLeft(input(en, { ownReadme: '它做什么' })).suggested).toEqual([])
  })
})

describe('restoreEmptyText', () => {
  const source: ListingText = {
    original: 'en',
    texts: {
      en: { name: 'pr', description: 'Write PR descriptions.', origin: 'original' },
      'zh-CN': { name: 'PR', description: '写 PR 描述', origin: 'machine' },
    },
  }
  const typed = (code: string, name: string, description: string): ListingText => ({
    ...source,
    texts: { ...source.texts, [code]: { name, description, origin: 'confirmed' } },
  })

  it('gives an empty part the listing’s, and keeps the other', () => {
    expect(restoreEmptyText(typed('en', ' ', 'New line'), source, 'en').texts.en).toMatchObject({
      name: 'pr',
      description: 'New line',
    })
  })

  it('leaves a translation the Marketplace’s when nothing else changed', () => {
    expect(restoreEmptyText(typed('zh-CN', 'PR', ''), source, 'zh-CN')).toEqual(source)
  })

  it('drops a language the listing does not have, unless a part of it was written', () => {
    expect(restoreEmptyText(typed('ja', 'pr', ''), source, 'ja')).toEqual(source)
    const half = typed('ja', 'PR の説明', '')
    expect(restoreEmptyText(half, source, 'ja')).toBe(half)
  })
})

describe('listing text', () => {
  it('starts from the files and keeps what the service already has as confirmed', () => {
    const text = listingTextOf('pr', 'Write PR descriptions.', null, {
      'zh-CN': { title: 'pr', description: '写 PR 描述。' },
      en: { title: 'ignored', description: 'ignored' },
    })
    expect(text.original).toBe('en')
    expect(text.texts.en?.description).toBe('Write PR descriptions.')
    expect(languageState(text, 'en')).toBe('original')
    expect(languageState(text, 'zh-CN')).toBe('confirmed')
    expect(languageState(text, 'ja')).toBe('later')
    expect(languageState(zh, 'en')).toBe('missing')
  })

  it('tells the publisher’s languages from the Marketplace’s machine translations', () => {
    const text = listingTextOf('pr', 'Write PR descriptions.', 'en', {
      'zh-CN': { name: 'pr', description: '写 PR 描述。', origin: 'machine' },
      ja: { name: 'pr', description: 'PR を書く。', origin: 'machine', reviewed: true },
      ko: { name: 'pr', description: 'PR 작성.', origin: 'author' },
    })
    expect(languageState(text, 'zh-CN')).toBe('machine')
    expect(languageState(text, 'ja')).toBe('confirmed')
    expect(languageState(text, 'ko')).toBe('confirmed')
  })

  it('sends every other language the publisher wrote, and not the original or a machine one', () => {
    const text: ListingText = {
      original: 'en',
      texts: {
        en: { name: 'pr', description: 'Write PR descriptions.', origin: 'original' },
        'zh-CN': { name: 'pr', description: '写 PR 描述。', origin: 'confirmed' },
        ja: { name: 'pr', description: 'PR の説明を書く。', origin: 'machine' },
        ko: { name: '', description: '', origin: 'confirmed' },
      },
    }
    expect(localesOf(text)).toEqual({ 'zh-CN': { name: 'pr', description: '写 PR 描述。' } })
  })

  it('lays a kept draft over the listing, keeping the Marketplace’s translations under it', () => {
    const base = listingTextOf('pr', 'Write PR descriptions.', 'en', {
      'zh-CN': { name: 'pr', description: '写 PR 描述。', origin: 'machine' },
      ja: { name: 'pr', description: 'PR を書く。', origin: 'machine' },
    })
    const text = withDraftText(base, {
      language: 'en',
      name: 'PR description',
      description: 'Writes a PR description from the diff.',
      locales: { 'zh-CN': { name: 'PR 描述', description: '按改动写 PR 描述。' } },
    })
    expect(text.texts.en).toMatchObject({ name: 'PR description', origin: 'original' })
    expect(text.texts['zh-CN']).toMatchObject({ name: 'PR 描述', origin: 'confirmed' })
    expect(text.texts.ja?.origin).toBe('machine')
  })
})

describe('a listing that follows its repository', () => {
  const listing = {
    name: 'Tidy',
    description: 'Tidies notes.',
    language: 'en',
    about: 'Old words.',
    license: 'MIT',
    locales: {
      'zh-CN': { name: '整理', description: '我写的。', origin: 'author' },
      ja: { description: '機械', origin: 'machine' },
    },
    pins: ['name', 'locales.zh-CN.description', 'license'],
  } as unknown as MineListing
  const given = {
    about: 'New words.',
    readmes: { 'zh-CN': '新的说明' },
    listing: {
      language: 'en',
      license: 'ISC',
      homepage: 'https://kit.example',
      category: 'dev',
      locales: { 'zh-CN': { name: '整理笔记', description: '仓库写的。' } },
    },
  } as unknown as Pick<PublishPlan, 'about' | 'listing' | 'readmes'>

  it('takes what the repository gives, but for the fields and languages changed in Kettu', () => {
    const next = followedListing(listing, { name: 'Tidy 2', description: 'New line.' }, given)
    expect(next).toMatchObject({
      name: 'Tidy',
      description: 'New line.',
      about: 'New words.',
      license: 'MIT',
      homepage: 'https://kit.example',
      categories: ['dev'],
    })
    expect(next.locales?.['zh-CN']).toMatchObject({
      name: '整理笔记',
      description: '我写的。',
      readme: '新的说明',
    })
    expect(next.locales?.ja).toEqual({ description: '機械', origin: 'machine' })
  })

  it('says where a block came from only while it follows', () => {
    const file = { file: 'SKILL.md' }
    const origins = { name: file, description: file, locales: { 'zh-CN': file, ja: file } }
    expect(followedOrigins(origins, listing.pins!)).toEqual({
      description: file,
      locales: { ja: file },
    })
  })
})
