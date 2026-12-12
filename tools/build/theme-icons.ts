// Vite plugin that enables zero-bloat UI icon theming by routing @hugeicons/react through
// themed-hugeicons.tsx and registering imported @hugeicons/core-free-icons names in a WeakMap.

import { resolve } from 'node:path'
import type { Plugin } from 'vite'

const CORE_ICONS_IMPORT_RE =
  /import\s*\{([\s\S]*?)\}\s*from\s*['"]@hugeicons\/core-free-icons['"]\s*;?/g

function normalizeFile(filePath: string): string {
  return filePath.split('?')[0]!.replaceAll('\\', '/')
}

function extractImportedIcons(code: string): Array<{ imported: string; local: string }> {
  const results: Array<{ imported: string; local: string }> = []
  CORE_ICONS_IMPORT_RE.lastIndex = 0
  for (const match of code.matchAll(CORE_ICONS_IMPORT_RE)) {
    const rawList = match[1]!.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    for (const part of rawList.split(',')) {
      const trimmed = part.trim()
      if (!trimmed || trimmed.startsWith('type ')) continue
      const alias = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(trimmed)
      if (alias) {
        results.push({ imported: alias[1]!, local: alias[2]! })
      } else if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) {
        results.push({ imported: trimmed, local: trimmed })
      }
    }
  }
  return results
}

export function themeIcons(rootDir: string): Plugin {
  const wrapperPath = normalizeFile(resolve(rootDir, 'src/renderer/src/lib/themed-hugeicons.tsx'))
  const registryPath = normalizeFile(
    resolve(rootDir, 'src/renderer/src/lib/theme-icon-registry.ts'),
  )
  const rendererPrefix = normalizeFile(resolve(rootDir, 'src/renderer/src')) + '/'

  return {
    name: 'kettu-theme-icons',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source !== '@hugeicons/react') return null
      if (!importer) return null
      const normalized = normalizeFile(importer)
      if (normalized === wrapperPath || !normalized.startsWith(rendererPrefix)) return null
      return wrapperPath
    },
    transform(code, id) {
      if (!code.includes('@hugeicons/core-free-icons')) return null
      const normalized = normalizeFile(id)
      if (!normalized.startsWith(rendererPrefix)) return null
      if (!normalized.endsWith('.ts') && !normalized.endsWith('.tsx')) return null
      const icons = extractImportedIcons(code)
      if (icons.length === 0) return null
      const registerLines = icons.map(
        ({ imported, local }) => `__kettuRegThemeIcon(${local}, ${JSON.stringify(imported)});`,
      )
      return {
        code: `${code}\nimport { registerThemeIcon as __kettuRegThemeIcon } from ${JSON.stringify(registryPath)};\n${registerLines.join('\n')}\n`,
        map: null,
      }
    },
  }
}
