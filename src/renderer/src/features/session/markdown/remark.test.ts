import { cjk, type CjkPlugin } from '@streamdown/cjk'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { defaultRehypePlugins, Streamdown } from 'streamdown'
import { describe, expect, it } from 'vitest'
import {
  cjkPlugin,
  createSingleTildeSafeCjkPlugin,
  defaultRemarkPluginsNoSingleTilde,
} from './cjk-plugin'
import { remarkPlugins } from './remark'

const rehypePlugins = Object.values(defaultRehypePlugins)

function renderMarkdown(
  markdown: string,
  plugins: typeof remarkPlugins = remarkPlugins,
  cjkOverride: CjkPlugin = cjkPlugin,
): string {
  return renderToStaticMarkup(
    createElement(
      Streamdown,
      {
        mode: 'streaming',
        parseIncompleteMarkdown: false,
        plugins: { cjk: cjkOverride },
        remarkPlugins: plugins,
        rehypePlugins,
        linkSafety: { enabled: false },
        controls: false,
      },
      markdown,
    ),
  )
}

describe('markdown remark & cjkPlugin single-tilde strikethrough handling', () => {
  it('does not strike through single-tilde shell prompts across lines', () => {
    const paste = [
      'root@VM-0-2-ubuntu:~# curl -fsSL https://relay.kettu.sh/v1/nodes/install.sh | sudo bash -s -- token',
      'kettu-relay: no relay node release is published yet',
      'root@VM-0-2-ubuntu:~#',
    ].join('\n')
    const html = renderMarkdown(paste)
    expect(html).not.toContain('<del')
    expect(html.match(/VM-0-2-ubuntu:~#/g)).toHaveLength(2)
  })

  it('does not strike through home paths or approximate numeric ranges', () => {
    const paths = renderMarkdown('Compare ~/a and ~/b before merging.')
    expect(paths).not.toContain('<del')
    expect(paths).toContain('~/a and ~/b')

    const range = renderMarkdown('Latency stays ~10ms to ~20ms under load.')
    expect(range).not.toContain('<del')
    expect(range).toContain('~10ms to ~20ms')
  })

  it('keeps explicit double-tilde strikethrough for Latin and CJK text', () => {
    const latin = renderMarkdown('Keep ~~explicit double tilde~~ struck through.')
    expect(latin).toContain('<del')
    expect(latin).toContain('explicit double tilde')

    const cjk = renderMarkdown('这是~~中文删除线~~。还有~~删除线（括号）~~文本')
    expect(cjk).toContain('<del')
    expect(cjk).toContain('中文删除线')
    expect(cjk).toContain('删除线（括号）')
  })

  it('preserves CJK emphasis and CJK autolink boundary splitting', () => {
    const emphasis = renderMarkdown('这是**重要（提示）**内容')
    expect(emphasis).toContain('data-streamdown="strong"')
    expect(emphasis).toContain('重要（提示）')

    const autolink = renderMarkdown('访问 https://example.com/docs。然后继续')
    expect(autolink).toContain('href="https://example.com/docs"')
    expect(autolink).not.toContain('href="https://example.com/docs。')
  })

  it('also disables single-tilde strikethrough in defaultRemarkPluginsNoSingleTilde', () => {
    const html = renderMarkdown(
      'Check ~/a and ~/b, and ~~中文删除线~~。',
      defaultRemarkPluginsNoSingleTilde,
    )
    expect(html).toContain('~/a and ~/b')
    expect(html).toContain('<del')
    expect(html).toContain('中文删除线')
    expect(html).not.toContain('<del>/a and ')
  })

  it('disables single-tilde strikethrough even when plugin function names are minified (#3762)', () => {
    const renameToMinified = (plugin: CjkPlugin['remarkPluginsAfter'][number]) => {
      if (typeof plugin !== 'function') return plugin
      const wrapped = function (this: unknown, ...args: unknown[]) {
        return (plugin as (this: unknown, ...args: unknown[]) => unknown).apply(this, args)
      }
      Object.defineProperty(wrapped, 'name', { value: 'pN' })
      return wrapped as unknown as CjkPlugin['remarkPluginsAfter'][number]
    }

    const minifiedBase: CjkPlugin = {
      ...cjk,
      remarkPluginsBefore: cjk.remarkPluginsBefore.map(renameToMinified),
      remarkPluginsAfter: cjk.remarkPluginsAfter.map(renameToMinified),
    }
    const safeCjk = createSingleTildeSafeCjkPlugin(minifiedBase)

    const samples = [
      '预计需要 1~2 天,测试 3~5 个文件。',
      '版本 v1.2~v1.5 都受影响,改动约~30行。',
      '大约~3秒,最多~5秒。',
    ]
    for (const sample of samples) {
      const html = renderMarkdown(sample, remarkPlugins, safeCjk)
      expect(html).not.toContain('<del')
      expect(html).toContain(sample)
    }

    const doubleTilde = renderMarkdown('~~这一句本来就该被划掉~~', remarkPlugins, safeCjk)
    expect(doubleTilde).toContain('<del')
    expect(doubleTilde).toContain('这一句本来就该被划掉')

    // Also verify tuple-form strikethrough plugins override singleTilde to false.
    const tupleBase: CjkPlugin = {
      ...minifiedBase,
      remarkPluginsAfter: minifiedBase.remarkPluginsAfter.map((plugin) =>
        typeof plugin === 'function'
          ? ([plugin, { singleTilde: true }] as unknown as CjkPlugin['remarkPluginsAfter'][number])
          : plugin,
      ),
    }
    const tupleSafeCjk = createSingleTildeSafeCjkPlugin(tupleBase)
    const tupleHtml = renderMarkdown(samples[0], remarkPlugins, tupleSafeCjk)
    expect(tupleHtml).not.toContain('<del')
    expect(tupleHtml).toContain(samples[0])
  })

  it('throws when no strikethrough plugin can be found in the base CJK plugin', () => {
    const baseWithoutStrikethrough: CjkPlugin = {
      ...cjk,
      remarkPluginsAfter: [],
    }
    expect(() => createSingleTildeSafeCjkPlugin(baseWithoutStrikethrough)).toThrow(/strikethrough/i)
  })
})

describe('markdown CJK autolink boundary handling (#3281)', () => {
  it('keeps bold, italic, strikethrough, and parentheses outside bare links before CJK punctuation', () => {
    const boldPeriod = renderMarkdown('页面上线了：**https://example.com**。')
    expect(boldPeriod).toContain('data-streamdown="strong"')
    expect(boldPeriod).toContain('href="https://example.com/"')
    expect(boldPeriod).not.toContain('https://example.com**')

    const boldComma = renderMarkdown('用任何浏览器打开 **https://example.com**，电脑、手机都可以。')
    expect(boldComma).toContain('data-streamdown="strong"')
    expect(boldComma).toContain('href="https://example.com/"')
    expect(boldComma).not.toContain('https://example.com**')

    const italicComma = renderMarkdown('*https://example.com*，')
    expect(italicComma).toContain('<em')
    expect(italicComma).toContain('href="https://example.com/"')
    expect(italicComma).not.toContain('https://example.com*')

    const strikePeriod = renderMarkdown('~~https://example.com~~。')
    expect(strikePeriod).toContain('<del')
    expect(strikePeriod).toContain('href="https://example.com/"')
    expect(strikePeriod).not.toContain('https://example.com~~')

    const parensPeriod = renderMarkdown('(https://example.com)。')
    expect(parensPeriod).toContain('href="https://example.com/"')
    expect(parensPeriod).not.toContain('https://example.com)')
    expect(parensPeriod).toContain('(<a ')
    expect(parensPeriod).toContain('</a>)。')
  })

  it('handles paths, query strings, www links, balanced parens, and CJK text after emphasized links', () => {
    const query = renderMarkdown('**https://example.com/path?a=1&b=2**。')
    expect(query).toContain('data-streamdown="strong"')
    expect(query).toContain('href="https://example.com/path?a=1&amp;b=2"')

    const withParens = renderMarkdown('**https://example.com/wiki/Foo_(bar)**。')
    expect(withParens).toContain('data-streamdown="strong"')
    expect(withParens).toContain('href="https://example.com/wiki/Foo_(bar)"')

    const trailingSlash = renderMarkdown('访问 **https://example.com/docs/**！')
    expect(trailingSlash).toContain('data-streamdown="strong"')
    expect(trailingSlash).toContain('href="https://example.com/docs/"')

    const wwwLink = renderMarkdown('访问 **www.example.com**。')
    expect(wwwLink).toContain('data-streamdown="strong"')
    expect(wwwLink).toContain('href="http://www.example.com/"')

    const cjkFollowed = renderMarkdown(
      '请打开**https://example.com**查看，或**https://other.com**。',
    )
    expect(cjkFollowed).toContain('href="https://example.com/"')
    expect(cjkFollowed).toContain('href="https://other.com/"')
    expect(cjkFollowed).not.toContain('https://example.com**')
    expect(cjkFollowed).not.toContain('https://other.com**')

    const localPort = renderMarkdown('访问 **http://127.0.0.1:8080**。')
    expect(localPort).toContain('data-streamdown="strong"')
    expect(localPort).toContain('href="http://127.0.0.1:8080/"')
    expect(localPort).not.toContain('[blocked]')

    const nestedAndPrefix = renderMarkdown(
      '**注意：https://example.com**。~~**https://other.com**~~。（**https://a.com**）。***https://b.com***。页面上线了：**https://c.com**🎉',
    )
    expect(nestedAndPrefix).toContain('href="https://example.com/"')
    expect(nestedAndPrefix).toContain('href="https://other.com/"')
    expect(nestedAndPrefix).toContain('<del>')
    expect(nestedAndPrefix).toContain('href="https://a.com/"')
    expect(nestedAndPrefix).toContain('href="https://b.com/"')
    expect(nestedAndPrefix).toContain('href="https://c.com/"')
    expect(nestedAndPrefix).not.toContain('https://c.com**')
  })

  it('preserves CJK path segments and internal punctuation inside valid URLs', () => {
    const wikiColon = renderMarkdown('参考 https://zh.wikipedia.org/wiki/Portal:首页。')
    expect(wikiColon).toContain('href="https://zh.wikipedia.org/wiki/Portal:%E9%A6%96%E9%A1%B5"')

    const cjkParens = renderMarkdown('**https://zh.wikipedia.org/wiki/中文_(消歧义)**。')
    expect(cjkParens).toContain('data-streamdown="strong"')
    expect(cjkParens).toContain(
      'href="https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87_(%E6%B6%88%E6%AD%A7%E4%B9%89)"',
    )

    const ampQuery = renderMarkdown('**https://example.com/search?a=1&amp=2**。')
    expect(ampQuery).toContain('data-streamdown="strong"')
    expect(ampQuery).toContain('href="https://example.com/search?a=1&amp;amp=2"')

    const asciiPunct = renderMarkdown('**https://example.com/a*b~c**。')
    expect(asciiPunct).toContain('data-streamdown="strong"')
    expect(asciiPunct).toContain('href="https://example.com/a*b~c"')
  })
})
