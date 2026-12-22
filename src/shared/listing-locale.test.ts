import { describe, expect, it } from 'vitest'
import {
  guessLanguage,
  guessListingLanguage,
  languageTag,
  listingField,
  listingLanguages,
  listingSearchTexts,
  listingTextIssues,
  listingTextOverflow,
  listingTextWidth,
  localizedText,
  missingListingLanguages,
  pickLocalized,
} from './listing-locale'
import { LOCALES } from './locale'

describe('the listing fallback order', () => {
  const texts = {
    'zh-CN': '简体',
    'zh-TW': '繁體',
    zh: '中文',
    'en-GB': 'Colour',
    en: 'Color',
    ja: '日本語',
  }

  it('takes the interface language itself first', () => {
    expect(pickLocalized(texts, 'zh-CN')).toEqual({
      value: '简体',
      language: 'zh-CN',
      match: 'exact',
      original: false,
    })
    expect(pickLocalized(texts, 'zh_cn')?.value).toBe('简体')
    expect(pickLocalized({ 'ZH-cn': '简体' }, 'zh-CN')?.match).toBe('exact')
  })

  it('then another region of the same language, the same script first', () => {
    const noMainland = Object.fromEntries(
      Object.entries(texts).filter(([language]) => language !== 'zh-CN'),
    )
    expect(pickLocalized(noMainland, 'zh-CN')).toMatchObject({ value: '中文', match: 'region' })
    expect(pickLocalized({ 'zh-TW': '繁體', 'zh-SG': '新加坡' }, 'zh-CN')?.value).toBe('新加坡')
    expect(pickLocalized({ 'zh-TW': '繁體', en: 'English' }, 'zh-CN')).toMatchObject({
      value: '繁體',
      match: 'region',
    })
    expect(pickLocalized({ en: 'Color', 'en-GB': 'Colour' }, 'en-AU')?.value).toBe('Color')
    expect(pickLocalized({ 'en-GB': 'Colour', 'en-US': 'Color' }, 'en-AU')?.value).toBe('Color')
  })

  it('then English, then the original', () => {
    expect(pickLocalized(texts, 'fr')).toMatchObject({ value: 'Color', match: 'english' })
    expect(pickLocalized({ 'en-GB': 'Colour' }, 'fr')).toMatchObject({
      value: 'Colour',
      match: 'english',
    })
    expect(pickLocalized({ ja: '日本語' }, 'fr', { original: 'Original' })).toEqual({
      value: 'Original',
      language: null,
      match: 'original',
      original: true,
    })
    expect(pickLocalized({}, 'fr')).toBeNull()
  })

  it('counts the original as written in its language', () => {
    const map = { en: 'Release notes' }
    expect(
      pickLocalized(map, 'zh-CN', { original: '发布说明', originalLanguage: 'zh-CN' }),
    ).toEqual({ value: '发布说明', language: 'zh-CN', match: 'exact', original: true })
    expect(
      pickLocalized({ 'zh-CN': '发布说明' }, 'fr', { original: 'Notes', originalLanguage: 'en' }),
    ).toMatchObject({ value: 'Notes', match: 'english', original: true })
    // The original answers its own language ahead of a `locales` entry repeating it.
    expect(
      pickLocalized({ 'zh-CN': '旧的' }, 'zh-CN', { original: '原文', originalLanguage: 'zh-CN' })
        ?.value,
    ).toBe('原文')
  })

  it('skips blank values, bad tags and keys of the prototype', () => {
    expect(pickLocalized({ 'zh-CN': '  ', en: 'Color' }, 'zh-CN')?.value).toBe('Color')
    expect(pickLocalized({ 'not a tag': 'x', en: 'Color' }, 'zh-CN')?.value).toBe('Color')
    expect(localizedText({ en: 'Color' }, 'constructor', 'Own')).toBe('Color')
    expect(localizedText({}, 'toString', 'Own')).toBe('Own')
  })

  it('never puts two languages in one field', () => {
    const listing = {
      name: 'Release notes',
      description: 'Drafts release notes.',
      language: 'en',
      locales: { 'zh-CN': { name: '发布说明' } },
    }
    expect(listingField(listing, 'name', 'zh-CN')?.value).toBe('发布说明')
    expect(listingField(listing, 'description', 'zh-CN')).toMatchObject({
      value: 'Drafts release notes.',
      match: 'english',
      original: true,
    })
    expect(
      listingField(
        { name: 'Notes', locales: { 'zh-CN': { name: '说明', origin: 'machine' } } },
        'name',
        'zh-CN',
      ),
    ).toMatchObject({ value: '说明', machine: true })
    expect(
      listingField(
        {
          name: 'Notes',
          locales: { 'zh-CN': { name: '说明', origin: 'machine', reviewed: true } },
        },
        'name',
        'zh-CN',
      )?.machine,
    ).toBe(false)
    expect(listingField({ locales: { 'zh-CN': { title: '标题' } } }, 'name', 'zh-CN')?.value).toBe(
      '标题',
    )
  })

  it('finds a listing by its original and every translation', () => {
    expect(
      listingSearchTexts({
        name: 'Release notes',
        description: 'Drafts them.',
        locales: {
          'zh-CN': { title: '发布说明', description: '写说明。' },
          ja: { name: 'ノート' },
        },
      }),
    ).toEqual(['Release notes', 'Drafts them.', '发布说明', '写说明。', 'ノート'])
  })

  it('reads language tags as BCP 47', () => {
    expect(languageTag('zh_cn')).toBe('zh-CN')
    expect(languageTag('pt-br')).toBe('pt-BR')
    expect(languageTag('zh-hant-tw')).toBe('zh-Hant-TW')
    expect(languageTag('')).toBeNull()
    expect(languageTag('not a tag')).toBeNull()
  })
})

