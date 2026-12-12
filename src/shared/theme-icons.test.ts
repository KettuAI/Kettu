import { describe, expect, it } from 'vitest'
import { resolveThemeFileIcon, resolveThemeUiIcon, uiIconNameCandidates } from './theme-icons'
import type { ThemeIcons } from './themes'

describe('theme-icons', () => {
  const icons: ThemeIcons = {
    files: {
      'package.json': 'assets/icons/pkg.svg',
      'd.ts': 'assets/icons/dts.svg',
      ts: 'assets/icons/ts.svg',
      default: 'assets/icons/default.svg',
    },
    folders: {
      src: 'assets/icons/src.svg',
      'src-open': 'assets/icons/src-open.svg',
      default: 'assets/icons/folder.svg',
      open: 'assets/icons/folder-open.svg',
    },
    ui: {
      send: 'assets/icons/send.svg',
      settings: 'assets/icons/settings.svg',
      sidebar: 'assets/icons/sidebar.svg',
      'cancel-01': 'assets/icons/close.svg',
    },
  }

  it('matches file icons by exact filename, longest compound extension, then default', () => {
    expect(resolveThemeFileIcon(icons, 'apps/web/package.json', 'file')).toBe(
      'assets/icons/pkg.svg',
    )
    expect(resolveThemeFileIcon(icons, 'src/types/env.d.ts', 'file')).toBe('assets/icons/dts.svg')
    expect(resolveThemeFileIcon(icons, 'src/index.ts', 'file')).toBe('assets/icons/ts.svg')
    expect(resolveThemeFileIcon(icons, 'README.md', 'file')).toBe('assets/icons/default.svg')
  })

  it('matches folder icons by name and open state', () => {
    expect(resolveThemeFileIcon(icons, 'repo/src', 'folder', false)).toBe('assets/icons/src.svg')
    expect(resolveThemeFileIcon(icons, 'repo/src', 'folder', true)).toBe(
      'assets/icons/src-open.svg',
    )
    expect(resolveThemeFileIcon(icons, 'repo/docs', 'folder', false)).toBe(
      'assets/icons/folder.svg',
    )
    expect(resolveThemeFileIcon(icons, 'repo/docs', 'folder', true)).toBe(
      'assets/icons/folder-open.svg',
    )
  })

  it('matches UI icons by exact export name, kebab stem, or semantic alias', () => {
    expect(uiIconNameCandidates('SidebarLeftIcon')).toContain('sidebar')
    expect(resolveThemeUiIcon(icons, 'SentIcon')).toBe('assets/icons/send.svg')
    expect(resolveThemeUiIcon(icons, 'Settings01Icon')).toBe('assets/icons/settings.svg')
    expect(resolveThemeUiIcon(icons, 'SidebarLeftIcon')).toBe('assets/icons/sidebar.svg')
    expect(resolveThemeUiIcon(icons, 'Cancel01Icon')).toBe('assets/icons/close.svg')
    expect(resolveThemeUiIcon(icons, 'UnknownIcon')).toBeNull()
  })
})
