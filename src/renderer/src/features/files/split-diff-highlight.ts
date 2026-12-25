// On-demand Shiki syntax highlighting for the side-by-side diff view, reusing Kettu's shared
// Shiki highlighter and worker pool (`code-plugin.ts`) with chunked off-thread tokenization so
// 10,000-line files stay responsive while scrolling.

import { useEffect, useMemo, useRef, useState } from 'react'
import { languageFromFilePath } from '@shared/code-language'
import { stripLineEol, type HighlightToken } from '@shared/split-diff'
import type { Theme } from '@shared/themes'
import { useDark } from '@renderer/hooks/use-dark'
import { useThemesStore } from '@renderer/stores/themes'
import type { PreviewToken } from './file-hover-highlight'

const FULL_FILE_MAX_LINES = 1_000
const FULL_FILE_MAX_CHARS = 48_000
const CHUNK_LINES = 200
const CHUNK_LEAD_LINES = 16
const CHUNK_MAX_CHARS = 48_000
const MAX_LINE_HIGHLIGHT_CHARS = 2_000

interface HighlightModules {
  createCodePlugin: typeof import('@renderer/features/session/markdown/code-plugin').createCodePlugin
  codeThemes: typeof import('@renderer/features/session/markdown/code-themes').codeThemes
  codeThemeInput: typeof import('@renderer/features/session/markdown/code-themes').codeThemeInput
}

let loadedModules: HighlightModules | null = null
let loadingModules: Promise<HighlightModules> | null = null

function loadModules(): Promise<HighlightModules> {
  if (loadedModules) return Promise.resolve(loadedModules)
  if (!loadingModules) {
    loadingModules = Promise.all([
      import('@renderer/features/session/markdown/code-plugin'),
      import('@renderer/features/session/markdown/code-themes'),
    ]).then(([codePlugin, themes]) => {
      loadedModules = {
        createCodePlugin: codePlugin.createCodePlugin,
        codeThemes: themes.codeThemes,
        codeThemeInput: themes.codeThemeInput,
      }
      return loadedModules
    })
  }
  return loadingModules
}

function resolveLineTokens(tokens: readonly PreviewToken[], dark: boolean): HighlightToken[] {
  return tokens.map((token) => {
    const html = token.htmlStyle
    if (html) {
      const color = dark ? (html['--shiki-dark'] ?? html.color) : html.color
      const fontStyle = dark
        ? (html['--shiki-dark-font-style'] ?? html['font-style'])
        : html['font-style']
      const fontWeight = dark
        ? (html['--shiki-dark-font-weight'] ?? html['font-weight'])
        : html['font-weight']
      return {
        content: token.content,
        ...(color ? { color } : {}),
        ...(fontStyle ? { fontStyle } : {}),
        ...(fontWeight ? { fontWeight } : {}),
      }
    }
    return {
      content: token.content,
      ...(token.color ? { color: token.color } : {}),
    }
  })
}

function runPluginHighlight(
  modules: HighlightModules,
  code: string,
  language: string,
  theme: Theme | null,
  onDone: (tokens: PreviewToken[][]) => void,
): PreviewToken[][] | null {
  const pair = modules.codeThemes(theme)
  const themes: [
    ReturnType<typeof modules.codeThemeInput>,
    ReturnType<typeof modules.codeThemeInput>,
  ] = [modules.codeThemeInput(pair.light), modules.codeThemeInput(pair.dark)]
  const plugin = modules.createCodePlugin({ themes })
  const sync = plugin.highlight(
    {
      code,
      language: language as Parameters<typeof plugin.highlight>[0]['language'],
      themes,
      isIncomplete: false,
    },
    (result) => onDone(result.tokens as PreviewToken[][]),
  )
  return sync ? (sync.tokens as PreviewToken[][]) : null
}

function prepareSlice(
  lines: readonly string[],
  start: number,
  end: number,
): { code: string; skipped: Set<number> } | null {
  const parts: string[] = []
  const skipped = new Set<number>()
  let chars = 0
  for (let i = start; i < end; i++) {
    const text = stripLineEol(lines[i] ?? '')
    if (text.length > MAX_LINE_HIGHLIGHT_CHARS) {
      // Substitute an empty line so very long minified rows never stall TextMate regexes.
      parts.push('')
      skipped.add(i)
      chars += 1
    } else {
      parts.push(text)
      chars += text.length + 1
    }
    if (chars > CHUNK_MAX_CHARS) return null
  }
  return { code: parts.join('\n'), skipped }
}

