import { describe, expect, it } from 'vitest'
import {
  countReleaseCategories,
  defaultExpandedVersions,
  filterParsedItems,
  parseFallbackHighlights,
  parseReleaseNotes,
} from './release-notes-parser'

const REAL_KETTU_BILINGUAL_RELEASE = [
  'Feature-packed release introducing static direct-connect Model Providers, Cloud Sync, and fixes.',
  '',
  '## What changed',
  '',
  '- **Static Direct-Connect Model Providers**: Add a static model provider library with encrypted keychain storage, per-agent selection, local proxy discovery (such as Magpie, CLIProxy, and Ollama), and clean hide-when-unbound composer behavior (#4617, #4620, #4630).',
  '- **Performance, Terminals & Sessions**: Pool hidden xterm instances and cap idle agent terminals (#4646); fix Markdown footnote chunking and cut streaming overhead (#4626, thanks @Elliotwu-7).',
  '- **Agent, Harness & Desktop Fixes**: Fix Qoder CN, Mistral Vibe, Grok, loopback `NO_PROXY`, and Bot inbox RPC errors (#4632, #4633, closes #4534, thanks @songxff).',
  '',
  '## 中文',
  '',
  '本次桌面端、Web 端与 Daemon 重大更新带来纯静态直连模型服务商、性能与终端优化及大量稳定性修复。',
  '',
  '- **纯静态直连模型服务商**：新增本地加密凭据保存的模型服务商库、按 Agent 与会话粒度直连上游服务商、自动识别本地代理配置（如 Magpie、CLIProxy、Ollama），并在未绑定时自动隐藏冗余入口（#4617、#4620、#4630）。',
  '- **性能、终端与会话优化**：池化隐藏 xterm 实例并限制空转智能体终端数量（#4646）；优化流式输出与语法高亮开销（#4626，感谢 @Elliotwu-7）。',
  '- **智能体、Harness 与桌面端修复**：修复 `TaskEngine.reopenRound()` 在恢复 `stuck` 回合时的重入锁死锁以及 Qoder CN 与回环 `NO_PROXY` 问题（#4632、#4633，关闭 #4534，感谢 @songxff）。',
].join('\n')

