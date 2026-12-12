// Vite plugin that enables zero-bloat UI icon theming by routing @hugeicons/react through
// themed-hugeicons.tsx, splitting barrel @hugeicons/core-free-icons imports into per-icon subpath
// imports for tree-shaking and chunk isolation, and registering imported icon names in a WeakMap.

import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Plugin } from 'vite'

const CORE_ICONS_IMPORT_RE =
  /import\s*\{([^}]*)\}\s*from\s*['"]@hugeicons\/core-free-icons['"]\s*;?/g

const LIGHTWEIGHT_SUBDIRS = [
  'features/control-overlay/',
  'features/computer-overlay/',
  'features/tray/',
  'components/control/',
]

function normalizeFile(filePath: string): string {
  return filePath.split('?')[0]!.replaceAll('\\', '/')
}

function loadIndividualIcons(rootDir: string): Set<string> {
  const esmDir = resolve(rootDir, 'node_modules/@hugeicons/core-free-icons/dist/esm')
  const icons = new Set<string>()
  try {
    for (const entry of readdirSync(esmDir)) {
      if (!entry.endsWith('.js')) continue
      if (entry === 'index.js' || entry === 'index.min.js' || entry.startsWith('loader.')) continue
      icons.add(entry.slice(0, -3))
    }
  } catch {
    // Fall back to barrel imports when the package directory is unavailable.
  }
  return icons
}

interface ParsedSpecifiers {
  typeSpecs: string[]
  valueSpecs: Array<{ imported: string; local: string }>
}

function parseSpecifiers(rawList: string): ParsedSpecifiers {
  const typeSpecs: string[] = []
  const valueSpecs: Array<{ imported: string; local: string }> = []
  const cleaned = rawList.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  for (const part of cleaned.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('type ')) {
      typeSpecs.push(trimmed)
      continue
    }
    const alias = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(trimmed)
    if (alias) {
      valueSpecs.push({ imported: alias[1]!, local: alias[2]! })
    } else if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) {
      valueSpecs.push({ imported: trimmed, local: trimmed })
    }
  }
  return { typeSpecs, valueSpecs }
}

export function themeIcons(rootDir: string): Plugin {
  const wrapperPath = normalizeFile(resolve(rootDir, 'src/renderer/src/lib/themed-hugeicons.tsx'))
  const registryPath = normalizeFile(
    resolve(rootDir, 'src/renderer/src/lib/theme-icon-registry.ts'),
  )
  const rendererPrefix = normalizeFile(resolve(rootDir, 'src/renderer/src')) + '/'
  const individualIcons = loadIndividualIcons(rootDir)

  const isLightweight = (normalized: string): boolean => {
    if (!normalized.startsWith(rendererPrefix)) return false
    const rel = normalized.slice(rendererPrefix.length)
    return LIGHTWEIGHT_SUBDIRS.some((prefix) => rel.startsWith(prefix))
  }

  return {
    name: 'kettu-theme-icons',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source !== '@hugeicons/react') return null
      if (!importer) return null
      const normalized = normalizeFile(importer)
      if (normalized === wrapperPath || !normalized.startsWith(rendererPrefix)) return null
      // Standalone overlay and tray windows do not expose theme icon asset IPC; use raw icons.
      if (isLightweight(normalized)) return null
      return wrapperPath
    },
    transform(code, id) {
      if (!code.includes('@hugeicons/core-free-icons')) return null
      const normalized = normalizeFile(id)
      if (!normalized.startsWith(rendererPrefix)) return null
      if (!normalized.endsWith('.ts') && !normalized.endsWith('.tsx')) return null

      const allRegistered: Array<{ imported: string; local: string }> = []
      let changed = false
      CORE_ICONS_IMPORT_RE.lastIndex = 0
      const rewritten = code.replace(CORE_ICONS_IMPORT_RE, (full, rawList: string) => {
        const { typeSpecs, valueSpecs } = parseSpecifiers(rawList)
        if (valueSpecs.length === 0) return full

        const directLines: string[] = []
        const barrelSpecs: string[] = [...typeSpecs]
        for (const spec of valueSpecs) {
          allRegistered.push(spec)
          if (individualIcons.has(spec.imported)) {
            directLines.push(
              `import ${spec.local} from '@hugeicons/core-free-icons/${spec.imported}';`,
            )
            changed = true
          } else {
            barrelSpecs.push(
              spec.imported === spec.local ? spec.imported : `${spec.imported} as ${spec.local}`,
            )
          }
        }
        if (directLines.length === 0) return full
        if (barrelSpecs.length > 0) {
          directLines.push(
            `import { ${barrelSpecs.join(', ')} } from '@hugeicons/core-free-icons';`,
          )
        }
        return directLines.join('\n')
      })

      if (allRegistered.length === 0) return null
      if (isLightweight(normalized)) {
        return changed ? { code: rewritten, map: null } : null
      }

      const registerLines = allRegistered.map(
        ({ imported, local }) => `__kettuRegThemeIcon(${local}, ${JSON.stringify(imported)});`,
      )
      return {
        code: `${rewritten}\nimport { registerThemeIcon as __kettuRegThemeIcon } from ${JSON.stringify(registryPath)};\n${registerLines.join('\n')}\n`,
        map: null,
      }
    },
  }
}
