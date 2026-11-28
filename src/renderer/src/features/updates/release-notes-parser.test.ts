import { describe, expect, it } from 'vitest'
import {
  parseInlineMarkdown,
  parseReleaseNotes,
  selectLocaleMarkdown,
} from './release-notes-parser'

describe('selectLocaleMarkdown', () => {
  it('selects the matching locale when a release folds Simplified Chinese inside <details>', () => {
    const raw = [
      '### Highlights',
      '',
      '- **In-app release notes**: Read release notes inside Kettu. (#3062)',
      '',
      '### Fixes',
      '',
      '- **Context meter**: Align API token totals. (#3131)',
      '',
      '<details>',
      '<summary>简体中文更新说明</summary>',
      '',
      '## 中文',
      '',
      '### 新功能与体验提升',
      '',
      '- **客户端内查看更新内容**：直接在模态框中阅读完整日志。(#3062)',
      '',
      '### 问题修复',
      '',
      '- **上下文占比校准**：对齐真实 API token 总数。(#3131)',
      '',
      '</details>',
    ].join('\n')

    const zh = selectLocaleMarkdown(raw, 'zh-CN')
    expect(zh.bilingual).toBe(true)
    expect(zh.markdown).toContain('客户端内查看更新内容')
    expect(zh.markdown).not.toContain('In-app release notes')

    const en = selectLocaleMarkdown(raw, 'en')
    expect(en.bilingual).toBe(true)
    expect(en.markdown).toContain('In-app release notes')
    expect(en.markdown).not.toContain('客户端内查看更新内容')
  })

  it('selects the matching locale for sibling English and Chinese top-level sections', () => {
    const raw = [
      '## What changed',
      '',
      '- Keep cards in reopened sessions (#2654)',
      '',
      '## 中文',
      '',
      '- 重新打开的会话保留卡片 (#2654)',
    ].join('\n')

    const zh = selectLocaleMarkdown(raw, 'zh-CN')
    expect(zh.bilingual).toBe(true)
    expect(zh.markdown).toBe('- 重新打开的会话保留卡片 (#2654)')

    const en = selectLocaleMarkdown(raw, 'en')
    expect(en.bilingual).toBe(true)
    expect(en.markdown).toContain('Keep cards in reopened sessions (#2654)')
    expect(en.markdown).not.toContain('重新打开的会话保留卡片')
  })

  it('keeps single-language bodies unchanged', () => {
    const raw = '### Highlights\n\n- **Single language**: Only English here. (#100)'
    const res = selectLocaleMarkdown(raw, 'zh-CN')
    expect(res.bilingual).toBe(false)
    expect(res.markdown).toBe(raw)
  })
})

describe('parseReleaseNotes', () => {
  it('parses structured Highlights and Fixes with PR pills, full-width colons, and contributor filtering', () => {
    const markdown = [
      '### 新功能与体验提升',
      '',
      '- **上下文弹窗默认收起明细**：点击右侧 `详情 ⌄` 按需展开。(#3127)',
      '- **Bot 目标范围升级** — 支持三档隔离控制（#3133, #3134）。',
      '',
      '### 问题修复',
      '',
      '- **Antigravity 上下文占比校准**：消除超过 `100%` 异常 ([#3131](https://github.com/KettuAI/Kettu/pull/3131)).',
      '- **编辑重发死锁**：修复失败首条消息回滚卡死 (#3122, thanks @alice).',
      '',
      '## Contributors',
      '',
      '- @alice',
      '',
      '**Full Changelog**: https://github.com/KettuAI/Kettu/compare/v0.1.34...v0.1.35',
    ].join('\n')

    const parsed = parseReleaseNotes(markdown, 'zh-CN')
    expect(parsed.mode).toBe('structured')
    expect(parsed.features).toHaveLength(2)
    expect(parsed.fixes).toHaveLength(2)

    expect(parsed.features[0]).toMatchObject({
      lead: '上下文弹窗默认收起明细',
      body: '点击右侧 `详情 ⌄` 按需展开。',
      prs: [
        {
          number: 3127,
          label: '#3127',
          url: 'https://github.com/KettuAI/Kettu/issues/3127',
        },
      ],
    })

    expect(parsed.features[1]?.prs.map((p) => p.number)).toEqual([3133, 3134])

    expect(parsed.fixes[0]).toMatchObject({
      lead: 'Antigravity 上下文占比校准',
      body: '消除超过 `100%` 异常',
      prs: [
        {
          number: 3131,
          label: '#3131',
          url: 'https://github.com/KettuAI/Kettu/pull/3131',
        },
      ],
    })

    expect(parsed.fixes[1]).toMatchObject({
      lead: '编辑重发死锁',
      body: '修复失败首条消息回滚卡死 (thanks @alice)',
      prs: [
        {
          number: 3122,
          label: '#3122',
          url: 'https://github.com/KettuAI/Kettu/issues/3122',
        },
      ],
    })

    expect(parsed.compareUrl).toBe('https://github.com/KettuAI/Kettu/compare/v0.1.34...v0.1.35')
  })

  it('falls back to plain Markdown mode for unstructured headings, code blocks, or blockquotes', () => {
    const hotfix = [
      '### Security & Stability Hotfix',
      '',
      'This release hardens local direct connections.',
      '',
      '> Existing paired devices do not need to re-pair.',
      '',
      '```bash',
      'kettu direct web off',
      '```',
    ].join('\n')

    const parsed = parseReleaseNotes(hotfix, 'en')
    expect(parsed.mode).toBe('markdown')
    expect(parsed.features).toHaveLength(0)
    expect(parsed.fixes).toHaveLength(0)
    expect(parsed.markdown).toBe(hotfix)
  })

  it('falls back to plain Markdown mode for ungrouped What changed lists while preserving locale selection', () => {
    const raw = [
      '## What changed',
      '',
      '- **Feature A**: Details (#101)',
      '- **Fix B**: Details (#102)',
      '',
      '<details>',
      '<summary>简体中文更新说明</summary>',
      '',
      '## 中文',
      '',
      '- **功能 A**：详情 (#101)',
      '- **修复 B**：详情 (#102)',
      '',
      '</details>',
    ].join('\n')

    const parsedZh = parseReleaseNotes(raw, 'zh-CN')
    expect(parsedZh.mode).toBe('markdown')
    expect(parsedZh.bilingual).toBe(true)
    expect(parsedZh.markdown).toContain('功能 A')
    expect(parsedZh.markdown).not.toContain('Feature A')
  })
})

describe('parseInlineMarkdown', () => {
  it('tokenizes inline code, bold, italic, and safe http(s) links while blocking unsafe protocols', () => {
    const tokens = parseInlineMarkdown(
      'Click `Details` for **bold** and *italic* on [GitHub](https://github.com/KettuAI/Kettu) or [bad](javascript:alert(1)).',
    )

    expect(tokens).toEqual([
      { kind: 'text', text: 'Click ' },
      { kind: 'code', text: 'Details' },
      { kind: 'text', text: ' for ' },
      { kind: 'strong', text: 'bold' },
      { kind: 'text', text: ' and ' },
      { kind: 'em', text: 'italic' },
      { kind: 'text', text: ' on ' },
      { kind: 'link', text: 'GitHub', url: 'https://github.com/KettuAI/Kettu' },
      { kind: 'text', text: ' or [bad](javascript:alert(1)).' },
    ])
  })
})
