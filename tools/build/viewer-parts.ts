// A Vite plugin for the type viewers' build: writes `parts.json`, which lists for each viewer the
// files its page always loads, and apart from them the files each code language adds, so a
// published copy carries only the languages its content uses instead of every one Shiki knows.

import { bundledLanguagesInfo } from 'shiki'
import type { Plugin, Rolldown } from 'vite'

export const PARTS_FILE = 'parts.json'

const LANGUAGE = /[\\/]@shikijs[\\/]langs[\\/]dist[\\/]([^\\/]+)\.mjs$/
// The viewers give Shiki themes of their own and its JavaScript engine, so they never load these.
const UNUSED =
  /[\\/](@shikijs[\\/]themes[\\/]dist[\\/][^\\/]+|shiki[\\/]dist[\\/]wasm|@shikijs[\\/]engine-oniguruma[\\/]dist[\\/]wasm-inlined)\.mjs$/
const CSS_URL = /url\(\s*['"]?\.\/([^'")?#]+)/g

export interface ViewerParts {
  /** Each name a fence may give a language, by the language's id. */
  aliases: Record<string, string>
  viewers: Record<string, { files: string[]; languages: Record<string, string[]> }>
}

export interface EntryBackReference {
  chunk: string
  target: string
  kind: 'static' | 'dynamic'
}

export interface ForbiddenViewerModule {
  chunk: string
  moduleId: string
}

// Renderer app-host modules that assume Electron/web-client preload globals (e.g. `window.kettu`)
// or bundle the full desktop store/i18n graph. Standalone published viewers must never pull them in.
const FORBIDDEN_VIEWER_MODULE_RE =
  /(?:^|\/)src\/renderer\/src\/(?:stores\/|lib\/(?:platform|i18n|host)\.ts$)/

/**
 * Finds any emitted chunk that statically or dynamically imports a viewer entry chunk
 * (`document.js`, `slides.js`, `sheet.js`). Entry chunks must remain roots of the module graph so
 * lazily loaded chunks never form circular back-references into them.
 */
export function findEntryBackReferences(
  chunks: ReadonlyMap<
    string,
    Pick<Rolldown.OutputChunk, 'fileName' | 'isEntry' | 'imports' | 'dynamicImports'>
  >,
): EntryBackReference[] {
  const entries = new Set<string>()
  for (const chunk of chunks.values()) {
    if (chunk.isEntry) entries.add(chunk.fileName)
  }
  const refs: EntryBackReference[] = []
  for (const chunk of chunks.values()) {
    for (const target of chunk.imports) {
      if (entries.has(target)) refs.push({ chunk: chunk.fileName, target, kind: 'static' })
    }
    for (const target of chunk.dynamicImports) {
      if (entries.has(target)) refs.push({ chunk: chunk.fileName, target, kind: 'dynamic' })
    }
  }
  return refs.sort((a, b) => a.chunk.localeCompare(b.chunk) || a.target.localeCompare(b.target))
}

/** Finds renderer host-bridge or app-store modules accidentally bundled into a standalone viewer. */
export function findForbiddenViewerModules(
  chunks: ReadonlyMap<string, Pick<Rolldown.OutputChunk, 'fileName' | 'moduleIds'>>,
): ForbiddenViewerModule[] {
  const found: ForbiddenViewerModule[] = []
  for (const chunk of chunks.values()) {
    for (const id of chunk.moduleIds) {
      const normalized = id.replaceAll('\\', '/')
      if (FORBIDDEN_VIEWER_MODULE_RE.test(normalized)) {
        found.push({ chunk: chunk.fileName, moduleId: normalized })
      }
    }
  }
  return found.sort(
    (a, b) => a.chunk.localeCompare(b.chunk) || a.moduleId.localeCompare(b.moduleId),
  )
}

export function viewerParts(): Plugin {
  return {
    name: 'kettu:viewer-parts',
    apply: 'build',
    generateBundle(_, bundle) {
      const chunks = new Map<string, Rolldown.OutputChunk>()
      const styles = new Map<string, string>()
      for (const item of Object.values(bundle)) {
        if (item.type === 'chunk') chunks.set(item.fileName, item)
        else if (item.fileName.endsWith('.css')) styles.set(item.fileName, String(item.source))
      }
      const backRefs = findEntryBackReferences(chunks)
      if (backRefs.length > 0) {
        const lines = backRefs.map((ref) => `  ${ref.chunk} -(${ref.kind})-> ${ref.target}`)
        this.error(
          `Viewer chunks must not import viewer entry files (prevents circular chunk back-references):\n${lines.join('\n')}`,
        )
      }
      const forbidden = findForbiddenViewerModules(chunks)
      if (forbidden.length > 0) {
        const lines = forbidden.map((hit) => `  ${hit.chunk}: ${hit.moduleId}`)
        this.error(
          `Standalone viewer bundle pulled in renderer app-host modules (breaks published pages without window.kettu):\n${lines.join('\n')}`,
        )
      }
      /** Whether every module of the chunk is one of `pattern`'s. */
      const only = (file: string, pattern: RegExp): boolean => {
        const ids = chunks.get(file)?.moduleIds ?? []
        return ids.length > 0 && ids.every((id) => pattern.test(id))
      }
      /** The languages a chunk of Shiki's grammars holds, several when Rolldown merged them. */
      const languagesIn = (file: string): string[] =>
        only(file, LANGUAGE) ? chunks.get(file)!.moduleIds.map((id) => LANGUAGE.exec(id)![1]!) : []
      /** A chunk, what it imports, and their styles and the files those name. */
      const closure = (file: string, into = new Set<string>()): Set<string> => {
        if (into.has(file)) return into
        into.add(file)
        const chunk = chunks.get(file)
        if (!chunk) return into
        for (const css of chunk.viteMetadata?.importedCss ?? []) {
          into.add(css)
          const dir = css.includes('/') ? css.slice(0, css.lastIndexOf('/') + 1) : ''
          for (const [, url] of (styles.get(css) ?? '').matchAll(CSS_URL)) into.add(`${dir}${url}`)
        }
        for (const asset of chunk.viteMetadata?.importedAssets ?? []) into.add(asset)
        for (const imported of chunk.imports) closure(imported, into)
        return into
      }
      const parts: ViewerParts = { aliases: {}, viewers: {} }
      for (const info of bundledLanguagesInfo) {
        for (const name of [info.id, ...(info.aliases ?? [])]) parts.aliases[name] = info.id
      }
      for (const entry of chunks.values()) {
        if (!entry.isEntry) continue
        const files = new Set<string>()
        const languages = new Map<string, string>()
        const pending = [entry.fileName]
        while (pending.length > 0) {
          for (const file of closure(pending.pop()!)) {
            if (files.has(file)) continue
            files.add(file)
            for (const later of chunks.get(file)?.dynamicImports ?? []) {
              if (only(later, UNUSED)) continue
              const held = languagesIn(later)
              for (const language of held) languages.set(language, later)
              if (held.length === 0) pending.push(later)
            }
          }
        }
        const byLanguage: Record<string, string[]> = {}
        for (const [language, file] of languages) {
          byLanguage[language] = [...closure(file)].filter((part) => !files.has(part))
        }
        parts.viewers[entry.name] = { files: [...files].sort(), languages: byLanguage }
      }
      this.emitFile({ type: 'asset', fileName: PARTS_FILE, source: JSON.stringify(parts) })
    },
  }
}
