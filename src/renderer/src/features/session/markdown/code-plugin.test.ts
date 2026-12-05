import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BundledLanguage, ThemeRegistration } from 'shiki'
import { createCodePlugin, _codePluginCacheForTests } from './code-plugin'
import { kettuCodeTheme } from './code-themes'

const LIGHT_THEME: ThemeRegistration = {
  name: 'test-light',
  type: 'light',
  fg: '#111111',
  bg: '#ffffff',
  settings: [{ scope: 'keyword', settings: { foreground: '#0000cc' } }],
}

const DARK_THEME: ThemeRegistration = {
  name: 'test-dark',
  type: 'dark',
  fg: '#eeeeee',
  bg: '#111111',
  settings: [{ scope: 'keyword', settings: { foreground: '#66aaff' } }],
}

const RICH_ISOMORPHIC_LIGHT: ThemeRegistration = {
  name: 'rich-iso-light',
  type: 'light',
  fg: 'var(--text-primary)',
  bg: 'var(--bg-code-block)',
  settings: [
    {
      scope: 'keyword',
      settings: {
        foreground: 'var(--syntax-keyword)',
        fontStyle: 'bold italic underline strikethrough',
      },
    },
    { scope: 'string', settings: { foreground: 'var(--syntax-string)', fontStyle: 'underline' } },
    { scope: 'comment', settings: { foreground: 'var(--syntax-comment)', fontStyle: 'italic' } },
    {
      scope: 'constant.numeric',
      settings: { foreground: 'var(--syntax-number)', fontStyle: 'strikethrough' },
    },
  ],
}

const RICH_ISOMORPHIC_DARK: ThemeRegistration = {
  ...RICH_ISOMORPHIC_LIGHT,
  name: 'rich-iso-dark',
  type: 'dark',
}

const DIFF_REPLACEMENT_LIGHT: ThemeRegistration = {
  name: 'diff-repl-light',
  type: 'light',
  fg: '#111111',
  bg: '#ffffff',
  colorReplacements: { '#0000cc': '#123456' },
  settings: [{ scope: 'keyword', settings: { foreground: '#0000cc' } }],
}

const DIFF_REPLACEMENT_DARK: ThemeRegistration = {
  name: 'diff-repl-dark',
  type: 'dark',
  fg: '#111111',
  bg: '#ffffff',
  colorReplacements: { '#0000cc': '#654321' },
  settings: [{ scope: 'keyword', settings: { foreground: '#0000cc' } }],
}

const DIFF_ANSI_LIGHT: ThemeRegistration = {
  name: 'diff-ansi-light',
  type: 'light',
  fg: '#111111',
  bg: '#ffffff',
  colors: { 'terminal.ansiRed': '#cc0000' },
  settings: [{ scope: 'keyword', settings: { foreground: '#0000cc' } }],
}

const DIFF_ANSI_DARK: ThemeRegistration = {
  name: 'diff-ansi-dark',
  type: 'dark',
  fg: '#111111',
  bg: '#ffffff',
  colors: { 'terminal.ansiRed': '#ff5555' },
  settings: [{ scope: 'keyword', settings: { foreground: '#0000cc' } }],
}

async function highlightAsync(
  plugin: ReturnType<typeof createCodePlugin>,
  code: string,
  language: BundledLanguage | 'text',
  isIncomplete = false,
) {
  const themes = plugin.getThemes()
  return await new Promise<NonNullable<ReturnType<typeof plugin.highlight>>>((resolve) => {
    const sync = plugin.highlight(
      { code, language: language as BundledLanguage, themes, isIncomplete },
      (asyncResult) => resolve(asyncResult),
    )
    if (sync) resolve(sync)
  })
}

