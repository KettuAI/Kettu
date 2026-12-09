import { describe, expect, it } from 'vitest'
import {
  CUSTOM_CODE_LANGUAGE_ALIASES,
  customCodeLanguageFromFilePath,
  customExtensionsForLanguage,
  fileNameFromPath,
  fileNameWithLowercaseExtension,
  languageFromFilePath,
  normalizeCodeLanguage,
} from './code-language'

describe('WeChat Mini Program syntax highlight mappings', () => {
  it('defines the three Mini Program aliases without extra grammar names', () => {
    expect(CUSTOM_CODE_LANGUAGE_ALIASES).toEqual({
      wxml: 'html',
      wxss: 'css',
      wxs: 'javascript',
    })
  })

  describe('languageFromFilePath', () => {
    it('maps lowercase WeChat Mini Program extensions', () => {
      expect(languageFromFilePath('pages/index/index.wxml')).toBe('html')
      expect(languageFromFilePath('pages/index/index.wxss')).toBe('css')
      expect(languageFromFilePath('utils/format.wxs')).toBe('javascript')
      expect(languageFromFilePath('app.wxss')).toBe('css')
      expect(languageFromFilePath('components/card.item.wxml')).toBe('html')
      expect(languageFromFilePath('.hidden.wxs')).toBe('javascript')
    })

    it('handles uppercase, mixed-case, and Windows paths', () => {
      expect(languageFromFilePath('pages/index/INDEX.WXML')).toBe('html')
      expect(languageFromFilePath('pages/index/Index.WxMl')).toBe('html')
      expect(languageFromFilePath('pages\\index\\INDEX.WXSS')).toBe('css')
      expect(languageFromFilePath('pages\\index\\Index.WxSs')).toBe('css')
      expect(languageFromFilePath('utils\\FORMAT.WXS')).toBe('javascript')
      expect(languageFromFilePath('utils/Format.Wxs')).toBe('javascript')
    })

    it('preserves standard file mappings and falls back safely for non-matching names', () => {
      expect(languageFromFilePath('index.html')).toBe('html')
      expect(languageFromFilePath('styles/app.css')).toBe('css')
      expect(languageFromFilePath('src/index.ts')).toBe('typescript')
      expect(languageFromFilePath('Dockerfile')).toBe('dockerfile')
      expect(languageFromFilePath('.env.production')).toBe('dotenv')
      expect(languageFromFilePath('pages/index/index.wxml.json')).toBe('json')

      expect(languageFromFilePath('.wxml')).toBe('text')
      expect(languageFromFilePath('.wxss')).toBe('text')
      expect(languageFromFilePath('.wxs')).toBe('text')
      expect(languageFromFilePath('wxml')).toBe('text')
      expect(languageFromFilePath('pages/index/index.wxml2')).toBe('text')
      expect(languageFromFilePath('pages/index/index.wxss.bak')).toBe('text')
      expect(languageFromFilePath('pages/index/index.wxs.map')).toBe('text')
      expect(languageFromFilePath('foo.toString')).toBe('text')
      expect(languageFromFilePath('toString')).toBe('text')
      expect(languageFromFilePath('')).toBe('text')
    })
  })

  describe('customCodeLanguageFromFilePath', () => {
    it('returns grammar overrides only for custom extensions across case and separators', () => {
      expect(customCodeLanguageFromFilePath('pages/index/index.wxml')).toBe('html')
      expect(customCodeLanguageFromFilePath('pages/index/INDEX.WXML')).toBe('html')
      expect(customCodeLanguageFromFilePath('pages\\index\\Index.WxMl')).toBe('html')
      expect(customCodeLanguageFromFilePath('pages/index/index.wxss')).toBe('css')
      expect(customCodeLanguageFromFilePath('pages\\index\\INDEX.WXSS')).toBe('css')
      expect(customCodeLanguageFromFilePath('utils/format.wxs')).toBe('javascript')
      expect(customCodeLanguageFromFilePath('utils\\FORMAT.WXS')).toBe('javascript')
    })

    it('returns undefined for standard and non-matching files so native diff detection applies', () => {
      expect(customCodeLanguageFromFilePath('index.html')).toBeUndefined()
      expect(customCodeLanguageFromFilePath('app.component.html')).toBeUndefined()
      expect(customCodeLanguageFromFilePath('styles/app.css')).toBeUndefined()
      expect(customCodeLanguageFromFilePath('src/index.js')).toBeUndefined()
      expect(customCodeLanguageFromFilePath('src/index.ts')).toBeUndefined()
      expect(customCodeLanguageFromFilePath('Dockerfile')).toBeUndefined()
      expect(customCodeLanguageFromFilePath('.wxml')).toBeUndefined()
      expect(customCodeLanguageFromFilePath('wxml')).toBeUndefined()
      expect(customCodeLanguageFromFilePath('index.wxml.bak')).toBeUndefined()
      expect(customCodeLanguageFromFilePath('foo.toString')).toBeUndefined()
      expect(customCodeLanguageFromFilePath('')).toBeUndefined()
    })
  })

  describe('normalizeCodeLanguage', () => {
    const shikiAliases = {
      js: 'javascript',
      ts: 'typescript',
      yml: 'yaml',
      sh: 'shellscript',
    }

    it('normalizes WeChat Mini Program fence aliases across case, whitespace, and leading dot', () => {
      expect(normalizeCodeLanguage('wxml', shikiAliases)).toBe('html')
      expect(normalizeCodeLanguage('WXML', shikiAliases)).toBe('html')
      expect(normalizeCodeLanguage('  WxMl  ', shikiAliases)).toBe('html')
      expect(normalizeCodeLanguage('.wxml', shikiAliases)).toBe('html')
      expect(normalizeCodeLanguage('.WXML', shikiAliases)).toBe('html')

      expect(normalizeCodeLanguage('wxss', shikiAliases)).toBe('css')
      expect(normalizeCodeLanguage('WXSS', shikiAliases)).toBe('css')
      expect(normalizeCodeLanguage(' .WxSs ', shikiAliases)).toBe('css')

      expect(normalizeCodeLanguage('wxs', shikiAliases)).toBe('javascript')
      expect(normalizeCodeLanguage('WXS', shikiAliases)).toBe('javascript')
      expect(normalizeCodeLanguage('.wxs', shikiAliases)).toBe('javascript')
      expect(normalizeCodeLanguage('.WXS', shikiAliases)).toBe('javascript')
    })

    it('falls back to caller aliases and lowercased input for all other languages', () => {
      expect(normalizeCodeLanguage('js', shikiAliases)).toBe('javascript')
      expect(normalizeCodeLanguage('TS', shikiAliases)).toBe('typescript')
      expect(normalizeCodeLanguage('html', shikiAliases)).toBe('html')
      expect(normalizeCodeLanguage('css', shikiAliases)).toBe('css')
      expect(normalizeCodeLanguage('javascript', shikiAliases)).toBe('javascript')
      expect(normalizeCodeLanguage('..wxml', shikiAliases)).toBe('..wxml')
      expect(normalizeCodeLanguage('wxml2', shikiAliases)).toBe('wxml2')
      expect(normalizeCodeLanguage('toString', shikiAliases)).toBe('tostring')
      expect(normalizeCodeLanguage('   ', shikiAliases)).toBe('')
    })
  })

  describe('CodeMirror filename and extension helpers', () => {
    it('returns custom extensions per target grammar case-insensitively', () => {
      expect(customExtensionsForLanguage('HTML')).toEqual(['wxml'])
      expect(customExtensionsForLanguage('html')).toEqual(['wxml'])
      expect(customExtensionsForLanguage('CSS')).toEqual(['wxss'])
      expect(customExtensionsForLanguage('JavaScript')).toEqual(['wxs'])
      expect(customExtensionsForLanguage('TypeScript')).toEqual([])
    })

    it('extracts file names and lowercases only the trailing extension', () => {
      expect(fileNameFromPath('pages/index/INDEX.WXML')).toBe('INDEX.WXML')
      expect(fileNameFromPath('pages\\index\\INDEX.WXSS')).toBe('INDEX.WXSS')
      expect(fileNameWithLowercaseExtension('pages/index/INDEX.WXML')).toBe('INDEX.wxml')
      expect(fileNameWithLowercaseExtension('pages\\index\\APP.WXSS')).toBe('APP.wxss')
      expect(fileNameWithLowercaseExtension('utils/Format.WXS')).toBe('Format.wxs')
      expect(fileNameWithLowercaseExtension('CMakeLists.TXT')).toBe('CMakeLists.txt')
      expect(fileNameWithLowercaseExtension('Dockerfile')).toBe('Dockerfile')
      expect(fileNameWithLowercaseExtension('.wxml')).toBe('.wxml')
    })
  })
})