describe('the interface languages a listing is offered in', () => {
  it('are the interface languages, not a fixed pair', () => {
    expect(listingLanguages()).toEqual(LOCALES)
  })

  it('names those with no name and one line of their own', () => {
    expect(missingListingLanguages({ language: 'en' }, ['en', 'zh-CN', 'ja'])).toEqual([
      'zh-CN',
      'ja',
    ])
    expect(
      missingListingLanguages(
        {
          language: 'zh-CN',
          locales: { en: { name: 'Notes', description: 'Writes notes.' }, ja: { name: 'ノート' } },
        },
        ['en', 'zh-CN', 'ja'],
      ),
    ).toEqual(['ja'])
    // A tag of the same language and script covers the interface language.
    expect(
      missingListingLanguages(
        { language: 'en', locales: { zh: { name: '说明', description: '写说明。' } } },
        ['en', 'zh-CN'],
      ),
    ).toEqual([])
    expect(
      missingListingLanguages(
        { language: 'en', locales: { 'zh-TW': { name: '說明', description: '寫說明。' } } },
        ['en', 'zh-CN'],
      ),
    ).toEqual(['zh-CN'])
  })
})

describe('the length of a listing line', () => {
  it('counts a CJK character as two Latin letters', () => {
    expect(listingTextWidth('abc')).toBe(3)
    expect(listingTextWidth('发布说明')).toBe(8)
    expect(listingTextWidth('写 PR 描述。')).toBe(2 + 1 + 2 + 1 + 4 + 2)
    expect(listingTextOverflow('x'.repeat(60))).toBe(0)
    expect(listingTextOverflow('x'.repeat(61))).toBe(1)
    expect(listingTextOverflow('字'.repeat(30))).toBe(0)
    expect(listingTextOverflow('字'.repeat(31))).toBe(2)
    expect(listingTextWidth('Ship it \u{1F680}')).toBe(10)
    expect(listingTextWidth('\u{1F469}\u200d\u{1F4BB}')).toBe(4)
    expect(listingTextWidth('\u2764\ufe0f')).toBe(2)
  })

  it('reports each over-long text by field and language, and how far over, without cutting it', () => {
    const name = 'n'.repeat(65)
    const listing = {
      name,
      description: 'Fits.',
      language: 'en',
      locales: { 'zh-CN': { name: '名称', description: '字'.repeat(34) } },
    }
    expect(listingTextIssues(listing)).toEqual([
      { path: 'name', field: 'name', language: 'en', problem: 'long', over: 5, wide: false },
      {
        path: 'locales.zh-CN.description',
        field: 'description',
        language: 'zh-CN',
        problem: 'long',
        over: 4,
        wide: true,
      },
    ])
    expect(listing.name).toBe(name)
  })

  it('asks for English when the original is in another language', () => {
    expect(
      listingTextIssues({ name: '发布说明', description: '写发布说明。', language: 'zh-CN' }),
    ).toEqual([
      { path: 'locales.en.name', field: 'name', language: 'en', problem: 'missing' },
      {
        path: 'locales.en.description',
        field: 'description',
        language: 'en',
        problem: 'missing',
      },
    ])
    expect(
      listingTextIssues({
        name: 'pr-description',
        description: '写发布说明。',
        language: 'zh-CN',
        locales: { en: { description: 'Writes release notes.' } },
      }),
    ).toEqual([])
    expect(listingTextIssues({ name: 'Notes', description: 'Writes notes.' })).toEqual([])
  })

  it('guesses the language of text that declares none from its script', () => {
    expect(guessLanguage('Writes release notes.')).toBe('en')
    expect(guessLanguage('写发布说明。')).toBe('zh-CN')
    expect(guessLanguage('リリースノートを書く')).toBe('ja')
    expect(guessLanguage('릴리스 노트')).toBe('ko')
    expect(guessLanguage('Uses the 発 glyph in a long English sentence about notes')).toBe('en')
  })

  const missing = (listing: Parameters<typeof listingTextIssues>[0]) =>
    listingTextIssues(listing)
      .filter((issue) => issue.problem === 'missing')
      .map((issue) => issue.path)
  const both = ['locales.en.name', 'locales.en.description']

  it.each([
    ['Russian', 'ru', 'Заметки', 'Пишет заметки к выпуску для GitHub Actions.'],
    ['Arabic', 'ar', 'ملاحظات', 'يكتب ملاحظات الإصدار.'],
    ['Hebrew', 'he', 'הערות', 'כותב הערות גרסה.'],
    ['Hindi', 'hi', 'नोट्स', 'रिलीज़ नोट्स लिखता है।'],
    ['Thai', 'th', 'บันทึก', 'เขียนบันทึกประจำรุ่น'],
  ])(
    'asks for English when the text is in %s, declared or not',
    (_, language, name, description) => {
      expect(missing({ name, description, language })).toEqual(both)
      expect(missing({ name, description })).toEqual(both)
      expect(guessListingLanguage(`${name} ${description}`)).toBeNull()
      expect(guessLanguage(description)).toBeNull()
      expect(
        missing({ name, description, locales: { en: { name: 'Notes', description: 'Notes.' } } }),
      ).toEqual([])
    },
  )

  it('asks for English when Latin text has some Chinese in it', () => {
    const name = 'Release Notes 助手'
    const description = '用 Claude Code generate GitHub release notes'
    expect(missing({ name, description, language: 'zh-CN' })).toEqual(both)
    expect(missing({ name, description })).toEqual(both)
    expect(guessListingLanguage(`${name} ${description}`)).toBe('zh-CN')
  })

  it('takes text in Latin letters as readable in English', () => {
    for (const [language, description] of [
      ['en', 'Writes release notes: 3 µs, 5 Ω.'],
      ['fr', 'Rédige les notes de version.'],
      ['de', 'Schreibt Versionshinweise für Größeres.'],
      ['es', 'Escribe las notas de la versión.'],
    ] as const) {
      expect(missing({ name: 'notes', description, language })).toEqual([])
      expect(missing({ name: 'notes', description })).toEqual([])
      expect(guessListingLanguage(description)).toBe('en')
    }
  })
})
