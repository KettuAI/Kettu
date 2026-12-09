import { describe, expect, it } from 'vitest'
import {
  formatBotHandoffResources,
  removeMentionTrigger,
  resolveMentionMenuLayout,
  stripLeadingBotMention,
  topLevelWorkspaceEntries,
} from './mention-menu'

describe('resolveMentionMenuLayout', () => {
  it('places Bots & Agent delegation above a visual divider and Reference files below it', () => {
    const layout = resolveMentionMenuLayout({
      inBotChat: false,
      fileBrowseMode: false,
      botCount: 2,
      agentCount: 3,
      sessionCount: 0,
      showEmptySessionsNote: false,
      hasBrowseFilesEntry: true,
      fileCount: 4,
      browserTabCount: 0,
      pluginVisible: false,
    })

    expect(layout).toEqual({
      showTopZone: true,
      showBottomZone: true,
      showDivider: true,
      showReferenceFilesHeading: true,
      showBotsGroup: true,
      showAgentsGroup: true,
      showSessionsGroup: false,
    })
  })

  it('shows the divider when only Agents and Reference files are present', () => {
    const layout = resolveMentionMenuLayout({
      inBotChat: false,
      fileBrowseMode: false,
      botCount: 0,
      agentCount: 2,
      sessionCount: 0,
      showEmptySessionsNote: false,
      hasBrowseFilesEntry: true,
      fileCount: 0,
      browserTabCount: 0,
      pluginVisible: false,
    })

    expect(layout.showTopZone).toBe(true)
    expect(layout.showAgentsGroup).toBe(true)
    expect(layout.showBotsGroup).toBe(false)
    expect(layout.showBottomZone).toBe(true)
    expect(layout.showDivider).toBe(true)
    expect(layout.showReferenceFilesHeading).toBe(true)
  })

  it('hides the top zone and divider in Reference files browse mode', () => {
    const layout = resolveMentionMenuLayout({
      inBotChat: false,
      fileBrowseMode: true,
      botCount: 2,
      agentCount: 3,
      sessionCount: 0,
      showEmptySessionsNote: false,
      hasBrowseFilesEntry: false,
      fileCount: 10,
      browserTabCount: 0,
      pluginVisible: false,
    })

    expect(layout).toEqual({
      showTopZone: false,
      showBottomZone: true,
      showDivider: false,
      showReferenceFilesHeading: true,
      showBotsGroup: false,
      showAgentsGroup: false,
      showSessionsGroup: false,
    })
  })

  it('shows Project sessions (and no Agent delegation) in Bot chats with divider when files exist', () => {
    const withFiles = resolveMentionMenuLayout({
      inBotChat: true,
      fileBrowseMode: false,
      botCount: 1,
      agentCount: 4,
      sessionCount: 3,
      showEmptySessionsNote: false,
      hasBrowseFilesEntry: true,
      fileCount: 2,
      browserTabCount: 0,
      pluginVisible: false,
    })

    expect(withFiles).toEqual({
      showTopZone: true,
      showBottomZone: true,
      showDivider: true,
      showReferenceFilesHeading: true,
      showBotsGroup: true,
      showAgentsGroup: false,
      showSessionsGroup: true,
    })

    const emptyBotWithoutFiles = resolveMentionMenuLayout({
      inBotChat: true,
      fileBrowseMode: false,
      botCount: 1,
      agentCount: 0,
      sessionCount: 0,
      showEmptySessionsNote: true,
      hasBrowseFilesEntry: false,
      fileCount: 0,
      browserTabCount: 0,
      pluginVisible: false,
    })

    expect(emptyBotWithoutFiles.showSessionsGroup).toBe(true)
    expect(emptyBotWithoutFiles.showBottomZone).toBe(false)
    expect(emptyBotWithoutFiles.showDivider).toBe(false)
  })

  it('omits the divider when search matches only workspace files', () => {
    const layout = resolveMentionMenuLayout({
      inBotChat: false,
      fileBrowseMode: false,
      botCount: 0,
      agentCount: 0,
      sessionCount: 0,
      showEmptySessionsNote: false,
      hasBrowseFilesEntry: false,
      fileCount: 5,
      browserTabCount: 0,
      pluginVisible: false,
    })

    expect(layout.showTopZone).toBe(false)
    expect(layout.showBottomZone).toBe(true)
    expect(layout.showDivider).toBe(false)
    expect(layout.showReferenceFilesHeading).toBe(true)
  })
})

describe('removeMentionTrigger', () => {
  it('removes a leading @query cleanly without leaving a dangling space', () => {
    expect(removeMentionTrigger('@codex', { start: 0, query: 'codex' })).toEqual({
      text: '',
      caret: 0,
    })
    expect(removeMentionTrigger('@cod check @app.ts', { start: 0, query: 'cod' })).toEqual({
      text: 'check @app.ts',
      caret: 0,
    })
  })

  it('removes a mid-sentence or trailing @query while preserving file mentions and avoiding double spaces', () => {
    expect(
      removeMentionTrigger('Fix @prompt-box.tsx @codex please', { start: 20, query: 'codex' }),
    ).toEqual({
      text: 'Fix @prompt-box.tsx please',
      caret: 20,
    })
    expect(removeMentionTrigger('请让@claude处理', { start: 2, query: 'claude' })).toEqual({
      text: '请让处理',
      caret: 2,
    })
  })
})

describe('stripLeadingBotMention', () => {
  it('strips leading ASCII or full-width @handle while preserving message body and file refs', () => {
    expect(stripLeadingBotMention('@qa-bot check @src/', 'qa-bot')).toBe('check @src/')
    expect(stripLeadingBotMention('  ＠QA-Bot   review this', 'qa-bot')).toBe('review this')
    expect(stripLeadingBotMention('@qa-bot', 'qa-bot')).toBe('')
    expect(stripLeadingBotMention('hello @qa-bot', 'qa-bot')).toBe('hello @qa-bot')
  })
})

describe('topLevelWorkspaceEntries', () => {
  it('lists top-level folders first (including empty folders), then top-level files, sorted and deduplicated', () => {
    const entries = topLevelWorkspaceEntries(
      ['README.md', 'src/index.ts', 'src/app/main.ts', 'package.json', 'docs/guide.md'],
      ['empty-dir', 'src/nested-empty/'],
    )

    expect(entries).toEqual([
      { path: 'docs', folder: true },
      { path: 'empty-dir', folder: true },
      { path: 'src', folder: true },
      { path: 'package.json', folder: false },
      { path: 'README.md', folder: false },
    ])
  })

  it('respects the entry limit', () => {
    const entries = topLevelWorkspaceEntries(['a/1.ts', 'b/2.ts', 'c.ts', 'd.ts'], [], 3)
    expect(entries).toEqual([
      { path: 'a', folder: true },
      { path: 'b', folder: true },
      { path: 'c.ts', folder: false },
    ])
  })
})

describe('formatBotHandoffResources', () => {
  it('appends deduplicated file and folder references to a Bot handoff message', () => {
    const out = formatBotHandoffResources('Check the layout', [
      { path: 'src/composer/prompt-box.tsx', folder: false },
      { path: 'src/composer', folder: true },
      { path: 'src/composer/', folder: true },
    ])

    expect(out).toBe(
      [
        'Check the layout',
        '',
        'Referenced workspace resources:',
        '- File: `src/composer/prompt-box.tsx`',
        '- Folder: `src/composer/`',
      ].join('\n'),
    )
  })

  it('returns the original body unchanged when there are no resources', () => {
    expect(formatBotHandoffResources('Hello', [])).toBe('Hello')
  })
})
