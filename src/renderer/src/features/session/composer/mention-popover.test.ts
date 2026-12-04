import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, describe, expect, it, vi } from 'vitest'
import enComposer from '@shared/locales/en/composer.json'
import zhComposer from '@shared/locales/zh-CN/composer.json'

vi.hoisted(() => {
  const storage = new Map<string, string>()
  vi.stubGlobal('window', {
    kettu: { platform: 'darwin', client: 'desktop', systemLocale: 'en' },
  })
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
})

let currentLang: 'en' | 'zh-CN' = 'en'

function lookup(catalog: Record<string, unknown>, key: string): string {
  const value = key.split('.').reduce<unknown>((cur, part) => {
    if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
      return (cur as Record<string, unknown>)[part]
    }
    return undefined
  }, catalog)
  return typeof value === 'string' ? value : key
}

function translate(key: string): string {
  const catalog = currentLang === 'zh-CN' ? zhComposer : enComposer
  return lookup(catalog as Record<string, unknown>, key)
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: translate, i18n: { language: currentLang } }),
}))

vi.mock('@renderer/features/files/file-type-icon', () => ({
  FileTypeIcon: ({ path }: { path: string }) => createElement('span', { 'data-file-icon': path }),
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => createElement('span', { 'data-glyph': 'true' }),
}))

vi.mock('@renderer/components/ui/spinner', () => ({
  Spinner: () => createElement('span', { 'data-spinner': 'true' }),
}))

vi.mock('@renderer/features/plugin-views/plugin-mark', () => ({
  PluginMark: () => createElement('span', { 'data-plugin-mark': 'true' }),
}))

import { MentionFooter, MentionHeading, MentionItem } from './mention-popover'
import { disambiguateMentionDirs, type MentionRow } from './mentions'
import type { MentionList } from './use-mention-list'

function makeList(rows: MentionRow[], overrides: Partial<MentionList> = {}): MentionList {
  return {
    rows,
    used: false,
    files: {
      paths: rows.map((r) => r.path),
      folders: [],
      ignored: [],
      ignoredFolders: [],
      known: new Set(),
      truncated: false,
      error: null,
    },
    noProject: false,
    ...overrides,
  }
}

describe('MentionItem duplicate path disambiguation', () => {
  it('applies --control-on-tint/--control-on when highlighted and --bg-subtle when unselected, with left-truncated prefix and match marks', () => {
    currentLang = 'en'
    const composerRow: MentionRow = {
      path: 'src/renderer/src/features/session/composer/index.ts',
      folder: false,
      // Matches `composer` (34..41) and `index` (43..47)
      positions: [34, 35, 36, 37, 38, 39, 40, 41, 43, 44, 45, 46, 47],
    }
    const artifactsRow: MentionRow = {
      path: 'src/renderer/src/features/artifacts/index.ts',
      folder: false,
      positions: [36, 37, 38, 39, 40],
    }
    const map = disambiguateMentionDirs([composerRow, artifactsRow])

    const selectedHtml = renderToStaticMarkup(
      createElement(MentionItem, {
        id: 'opt-0',
        row: composerRow,
        highlighted: true,
        disambiguation: map.get(composerRow),
        onHighlight: () => {},
        onChoose: () => {},
      }),
    )
    expect(selectedHtml).toContain('data-highlighted=""')
    expect(selectedHtml).toContain('…/features/')
    expect(selectedHtml).toContain('data-mention-diff=""')
    expect(selectedHtml).toContain('bg-control-on-tint text-control-on')
    expect(selectedHtml).toContain('<mark class="rounded-xs bg-match text-primary">composer</mark>')
    expect(selectedHtml).toContain('<mark class="rounded-xs bg-match text-primary">index</mark>')

    const unselectedHtml = renderToStaticMarkup(
      createElement(MentionItem, {
        id: 'opt-1',
        row: artifactsRow,
        highlighted: false,
        disambiguation: map.get(artifactsRow),
        onHighlight: () => {},
        onChoose: () => {},
      }),
    )
    expect(unselectedHtml).toContain('…/features/')
    expect(unselectedHtml).toContain('data-mention-diff=""')
    expect(unselectedHtml).toContain('bg-subtle text-primary')
    expect(unselectedHtml).not.toContain('bg-control-on-tint')
    expect(unselectedHtml).toContain('artifacts')
  })

  it('renders non-duplicate rows without a diff pill', () => {
    currentLang = 'en'
    const uniqueRow: MentionRow = {
      path: 'src/renderer/src/features/session/composer/prompt-box.tsx',
      folder: false,
      positions: [],
    }
    const html = renderToStaticMarkup(
      createElement(MentionItem, {
        id: 'opt-0',
        row: uniqueRow,
        highlighted: false,
        onHighlight: () => {},
        onChoose: () => {},
      }),
    )
    expect(html).not.toContain('data-mention-diff')
    expect(html).toContain('src/renderer/src/features/session/composer')
  })

  it('highlights rootLabel when multi-root duplicate files share the same relative directory', () => {
    currentLang = 'en'
    const web: MentionRow = {
      path: 'src/index.ts',
      folder: false,
      positions: [],
      rootPath: '/work/web',
      rootLabel: 'web',
    }
    const api: MentionRow = {
      path: 'src/index.ts',
      folder: false,
      positions: [],
      rootPath: '/work/api',
      rootLabel: 'api',
    }
    const map = disambiguateMentionDirs([web, api])
    const html = renderToStaticMarkup(
      createElement(MentionItem, {
        id: 'opt-0',
        row: web,
        highlighted: true,
        disambiguation: map.get(web),
        onHighlight: () => {},
        onChoose: () => {},
      }),
    )
    expect(html).toContain('data-mention-diff=""')
    expect(html).toContain('bg-control-on-tint text-control-on')
    expect(html).toContain('>web<')
  })
})

