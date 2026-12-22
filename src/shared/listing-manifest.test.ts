import { describe, expect, it } from 'vitest'
import {
  isReadmeFile,
  listingReadmes,
  mergeListingLocales,
  parseListingManifest,
  readmeLanguage,
  textsByLanguage,
} from './listing-manifest'

describe('.kettu/listing.json', () => {
  it('reads every field it documents', () => {
    const read = parseListingManifest(
      JSON.stringify({
        language: 'en',
        category: 'dev',
        tags: ['git', 'pull-request', 'git'],
        icon: 'icon.png',
        screenshots: ['screenshots/1-describe.png'],
        examples: {
          en: ['Write the PR description for this branch'],
          'zh-CN': ['给这个分支写 PR 描述'],
        },
        locales: { 'zh-CN': { name: 'pr-description', description: '按团队的模板写 PR 描述。' } },
        homepage: 'https://example.com/pr',
        license: 'MIT',
      }),
    )
    expect(read.problems).toEqual([])
    expect(read.manifest).toEqual({
      language: 'en',
      category: 'dev',
      tags: ['git', 'pull-request'],
      icon: 'icon.png',
      screenshots: ['screenshots/1-describe.png'],
      examples: {
        en: ['Write the PR description for this branch'],
        'zh-CN': ['给这个分支写 PR 描述'],
      },
      locales: { 'zh-CN': { name: 'pr-description', description: '按团队的模板写 PR 描述。' } },
      homepage: 'https://example.com/pr',
      license: 'MIT',
    })
  })

  it('keeps long text whole: its length is the publish check’s to report', () => {
    const long = 'A one-line description that runs well past what fits on a line in a list.'
    const read = parseListingManifest(JSON.stringify({ description: long }))
    expect(read.manifest.description).toBe(long)
  })

  it('names each field that does not read and keeps the rest', () => {
    const read = parseListingManifest(
      JSON.stringify({
        language: 'not a tag',
        category: 'Dev Tools',
        tags: 'git',
        icon: '../icon.png',
        screenshots: ['/etc/passwd'],
        examples: { en: ['fine'], 'x y': ['x'] },
        locales: { 'bad tag': { name: 'x' }, ja: { name: 42 }, en: { name: 'Ok' } },
        homepage: 'http://example.com',
        colour: 'blue',
        name: 'Kept',
      }),
    )
    expect(read.manifest).toEqual({ name: 'Kept', locales: { en: { name: 'Ok' } } })
    expect(read.problems.map((p) => [p.field, p.code])).toEqual([
      ['colour', 'unknown'],
      ['language', 'language'],
      ['category', 'category'],
      ['tags', 'tags'],
      ['icon', 'path'],
      ['screenshots', 'screenshots'],
      ['examples', 'examples'],
      ['locales.bad tag', 'localeTag'],
      ['locales.ja.name', 'line'],
      ['homepage', 'homepage'],
    ])
  })

  it('refuses a file that is no JSON object', () => {
    expect(parseListingManifest('{').problems[0]?.code).toBe('json')
    expect(parseListingManifest('[]').problems[0]?.code).toBe('object')
  })

  it('lets its locales win over the manifest’s, per language and field', () => {
    expect(
      mergeListingLocales(
        { 'zh-CN': { title: '旧名', description: '旧简介。' }, en: { name: 'Old' } },
        { zh_cn: { name: '新名' } },
      ),
    ).toEqual({ 'zh-CN': { name: '新名', description: '旧简介。' }, en: { name: 'Old' } })
  })

  it('reads texts written once or by language', () => {
    expect(textsByLanguage('Hi', 'en')).toEqual({ en: 'Hi' })
    expect(textsByLanguage({ en: 'Hi', 'zh-cn': '你好' }, 'en')).toEqual({
      en: 'Hi',
      'zh-CN': '你好',
    })
    expect(textsByLanguage({ 'not a tag': 'x' }, 'en')).toBeNull()
  })
})

describe('a listing’s READMEs', () => {
  it('are README.md and README.<lang>.md at its root', () => {
    expect(readmeLanguage('README.md')).toBeNull()
    expect(readmeLanguage('README.zh-CN.md')).toBe('zh-CN')
    expect(readmeLanguage('readme.ja.md')).toBe('ja')
    expect(readmeLanguage('docs/README.md')).toBeUndefined()
    expect(readmeLanguage('README.not a tag.md')).toBeUndefined()
    expect(isReadmeFile('README.zh-CN.md')).toBe(true)
    expect(isReadmeFile('NOTES.md')).toBe(false)
    expect(
      listingReadmes(['README.md', 'README.zh-CN.md', 'README.ja.md', 'skills/x/README.md']),
    ).toEqual({
      original: 'README.md',
      byLanguage: { 'zh-CN': 'README.zh-CN.md', ja: 'README.ja.md' },
    })
  })
})