describe('parseReleaseNotes', () => {
  it('parses real Kettu bilingual releases into structured added/improved/fixed summaries', () => {
    const zh = parseReleaseNotes(REAL_KETTU_BILINGUAL_RELEASE, 'zh-CN')
    expect(zh.mode).toBe('structured')
    expect(zh.bilingual).toBe(true)
    expect(zh.added.map((item) => item.lead)).toEqual(['纯静态直连模型服务商'])
    expect(zh.improved.map((item) => item.lead)).toEqual(['性能、终端与会话优化'])
    expect(zh.fixed.map((item) => item.lead)).toEqual(['智能体、Harness 与桌面端修复'])

    // 精简摘要移除 PR 编号与贡献者致谢，保留非 PR 括号与未截断的行内代码。
    expect(zh.added[0]!.summary).not.toMatch(/#4617|#4620/)
    expect(zh.improved[0]!.summary).not.toMatch(/#4646|@Elliotwu-7/)
    expect(zh.fixed[0]!.summary).not.toMatch(/#4632|#4534|@songxff/)
    expect(zh.fixed[0]!.summary).toContain('`TaskEngine.reopenRound()`')
    expect((zh.fixed[0]!.summary.match(/`/g) ?? []).length % 2).toBe(0)

    const en = parseReleaseNotes(REAL_KETTU_BILINGUAL_RELEASE, 'en')
    expect(en.mode).toBe('structured')
    expect(en.bilingual).toBe(true)
    expect(en.added.map((item) => item.lead)).toEqual(['Static Direct-Connect Model Providers'])
    expect(en.improved.map((item) => item.lead)).toEqual(['Performance, Terminals & Sessions'])
    expect(en.fixed.map((item) => item.lead)).toEqual(['Agent, Harness & Desktop Fixes'])
    expect(en.added[0]!.summary).not.toMatch(/#4617/)
    expect(en.fixed[0]!.summary).not.toMatch(/#4632|@songxff|closes/i)
  })

  it('supports explicit Added / Improved / Fixed headings and folded Chinese details blocks', () => {
    const folded = [
      '### New',
      '- **Port Tunnels**: Expose controlled loopback port forwarding (#4637).',
      '### Improvements',
      '- **Sidebar spacing**: Refine narrow sidebar alignment (#4456).',
      '### Bug Fixes',
      '- **Media renewal**: Stop infinite renewal loop on expired media (#4638).',
      '',
      '<details>',
      '<summary>简体中文更新说明</summary>',
      '',
      '### 新增',
      '- **端口隧道**：支持受控本地回环端口转发（#4637）。',
      '### 改进',
      '- **侧边栏间距**：微调窄屏侧边栏对齐体验（#4456）。',
      '### 修复',
      '- **媒体续期**：修复过期媒体无限续期循环（#4638）。',
      '',
      '</details>',
    ].join('\n')

    const zh = parseReleaseNotes(folded, 'zh-CN')
    expect(zh.mode).toBe('structured')
    expect(zh.added).toHaveLength(1)
    expect(zh.improved).toHaveLength(1)
    expect(zh.fixed).toHaveLength(1)
    expect(zh.items.map((item) => item.category)).toEqual(['added', 'improved', 'fixed'])
    expect(zh.added[0]!.summary).toBe('支持受控本地回环端口转发')
    expect(zh.improved[0]!.summary).toBe('微调窄屏侧边栏对齐体验')
    expect(zh.fixed[0]!.summary).toBe('修复过期媒体无限续期循环')

    const en = parseReleaseNotes(folded, 'en')
    expect(en.mode).toBe('structured')
    expect(en.added).toHaveLength(1)
    expect(en.improved).toHaveLength(1)
    expect(en.fixed).toHaveLength(1)
  })

  it('recognizes explicit bracketed and conventional commit item prefixes', () => {
    const body = [
      '- [新增] 支持多版本区间更新日志聚合视图（#4451）。',
      '- 【改进】精简应用内更新日志展示密度（#4453）。',
      '- fix(updater): prevent crash when offline cache is empty (#4490).',
    ].join('\n')

    const parsed = parseReleaseNotes(body, 'zh-CN')
    expect(parsed.mode).toBe('structured')
    expect(parsed.added).toHaveLength(1)
    expect(parsed.added[0]!.summary).toBe('支持多版本区间更新日志聚合视图')
    expect(parsed.improved).toHaveLength(1)
    expect(parsed.improved[0]!.summary).toBe('精简应用内更新日志展示密度')
    expect(parsed.fixed).toHaveLength(1)
    expect(parsed.fixed[0]!.summary).toBe('prevent crash when offline cache is empty')
  })

  it('falls back to markdown mode for fenced code blocks or tables', () => {
    const body = ['### Highlights', '- Something new', '```bash', 'kettu update', '```'].join('\n')

    const parsed = parseReleaseNotes(body, 'en')
    expect(parsed.mode).toBe('markdown')
    expect(parsed.items).toEqual([])
  })

  it('computes default expanded versions, range category counts, filters, and fallback highlights', () => {
    const expanded = defaultExpandedVersions(['0.1.59', '0.1.58', '0.1.57', '0.1.56'])
    expect([...expanded]).toEqual(['0.1.59', '0.1.58'])

    const singleExpanded = defaultExpandedVersions(['0.1.59'])
    expect([...singleExpanded]).toEqual(['0.1.59'])

    const v59 = parseReleaseNotes(REAL_KETTU_BILINGUAL_RELEASE, 'zh-CN')
    const v58 = parseReleaseNotes('### 修复\n- 修复重启闪烁问题（#4400）。', 'zh-CN')
    expect(countReleaseCategories([v59, v58])).toEqual({
      all: 4,
      added: 1,
      improved: 1,
      fixed: 2,
    })
    expect(filterParsedItems(v59, 'fixed')).toHaveLength(1)
    expect(filterParsedItems(v58, 'added')).toHaveLength(0)

    const fallback = parseFallbackHighlights(
      ['新增跨版本更新聚合弹窗', '优化内存与长会话性能', '修复离线回退崩溃问题'],
      'zh-CN',
    )
    expect(fallback.map((item) => item.category)).toEqual(['added', 'improved', 'fixed'])
  })
})