export interface LineRangeWindow {
  start: number
  end: number
}

export interface SplitDiffHighlights {
  /** Returns resolved syntax tokens for 0-based `lineIndex`, or `null` while plain text is shown. */
  getLine: (side: 'left' | 'right', lineIndex: number) => readonly HighlightToken[] | null
}

type ChunkRows = readonly (PreviewToken[] | undefined)[]

interface SideTokens {
  full: ChunkRows | null
  chunks: ReadonlyMap<number, ChunkRows>
}

interface HighlightSnapshot {
  key: string
  oldLines: readonly string[]
  newLines: readonly string[]
  left: SideTokens
  right: SideTokens
}

interface RequestTracker {
  key: string
  oldLines: readonly string[]
  newLines: readonly string[]
  leftFull: boolean
  rightFull: boolean
  leftChunks: Set<number>
  rightChunks: Set<number>
}

const EMPTY_SIDE: SideTokens = { full: null, chunks: new Map() }

function isSmallSide(lines: readonly string[]): boolean {
  if (lines.length > FULL_FILE_MAX_LINES) return false
  let chars = 0
  for (let i = 0; i < lines.length; i++) {
    const len = lines[i]!.length
    if (len > MAX_LINE_HIGHLIGHT_CHARS) return false
    chars += len + 1
    if (chars > FULL_FILE_MAX_CHARS) return false
  }
  return true
}

/**
 * Provides syntax tokens for both sides of a split diff. Small files tokenize as a whole (keeping
 * full cross-line grammar state); large files tokenize in 200-line chunks around the visible
 * viewport via the shared Shiki worker so scrolling 10,000-line files stays off the main thread.
 */