describe('shared Shiki code plugin', () => {
  beforeEach(() => {
    _codePluginCacheForTests.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    _codePluginCacheForTests.clear()
  })

  it('highlights multiple languages through a shared highlighter and serves cached hits synchronously', async () => {
    const plugin = createCodePlugin({ themes: [LIGHT_THEME, DARK_THEME] })
    const ts = await highlightAsync(plugin, 'export const answer = 42', 'typescript')
    expect(ts.tokens.length).toBe(1)
    expect(ts.tokens[0]!.length).toBeGreaterThan(1)

    const json = await highlightAsync(plugin, '{"ok": true}', 'json')
    expect(json.tokens.length).toBe(1)

    // 相同代码块再次请求时直接同步命中缓存。
    const cached = plugin.highlight({
      code: 'export const answer = 42',
      language: 'typescript',
      themes: plugin.getThemes(),
    })
    expect(cached).toBe(ts)
  })

  it('degrades huge blocks to plain tokens synchronously without populating the cache', () => {
    const plugin = createCodePlugin({ themes: [LIGHT_THEME, DARK_THEME] })
    const huge = 'const x = 1;\n'.repeat(5_500)
    const result = plugin.highlight({
      code: huge,
      language: 'typescript',
      themes: plugin.getThemes(),
    })
    expect(result).not.toBeNull()
    expect(result!.tokens.length).toBe(5_501)
    expect(_codePluginCacheForTests.size()).toBe(0)
  })

  it('bounds the web token cache and streaming prefix cache via LRU eviction', async () => {
    vi.stubGlobal('window', { kettu: { client: 'web' } })
    const plugin = createCodePlugin({ themes: [LIGHT_THEME, DARK_THEME] })
    // 预热共享 highlighter 与语言。
    await highlightAsync(plugin, 'const init = 0', 'typescript')

    for (let i = 0; i < 160; i++) {
      await highlightAsync(plugin, `const item_${i} = ${i}`, 'typescript', false)
    }
    expect(_codePluginCacheForTests.size()).toBeLessThanOrEqual(120)
    expect(_codePluginCacheForTests.streamPrefixCount()).toBe(0)

    for (let i = 0; i < 20; i++) {
      await highlightAsync(plugin, `const stream_${i} = ${i}\nconst next = 1`, 'typescript', true)
    }
    expect(_codePluginCacheForTests.streamPrefixCount()).toBeLessThanOrEqual(8)
  })

  describe('stream prefix reuse on completion', () => {
    it('reuses the last streaming result with zero Shiki calls when completion code matches lastCode', async () => {
      const plugin = createCodePlugin({ themes: [LIGHT_THEME, DARK_THEME] })
      await highlightAsync(plugin, 'const warmup = 0', 'typescript')
      const highlighter = _codePluginCacheForTests.getHighlighter()!
      _codePluginCacheForTests.clear()

      const code = 'const a = 1\nconst b = 2'
      const streaming = await highlightAsync(plugin, code, 'typescript', true)
      expect(_codePluginCacheForTests.streamPrefixCount()).toBe(1)

      const spy = vi.spyOn(highlighter, 'codeToTokens')
      const finished = await highlightAsync(plugin, code, 'typescript', false)

      expect(spy).not.toHaveBeenCalled()
      expect(finished).toBe(streaming)
      expect(_codePluginCacheForTests.streamPrefixCount()).toBe(0)

      spy.mockRestore()
      const expected = highlighter.codeToTokens(code, {
        lang: 'typescript',
        themes: { light: 'test-light', dark: 'test-dark' },
      })
      expect(finished).toEqual(expected)
    })

    it('reuses single-line streaming result on completion without colliding with unrelated blocks', async () => {
      const plugin = createCodePlugin({ themes: [LIGHT_THEME, DARK_THEME] })
      await highlightAsync(plugin, 'const warmup = 0', 'typescript')
      const highlighter = _codePluginCacheForTests.getHighlighter()!
      _codePluginCacheForTests.clear()

      await highlightAsync(plugin, 'const single', 'typescript', true)
      const streaming = await highlightAsync(plugin, 'const single = 42', 'typescript', true)
      expect(_codePluginCacheForTests.streamPrefixCount()).toBe(1)

      // 无关静态块不应抢占或清掉流式单行槽位。
      await highlightAsync(plugin, 'const unrelated = 99', 'typescript', false)
      expect(_codePluginCacheForTests.streamPrefixCount()).toBe(1)

      const spy = vi.spyOn(highlighter, 'codeToTokens')
      const finished = await highlightAsync(plugin, 'const single = 42', 'typescript', false)

      expect(spy).not.toHaveBeenCalled()
      expect(finished).toBe(streaming)
      expect(_codePluginCacheForTests.streamPrefixCount()).toBe(0)

      spy.mockRestore()
      expect(finished).toEqual(
        highlighter.codeToTokens('const single = 42', {
          lang: 'typescript',
          themes: { light: 'test-light', dark: 'test-dark' },
        }),
      )
    })

    it('tokenizes only the remaining tail with grammarState on completion and never mutates cached rows', async () => {
      const plugin = createCodePlugin({ themes: [LIGHT_THEME, DARK_THEME] })
      await highlightAsync(plugin, 'const warmup = 0', 'typescript')
      const highlighter = _codePluginCacheForTests.getHighlighter()!
      _codePluginCacheForTests.clear()

      const frame1 = '/* block comment\nstill comment'
      const streaming = await highlightAsync(plugin, frame1, 'typescript', true)
      const firstRowBefore = structuredClone(streaming.tokens[0])
      expect(_codePluginCacheForTests.streamPrefixCount()).toBe(1)

      const fullCode = '/* block comment\nstill comment\nend */\nconst s = `multi\nline`'
      const spy = vi.spyOn(highlighter, 'codeToTokens')
      const finished = await highlightAsync(plugin, fullCode, 'typescript', false)

      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0]![0]).toBe('still comment\nend */\nconst s = `multi\nline`')
      expect(spy.mock.calls[0]![1]).toMatchObject({
        lang: 'typescript',
        grammarState: expect.anything(),
      })
      // 确认已有前缀行 token 未被原地修改。
      expect(streaming.tokens[0]).toEqual(firstRowBefore)
      expect(_codePluginCacheForTests.streamPrefixCount()).toBe(0)

      spy.mockRestore()
      const expected = highlighter.codeToTokens(fullCode, {
        lang: 'typescript',
        themes: { light: 'test-light', dark: 'test-dark' },
      })
      expect(finished).toEqual(expected)
    })

    it('matches full codeToTokens on edge cases: trailing newline (rest === ""), CRLF, and plain text', async () => {
      const plugin = createCodePlugin({ themes: [LIGHT_THEME, DARK_THEME] })
      await highlightAsync(plugin, 'const warmup = 0', 'typescript')
      const highlighter = _codePluginCacheForTests.getHighlighter()!

      // 场景 1：code !== lastCode 且 rest === ''（以 \n 结尾）
      _codePluginCacheForTests.clear()
      await highlightAsync(plugin, 'const a = 1\nconst b', 'typescript', true)
      const trailingLf = await highlightAsync(plugin, 'const a = 1\n', 'typescript', false)
      expect(_codePluginCacheForTests.streamPrefixCount()).toBe(0)
      expect(trailingLf).toEqual(
        highlighter.codeToTokens('const a = 1\n', {
          lang: 'typescript',
          themes: { light: 'test-light', dark: 'test-dark' },
        }),
      )

      // 场景 2：流式最后一帧即以 \n 结尾，完成帧直接零次调用复用
      _codePluginCacheForTests.clear()
      await highlightAsync(plugin, 'const a = 1\n', 'typescript', true)
      const spyZero = vi.spyOn(highlighter, 'codeToTokens')
      const trailingLfExact = await highlightAsync(plugin, 'const a = 1\n', 'typescript', false)
      expect(spyZero).not.toHaveBeenCalled()
      expect(_codePluginCacheForTests.streamPrefixCount()).toBe(0)
      spyZero.mockRestore()
      expect(trailingLfExact).toEqual(
        highlighter.codeToTokens('const a = 1\n', {
          lang: 'typescript',
          themes: { light: 'test-light', dark: 'test-dark' },
        }),
      )

      // 场景 3：\r\n 换行符（流式停在 \r 处，完成帧补全 \r\n 及多行）
      _codePluginCacheForTests.clear()
      await highlightAsync(plugin, 'const a = 1\r\nconst b = 2\r', 'typescript', true)
      const crlfFull = 'const a = 1\r\nconst b = 2\r\nconst c = 3\r\n'
      const crlfResult = await highlightAsync(plugin, crlfFull, 'typescript', false)
      expect(_codePluginCacheForTests.streamPrefixCount()).toBe(0)
      expect(crlfResult).toEqual(
        highlighter.codeToTokens(crlfFull, {
          lang: 'typescript',
          themes: { light: 'test-light', dark: 'test-dark' },
        }),
      )

      // 场景 4：text 纯文本在 \r\n 与 rest === '' 边界下保持完全一致
      _codePluginCacheForTests.clear()
      await highlightAsync(plugin, 'line1\r\nline2', 'text', true)
      const plainTrailing = await highlightAsync(plugin, 'line1\r\n', 'text', false)
      expect(_codePluginCacheForTests.streamPrefixCount()).toBe(0)
      expect(plainTrailing).toEqual(
        highlighter.codeToTokens('line1\r\n', {
          lang: 'text',
          themes: { light: 'test-light', dark: 'test-dark' },
        }),
      )
    })

    it('skips stream prefix reuse for ansi and runs full tokenization', async () => {
      const plugin = createCodePlugin({ themes: [LIGHT_THEME, DARK_THEME] })
      await highlightAsync(plugin, 'const warmup = 0', 'typescript')
      const highlighter = _codePluginCacheForTests.getHighlighter()!
      _codePluginCacheForTests.clear()

      const frame1 = '\x1b[31mred line 1\nstill red'
      const fullAnsi = '\x1b[31mred line 1\nstill red\nstill red 2\x1b[0m'

      const streamRes = _codePluginCacheForTests.highlightWith(
        highlighter,
        frame1,
        'ansi',
        'test-light',
        'test-dark',
        true,
      )
      expect(_codePluginCacheForTests.streamPrefixCount()).toBe(0)
      expect(streamRes).toEqual(
        highlighter.codeToTokens(frame1, {
          lang: 'ansi',
          themes: { light: 'test-light', dark: 'test-dark' },
        }),
      )

      const spy = vi.spyOn(highlighter, 'codeToTokens')
      const finalRes = _codePluginCacheForTests.highlightWith(
        highlighter,
        fullAnsi,
        'ansi',
        'test-light',
        'test-dark',
        false,
      )
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0]![0]).toBe(fullAnsi)
      expect(_codePluginCacheForTests.streamPrefixCount()).toBe(0)
      spy.mockRestore()

      expect(finalRes).toEqual(
        highlighter.codeToTokens(fullAnsi, {
          lang: 'ansi',
          themes: { light: 'test-light', dark: 'test-dark' },
        }),
      )
    })
  })

  describe('isomorphic dual-theme single-pass optimization', () => {
    it('tokenizes kettu-light / kettu-dark in a single pass with 100% parity to native dual themes', async () => {
      const plugin = createCodePlugin({
        themes: [kettuCodeTheme('light'), kettuCodeTheme('dark')],
      })
      await highlightAsync(plugin, 'const warmup = 0', 'typescript')
      await highlightAsync(plugin, '**warmup**', 'markdown')
      const highlighter = _codePluginCacheForTests.getHighlighter()!
      _codePluginCacheForTests.clear()

      const tsCode = [
        '// 单行注释',
        'export interface User { id: number; name: string }',
        'export function greet(u: User): string {',
        '  return `Hello ${u.name} #${u.id}`',
        '}',
      ].join('\n')
      const mdCode = '**bold text** and *italic text* with `inline`'

      const codeSpy = vi.spyOn(highlighter, 'codeToTokens')
      const getThemeSpy = vi.spyOn(highlighter, 'getTheme')

      const tsResult = await highlightAsync(plugin, tsCode, 'typescript')
      expect(codeSpy).toHaveBeenCalledTimes(1)
      expect(codeSpy.mock.calls[0]![1]).toEqual({
        lang: 'typescript',
        theme: 'kettu-light',
        grammarState: undefined,
      })
      const themeLookupsAfterFirst = getThemeSpy.mock.calls.length

      // 相同主题对再次分词应命中等价性缓存，不再重复读取 getTheme 做比较。
      const mdResult = await highlightAsync(plugin, mdCode, 'markdown')
      expect(codeSpy).toHaveBeenCalledTimes(2)
      expect(codeSpy.mock.calls[1]![1]).toEqual({
        lang: 'markdown',
        theme: 'kettu-light',
        grammarState: undefined,
      })
      expect(getThemeSpy.mock.calls.length).toBe(themeLookupsAfterFirst)

      codeSpy.mockRestore()
      getThemeSpy.mockRestore()

      const nativeTs = highlighter.codeToTokens(tsCode, {
        lang: 'typescript',
        themes: { light: 'kettu-light', dark: 'kettu-dark' },
      })
      const nativeMd = highlighter.codeToTokens(mdCode, {
        lang: 'markdown',
        themes: { light: 'kettu-light', dark: 'kettu-dark' },
      })
      expect(tsResult).toEqual(nativeTs)
      expect(mdResult).toEqual(nativeMd)
    })

    it('matches native dual-theme htmlStyle for all fontStyle flags, bgColor, plain text, and ansi', async () => {
      const plugin = createCodePlugin({
        themes: [RICH_ISOMORPHIC_LIGHT, RICH_ISOMORPHIC_DARK],
      })
      await highlightAsync(plugin, 'const warmup = 0', 'typescript')
      const highlighter = _codePluginCacheForTests.getHighlighter()!
      _codePluginCacheForTests.clear()

      const tsCode = 'const n = 42\nconst s = "hi" // note'
      const ansiCode = '\x1b[1;3;4;9;31;42mstyled\x1b[0m plain'
      const plainCode = 'hello\nworld'

      const spy = vi.spyOn(highlighter, 'codeToTokens')
      const tsRes = await highlightAsync(plugin, tsCode, 'typescript')
      const plainRes = await highlightAsync(plugin, plainCode, 'text')
      const ansiRes = _codePluginCacheForTests.highlightWith(
        highlighter,
        ansiCode,
        'ansi',
        'rich-iso-light',
        'rich-iso-dark',
        false,
      )

      expect(spy).toHaveBeenCalledTimes(3)
      for (const call of spy.mock.calls) {
        expect(call[1]).toHaveProperty('theme', 'rich-iso-light')
        expect(call[1]).not.toHaveProperty('themes')
      }
      spy.mockRestore()

      const nativeTs = highlighter.codeToTokens(tsCode, {
        lang: 'typescript',
        themes: { light: 'rich-iso-light', dark: 'rich-iso-dark' },
      })
      const nativePlain = highlighter.codeToTokens(plainCode, {
        lang: 'text',
        themes: { light: 'rich-iso-light', dark: 'rich-iso-dark' },
      })
      const nativeAnsi = highlighter.codeToTokens(ansiCode, {
        lang: 'ansi',
        themes: { light: 'rich-iso-light', dark: 'rich-iso-dark' },
      })

      expect(tsRes).toEqual(nativeTs)
      expect(plainRes).toEqual(nativePlain)
      expect(ansiRes).toEqual(nativeAnsi)
      // 校验含全部样式键时，键集合与顺序与原生 Shiki 完全一致。
      expect(Object.keys(ansiRes.tokens[0]![0]!.htmlStyle!)).toEqual(
        Object.keys(nativeAnsi.tokens[0]![0]!.htmlStyle!),
      )
    })

    it('uses single-pass tokenization when light === dark', async () => {
      const plugin = createCodePlugin({ themes: ['github-light', 'github-light'] })
      await highlightAsync(plugin, 'const warmup = 0', 'typescript')
      const highlighter = _codePluginCacheForTests.getHighlighter()!
      _codePluginCacheForTests.clear()

      const code = 'export const value = [1, 2, 3]'
      const spy = vi.spyOn(highlighter, 'codeToTokens')
      const result = await highlightAsync(plugin, code, 'typescript')

      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0]![1]).toEqual({
        lang: 'typescript',
        theme: 'github-light',
        grammarState: undefined,
      })
      spy.mockRestore()

      expect(result).toEqual(
        highlighter.codeToTokens(code, {
          lang: 'typescript',
          themes: { light: 'github-light', dark: 'github-light' },
        }),
      )
    })

    it('falls back to native dual-theme tokenization for distinct themes (github-light/dark, colorReplacements, ansi colors)', async () => {
      // 1. github-light / github-dark
      const ghPlugin = createCodePlugin({ themes: ['github-light', 'github-dark'] })
      await highlightAsync(ghPlugin, 'const warmup = 0', 'typescript')
      const highlighter = _codePluginCacheForTests.getHighlighter()!
      _codePluginCacheForTests.clear()

      const code = 'export const answer = 42'
      const spy = vi.spyOn(highlighter, 'codeToTokens')
      const ghResult = await highlightAsync(ghPlugin, code, 'typescript')

      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0]![1]).toEqual({
        lang: 'typescript',
        themes: { light: 'github-light', dark: 'github-dark' },
        grammarState: undefined,
      })
      spy.mockRestore()
      expect(ghResult).toEqual(
        highlighter.codeToTokens(code, {
          lang: 'typescript',
          themes: { light: 'github-light', dark: 'github-dark' },
        }),
      )

      // 2. 仅 colorReplacements 不同的双主题必须回退双遍
      const replPlugin = createCodePlugin({
        themes: [DIFF_REPLACEMENT_LIGHT, DIFF_REPLACEMENT_DARK],
      })
      await highlightAsync(replPlugin, 'const warmup = 0', 'typescript')
      _codePluginCacheForTests.clear()

      const replSpy = vi.spyOn(highlighter, 'codeToTokens')
      const replResult = await highlightAsync(replPlugin, code, 'typescript')
      expect(replSpy).toHaveBeenCalledTimes(1)
      expect(replSpy.mock.calls[0]![1]).toHaveProperty('themes', {
        light: 'diff-repl-light',
        dark: 'diff-repl-dark',
      })
      replSpy.mockRestore()
      expect(replResult).toEqual(
        highlighter.codeToTokens(code, {
          lang: 'typescript',
          themes: { light: 'diff-repl-light', dark: 'diff-repl-dark' },
        }),
      )

      // 3. 仅 terminal.ansi* 不同的双主题在 ansi 下必须回退双遍
      const ansiPlugin = createCodePlugin({ themes: [DIFF_ANSI_LIGHT, DIFF_ANSI_DARK] })
      await highlightAsync(ansiPlugin, 'const warmup = 0', 'typescript')
      _codePluginCacheForTests.clear()

      const ansiCode = '\x1b[31merror\x1b[0m'
      const ansiSpy = vi.spyOn(highlighter, 'codeToTokens')
      const ansiResult = _codePluginCacheForTests.highlightWith(
        highlighter,
        ansiCode,
        'ansi',
        'diff-ansi-light',
        'diff-ansi-dark',
        false,
      )
      expect(ansiSpy).toHaveBeenCalledTimes(1)
      expect(ansiSpy.mock.calls[0]![1]).toHaveProperty('themes', {
        light: 'diff-ansi-light',
        dark: 'diff-ansi-dark',
      })
      ansiSpy.mockRestore()
      expect(ansiResult).toEqual(
        highlighter.codeToTokens(ansiCode, {
          lang: 'ansi',
          themes: { light: 'diff-ansi-light', dark: 'diff-ansi-dark' },
        }),
      )
    })

    it('combines single-pass tokenization with streaming incremental reuse cleanly for kettu themes', async () => {
      const plugin = createCodePlugin({
        themes: [kettuCodeTheme('light'), kettuCodeTheme('dark')],
      })
      await highlightAsync(plugin, 'const warmup = 0', 'typescript')
      const highlighter = _codePluginCacheForTests.getHighlighter()!
      _codePluginCacheForTests.clear()

      const spy = vi.spyOn(highlighter, 'codeToTokens')
      await highlightAsync(plugin, '/* header\nline 2', 'typescript', true)
      await highlightAsync(plugin, '/* header\nline 2 */\nconst a = 1', 'typescript', true)
      const finalCode = '/* header\nline 2 */\nconst a = 1\nconst b = 2'
      const result = await highlightAsync(plugin, finalCode, 'typescript', false)

      // 所有调用均走单主题单遍分词，绝不触发双主题回退。
      expect(spy.mock.calls.length).toBeGreaterThan(0)
      for (const call of spy.mock.calls) {
        expect(call[1]).toHaveProperty('theme', 'kettu-light')
        expect(call[1]).not.toHaveProperty('themes')
      }
      expect(_codePluginCacheForTests.streamPrefixCount()).toBe(0)
      spy.mockRestore()

      expect(result).toEqual(
        highlighter.codeToTokens(finalCode, {
          lang: 'typescript',
          themes: { light: 'kettu-light', dark: 'kettu-dark' },
        }),
      )
    })
  })
})