describe('MentionHeading and MentionFooter', () => {
  it('shows disambiguated heading copy in English and Chinese alongside keyboard hints', () => {
    const rows: MentionRow[] = [
      { path: 'src/a/index.ts', folder: false, positions: [] },
      { path: 'src/b/index.ts', folder: false, positions: [] },
    ]
    const list = makeList(rows)

    currentLang = 'en'
    const enHtml = renderToStaticMarkup(
      createElement(MentionHeading, { id: 'h-1', list, hasDuplicates: true }),
    )
    expect(enHtml).toContain('Files · Distinct folders highlighted')
    expect(enHtml).toContain('↑↓ to move')
    expect(enHtml).toContain('↵ to insert')

    currentLang = 'zh-CN'
    const zhHtml = renderToStaticMarkup(
      createElement(MentionHeading, { id: 'h-1', list, hasDuplicates: true }),
    )
    expect(zhHtml).toContain('文件 · 已为同名文件标亮差异目录')
    expect(zhHtml).toContain('↑↓ 移动')
    expect(zhHtml).toContain('↵ 插入')
  })

  it('renders the fixed full workspace-relative path bar in MentionFooter for the highlighted item', () => {
    currentLang = 'en'
    const activeRow: MentionRow = {
      path: 'src/renderer/src/features/session/composer/index.ts',
      folder: false,
      positions: [],
    }
    const html = renderToStaticMarkup(
      createElement(MentionFooter, { list: makeList([activeRow]), activeRow }),
    )
    expect(html).toContain('data-mention-path-footer=""')
    expect(html).toContain('bg-subtle')
    expect(html).toContain('src/renderer/src/features/session/composer/index.ts')
    expect(html).toContain('break-all')
  })

  it('includes workspace rootLabel and trailing slash for folders in MentionFooter', () => {
    currentLang = 'en'
    const folderRow: MentionRow = {
      path: 'src/features/session',
      folder: true,
      positions: [],
      rootPath: '/work/web',
      rootLabel: 'web',
    }
    const html = renderToStaticMarkup(
      createElement(MentionFooter, { list: makeList([folderRow]), activeRow: folderRow }),
    )
    expect(html).toContain('web/src/features/session/')
  })

  it('keeps keyboard hints in MentionFooter when only non-file rows are shown', () => {
    currentLang = 'en'
    const html = renderToStaticMarkup(
      createElement(MentionFooter, { list: makeList([]), more: 2, activeRow: null }),
    )
    expect(html).not.toContain('data-mention-path-footer')
    expect(html).toContain('↑↓ to move')
    expect(html).toContain('↵ to insert')
  })

  it('avoids duplicating keyboard hints when file rows exist but a non-file item is highlighted', () => {
    currentLang = 'en'
    const fileRow: MentionRow = { path: 'src/index.ts', folder: false, positions: [] }
    const html = renderToStaticMarkup(
      createElement(MentionFooter, { list: makeList([fileRow]), more: 1, activeRow: null }),
    )
    expect(html).toBe('')
  })
})