export function useSplitDiffHighlights({
  path,
  oldLines,
  newLines,
  visibleLeft,
  visibleRight,
}: {
  path: string
  oldLines: readonly string[]
  newLines: readonly string[]
  visibleLeft: LineRangeWindow
  visibleRight: LineRangeWindow
}): SplitDiffHighlights {
  const dark = useDark()
  const codeThemes = useThemesStore((s) => s.codeThemes)
  const language = useMemo(() => languageFromFilePath(path), [path])
  const [modulesReady, setModulesReady] = useState(() => loadedModules !== null)

  const cacheKey = `${language}\0${codeThemes.light}\0${codeThemes.dark}`
  const leftStart = visibleLeft.start
  const leftEnd = visibleLeft.end
  const rightStart = visibleRight.start
  const rightEnd = visibleRight.end

  const [snapshot, setSnapshot] = useState<HighlightSnapshot>(() => ({
    key: cacheKey,
    oldLines,
    newLines,
    left: EMPTY_SIDE,
    right: EMPTY_SIDE,
  }))

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const trackerRef = useRef<RequestTracker>({
    key: '',
    oldLines: [],
    newLines: [],
    leftFull: false,
    rightFull: false,
    leftChunks: new Set(),
    rightChunks: new Set(),
  })

  useEffect(() => {
    if (language === 'text' || loadedModules) return
    let active = true
    void loadModules()
      .then(() => {
        if (active) setModulesReady(true)
      })
      .catch(() => {
        // Plain text stays readable if syntax highlighting fails to load.
      })
    return () => {
      active = false
    }
  }, [language])

  useEffect(() => {
    if (language === 'text' || !modulesReady || !loadedModules) return
    const modules = loadedModules
    const activeTheme = useThemesStore.getState().shown

    let tracker = trackerRef.current
    if (
      tracker.key !== cacheKey ||
      tracker.oldLines !== oldLines ||
      tracker.newLines !== newLines
    ) {
      tracker = {
        key: cacheKey,
        oldLines,
        newLines,
        leftFull: false,
        rightFull: false,
        leftChunks: new Set(),
        rightChunks: new Set(),
      }
      trackerRef.current = tracker
    }

    const commitFull = (side: 'left' | 'right', rows: ChunkRows) => {
      if (!mountedRef.current || trackerRef.current !== tracker) return
      setSnapshot((prev) => {
        const base =
          prev.key === cacheKey && prev.oldLines === oldLines && prev.newLines === newLines
            ? prev
            : { key: cacheKey, oldLines, newLines, left: EMPTY_SIDE, right: EMPTY_SIDE }
        return side === 'left'
          ? { ...base, left: { full: rows, chunks: base.left.chunks } }
          : { ...base, right: { full: rows, chunks: base.right.chunks } }
      })
    }

    const commitChunk = (side: 'left' | 'right', chunkIdx: number, rows: ChunkRows) => {
      if (!mountedRef.current || trackerRef.current !== tracker) return
      setSnapshot((prev) => {
        const base =
          prev.key === cacheKey && prev.oldLines === oldLines && prev.newLines === newLines
            ? prev
            : { key: cacheKey, oldLines, newLines, left: EMPTY_SIDE, right: EMPTY_SIDE }
        const cur = side === 'left' ? base.left : base.right
        const nextChunks = new Map(cur.chunks)
        nextChunks.set(chunkIdx, rows)
        return side === 'left'
          ? { ...base, left: { full: cur.full, chunks: nextChunks } }
          : { ...base, right: { full: cur.full, chunks: nextChunks } }
      })
    }

    const requestSide = (
      side: 'left' | 'right',
      lines: readonly string[],
      winStart: number,
      winEnd: number,
    ) => {
      if (lines.length === 0) return

      if (isSmallSide(lines)) {
        if (side === 'left' ? tracker.leftFull : tracker.rightFull) return
        if (side === 'left') tracker.leftFull = true
        else tracker.rightFull = true

        const code = lines.map(stripLineEol).join('\n')
        const sync = runPluginHighlight(modules, code, language, activeTheme, (tokenized) =>
          commitFull(side, tokenized),
        )
        if (sync) queueMicrotask(() => commitFull(side, sync))
        return
      }

      // Large file: tokenize 200-line chunks around the visible range with a small lead-in for
      // multi-line comments and template literals.
      const requested = side === 'left' ? tracker.leftChunks : tracker.rightChunks
      const firstChunk = Math.max(0, Math.floor(Math.max(0, winStart - 60) / CHUNK_LINES))
      const lastChunk = Math.min(
        Math.floor((lines.length - 1) / CHUNK_LINES),
        Math.floor((winEnd + 60) / CHUNK_LINES),
      )

      for (let chunkIdx = firstChunk; chunkIdx <= lastChunk; chunkIdx++) {
        if (requested.has(chunkIdx)) continue
        requested.add(chunkIdx)
        const chunkStart = chunkIdx * CHUNK_LINES
        const chunkEnd = Math.min(lines.length, chunkStart + CHUNK_LINES)
        const leadStart = Math.max(0, chunkStart - CHUNK_LEAD_LINES)
        const leadCount = chunkStart - leadStart
        const slice = prepareSlice(lines, leadStart, chunkEnd)
        if (!slice) continue

        const extract = (tokenized: PreviewToken[][]): ChunkRows => {
          const rows: (PreviewToken[] | undefined)[] = new Array(chunkEnd - chunkStart)
          for (let i = chunkStart; i < chunkEnd; i++) {
            if (!slice.skipped.has(i)) rows[i - chunkStart] = tokenized[i - chunkStart + leadCount]
          }
          return rows
        }

        const sync = runPluginHighlight(modules, slice.code, language, activeTheme, (tokenized) =>
          commitChunk(side, chunkIdx, extract(tokenized)),
        )
        if (sync) queueMicrotask(() => commitChunk(side, chunkIdx, extract(sync)))
      }
    }

    requestSide('left', oldLines, leftStart, leftEnd)
    requestSide('right', newLines, rightStart, rightEnd)
  }, [
    cacheKey,
    language,
    modulesReady,
    oldLines,
    newLines,
    leftStart,
    leftEnd,
    rightStart,
    rightEnd,
  ])

  return useMemo<SplitDiffHighlights>(() => {
    const valid =
      snapshot.key === cacheKey && snapshot.oldLines === oldLines && snapshot.newLines === newLines
    return {
      getLine: (side, lineIndex) => {
        if (!valid) return null
        const tokens = side === 'left' ? snapshot.left : snapshot.right
        const raw =
          tokens.full !== null
            ? tokens.full[lineIndex]
            : tokens.chunks.get(Math.floor(lineIndex / CHUNK_LINES))?.[lineIndex % CHUNK_LINES]
        if (!raw) return null
        return resolveLineTokens(raw, dark)
      },
    }
  }, [cacheKey, dark, newLines, oldLines, snapshot])
}
