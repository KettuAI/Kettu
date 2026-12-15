import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build, loadConfigFromFile, type Rolldown } from 'vite'
import { ARTIFACT_TYPES } from '@shared/artifact-types'
import { findCircularChunkGroups } from '../../../tools/build/no-circular-chunks.ts'
import {
  findEntryBackReferences,
  findForbiddenViewerModules,
  PARTS_FILE,
} from '../../../tools/build/viewer-parts.ts'
import { ViewerFiles } from './viewers'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const VIEWERS_CONFIG = path.join(REPO_ROOT, 'vite.viewers.config.mts')

// Matches unguarded `window.kettu.<prop>` reads (as opposed to `window.kettu?.<prop>`).
const UNGUARDED_WINDOW_KETTU_RE = /\bwindow\.kettu\.(?!$)/

function evaluateViewerModuleWithoutHostBridge(entryPath: string): void {
  const entryUrl = pathToFileURL(entryPath).href
  const script = `
    const doc = {
      compatMode: 'CSS1Compat',
      getElementById: () => null,
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, querySelectorAll: () => [] }),
      createElementNS: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
      createTextNode: () => ({}),
      documentElement: { dataset: {}, style: {}, toggleAttribute() {} },
      body: { style: {} },
      head: { appendChild() {} },
      addEventListener() {},
      removeEventListener() {},
      fonts: { ready: Promise.resolve() },
      images: [],
    }
    const win = {
      document: doc,
      navigator: { userAgent: 'Mozilla/5.0', platform: 'MacIntel', maxTouchPoints: 0 },
      location: { href: 'https://example.kettu.page/', origin: 'https://example.kettu.page', search: '', pathname: '/' },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      getComputedStyle: () => ({ fontFamily: 'Inter', getPropertyValue: () => '' }),
      requestAnimationFrame: (cb) => setTimeout(cb, 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
      setTimeout,
      clearTimeout,
      scrollX: 0,
      scrollY: 0,
    }
    win.window = win
    win.self = win
    win.parent = win
    for (const [key, value] of Object.entries({
      window: win,
      self: win,
      document: doc,
      navigator: win.navigator,
      location: win.location,
      matchMedia: win.matchMedia,
      getComputedStyle: win.getComputedStyle,
      HTMLElement: class {},
      Element: class {},
      Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    })) {
      Object.defineProperty(globalThis, key, { value, configurable: true })
    }
    if (globalThis.window.kettu !== undefined) {
      throw new Error('Expected window.kettu to be undefined in standalone published page test')
    }
    await import(${JSON.stringify(entryUrl)})
  `
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

describe('viewer bundle build guards', () => {
  it('detects static and dynamic chunk back-references into viewer entry files', () => {
    const chunks = new Map([
      [
        'document.js',
        {
          fileName: 'document.js',
          isEntry: true,
          imports: ['chunks/common.js'],
          dynamicImports: ['chunks/mermaid.js'],
        },
      ],
      [
        'sheet.js',
        {
          fileName: 'sheet.js',
          isEntry: true,
          imports: ['chunks/common.js'],
          dynamicImports: ['chunks/facade.js'],
        },
      ],
      [
        'chunks/common.js',
        { fileName: 'chunks/common.js', isEntry: false, imports: [], dynamicImports: [] },
      ],
      [
        'chunks/mermaid.js',
        {
          fileName: 'chunks/mermaid.js',
          isEntry: false,
          imports: [],
          dynamicImports: ['document.js'],
        },
      ],
      [
        'chunks/facade.js',
        {
          fileName: 'chunks/facade.js',
          isEntry: false,
          imports: ['sheet.js'],
          dynamicImports: [],
        },
      ],
    ])
    expect(findEntryBackReferences(chunks)).toEqual([
      { chunk: 'chunks/facade.js', target: 'sheet.js', kind: 'static' },
      { chunk: 'chunks/mermaid.js', target: 'document.js', kind: 'dynamic' },
    ])
  })

  it('detects renderer host-bridge and app-store modules in viewer chunks', () => {
    const chunks = new Map([
      [
        'document.js',
        {
          fileName: 'document.js',
          moduleIds: [
            '/repo/src/renderer/src/viewers/document/main.tsx',
            '/repo/src/renderer/src/lib/platform.ts',
            '/repo/src/renderer/src/stores/themes.ts',
          ],
        },
      ],
      [
        'slides.js',
        {
          fileName: 'slides.js',
          moduleIds: ['/repo/src/renderer/src/viewers/slides/main.tsx'],
        },
      ],
    ])
    expect(findForbiddenViewerModules(chunks)).toEqual([
      { chunk: 'document.js', moduleId: '/repo/src/renderer/src/lib/platform.ts' },
      { chunk: 'document.js', moduleId: '/repo/src/renderer/src/stores/themes.ts' },
    ])
  })
})

describe('built _kettu/viewer bundles', () => {
  let tmpRoot = ''
  let viewersDir = ''
  const builtChunks = new Map<string, Rolldown.OutputChunk>()
  const builtAssets = new Set<string>()

  beforeAll(async () => {
    tmpRoot = mkdtempSync(path.join(tmpdir(), 'kettu-viewers-test-'))
    // Mark the temp parent as ESM so Node imports the built entry files without CJS reparsing.
    writeFileSync(path.join(tmpRoot, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8')
    viewersDir = path.join(tmpRoot, 'viewers')

    const loaded = await loadConfigFromFile(
      { command: 'build', mode: 'production' },
      VIEWERS_CONFIG,
      REPO_ROOT,
    )
    if (!loaded) throw new Error(`Could not load ${VIEWERS_CONFIG}`)

    await build({
      ...loaded.config,
      configFile: false,
      logLevel: 'error',
      build: {
        ...loaded.config.build,
        outDir: viewersDir,
        emptyOutDir: true,
      },
      plugins: [
        ...(loaded.config.plugins ?? []),
        {
          name: 'kettu:test-collect-viewer-bundle',
          generateBundle(_, bundle) {
            for (const item of Object.values(bundle)) {
              if (item.type === 'chunk') builtChunks.set(item.fileName, item)
              else builtAssets.add(item.fileName)
            }
          },
        },
      ],
    })
  }, 60_000)

  afterAll(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('emits every viewer entry cleanly with zero static cycles, zero entry back-refs, and zero host leakage', () => {
    expect(builtAssets.has(PARTS_FILE)).toBe(true)
    for (const type of ARTIFACT_TYPES) {
      const entry = builtChunks.get(`${type}.js`)
      expect(entry, `missing entry ${type}.js`).toBeDefined()
      expect(entry!.isEntry).toBe(true)
      expect(entry!.exports, `${type}.js should not re-export internals to chunks`).toEqual([])
      expect(builtAssets.has(`${type}.css`), `missing stylesheet ${type}.css`).toBe(true)
    }

    const staticGraph = new Map<string, readonly string[]>(
      [...builtChunks.entries()].map(([name, chunk]) => [name, chunk.imports]),
    )
    expect(findCircularChunkGroups(staticGraph)).toEqual([])
    expect(findEntryBackReferences(builtChunks)).toEqual([])
    expect(findForbiddenViewerModules(builtChunks)).toEqual([])

    for (const [fileName, chunk] of builtChunks) {
      expect(chunk.code, `${fileName} contains unguarded window.kettu.<prop> access`).not.toMatch(
        UNGUARDED_WINDOW_KETTU_RE,
      )
    }
  })

  it('initializes document, slides, and sheet viewer modules cleanly when window.kettu is absent', () => {
    for (const type of ARTIFACT_TYPES) {
      expect(() =>
        evaluateViewerModuleWithoutHostBridge(path.join(viewersDir, `${type}.js`)),
      ).not.toThrow()
    }
  })

  it('resolves complete file sets per viewer through ViewerFiles.forPage', async () => {
    const files = new ViewerFiles(viewersDir)
    const documentFiles = await files.forPage('document', ['typescript'])
    const docPaths = new Set(documentFiles.map((file) => file.path))
    expect(docPaths.has('document.js')).toBe(true)
    expect(docPaths.has('document.css')).toBe(true)
    expect([...docPaths].some((p) => /^chunks\/vendor-katex-.*\.js$/.test(p))).toBe(true)
    expect([...docPaths].some((p) => /^chunks\/typescript-.*\.js$/.test(p))).toBe(true)

    for (const type of ARTIFACT_TYPES) {
      const pageFiles = await files.forPage(type, [])
      const paths = new Set(pageFiles.map((file) => file.path))
      expect(paths.has(`${type}.js`)).toBe(true)
      expect(paths.has(`${type}.css`)).toBe(true)
      for (const dep of builtChunks.get(`${type}.js`)?.imports ?? []) {
        expect(paths.has(dep), `${type} parts.json missing static import ${dep}`).toBe(true)
      }
    }
  })
})
