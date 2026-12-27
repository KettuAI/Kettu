import { describe, expect, it } from 'vitest'
import {
  buildMentionBreadcrumbs,
  clearMentionQuery,
  filterMentionableBots,
  formatBotHandoffResources,
  isCaretAtMentionEnd,
  mentionBrowseRestoreKey,
  parentMentionBrowseFolder,
  relativeMentionDir,
  removeMentionTrigger,
  resolveMentionArrowNavigation,
  resolveMentionMenuLayout,
  stripLeadingBotMention,
  topLevelWorkspaceEntries,
  workspaceEntriesInFolder,
} from './mention-menu'
import { resolveBotEmptyComposerTarget, resolvePromptBoxBotId } from './sidebar-drafts'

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
      showModelAssignGroup: false,
      showHostsGroup: false,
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
      showModelAssignGroup: false,
      showHostsGroup: false,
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
      showModelAssignGroup: false,
      showHostsGroup: false,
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

  it('shows Sessions group in regular chats and isolates it in sessionBrowseMode', () => {
    const regular = resolveMentionMenuLayout({
      inBotChat: false,
      fileBrowseMode: false,
      botCount: 1,
      agentCount: 0,
      hasModelAssignEntry: true,
      hasBrowseSessionsEntry: true,
      sessionCount: 3,
      showEmptySessionsNote: false,
      hasBrowseFilesEntry: true,
      fileCount: 2,
      browserTabCount: 0,
      pluginVisible: false,
    })

    expect(regular).toEqual({
      showTopZone: true,
      showBottomZone: true,
      showDivider: true,
      showReferenceFilesHeading: true,
      showBotsGroup: true,
      showAgentsGroup: false,
      showModelAssignGroup: true,
      showHostsGroup: false,
      showSessionsGroup: true,
    })

    const secondLevel = resolveMentionMenuLayout({
      inBotChat: false,
      fileBrowseMode: false,
      sessionBrowseMode: true,
      botCount: 2,
      agentCount: 0,
      hasModelAssignEntry: true,
      sessionCount: 10,
      showEmptySessionsNote: false,
      hasBrowseFilesEntry: true,
      fileCount: 5,
      browserTabCount: 1,
      pluginVisible: true,
    })

    expect(secondLevel).toEqual({
      showTopZone: true,
      showBottomZone: false,
      showDivider: false,
      showReferenceFilesHeading: false,
      showBotsGroup: false,
      showAgentsGroup: false,
      showModelAssignGroup: false,
      showHostsGroup: false,
      showSessionsGroup: true,
    })

    const hostBrowse = resolveMentionMenuLayout({
      inBotChat: false,
      fileBrowseMode: false,
      hostBrowseMode: true,
      botCount: 2,
      agentCount: 0,
      hasModelAssignEntry: true,
      hostCount: 6,
      sessionCount: 3,
      showEmptySessionsNote: false,
      hasBrowseFilesEntry: true,
      fileCount: 5,
      browserTabCount: 0,
      pluginVisible: false,
    })

    expect(hostBrowse).toEqual({
      showTopZone: true,
      showBottomZone: false,
      showDivider: false,
      showReferenceFilesHeading: false,
      showBotsGroup: false,
      showAgentsGroup: false,
      showModelAssignGroup: false,
      showHostsGroup: true,
      showSessionsGroup: false,
    })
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

describe('Reference artifacts in the @ menu', () => {
  const layout = {
    inBotChat: false,
    fileBrowseMode: false,
    botCount: 1,
    agentCount: 0,
    sessionCount: 2,
    showEmptySessionsNote: false,
    hasBrowseFilesEntry: false,
    fileCount: 0,
    browserTabCount: 0,
    pluginVisible: false,
  }

  it('opens the resource zone for the entry or a match and stands alone while browsing', () => {
    expect(resolveMentionMenuLayout(layout).showBottomZone).toBe(false)
    for (const shown of [{ hasBrowseArtifactsEntry: true }, { artifactCount: 1 }]) {
      expect(resolveMentionMenuLayout({ ...layout, ...shown })).toMatchObject({
        showBottomZone: true,
        showDivider: true,
        showReferenceFilesHeading: false,
      })
    }
    expect(resolveMentionMenuLayout({ ...layout, artifactBrowseMode: true })).toMatchObject({
      showTopZone: false,
      showDivider: false,
      showSessionsGroup: false,
    })
  })

  it('enters with ArrowRight and leaves with ArrowLeft once nothing is typed', () => {
    const press = (key: string, query: string, browsing: boolean) =>
      resolveMentionArrowNavigation({
        key,
        mentionOpen: true,
        composing: false,
        modified: false,
        text: `@${query}`,
        caret: query.length + 1,
        query,
        fileBrowseMode: false,
        artifactBrowseMode: browsing,
        hasBrowseFolder: false,
        activeIsBrowseFiles: false,
        activeIsBrowseArtifacts: !browsing,
        activeIsFolder: false,
      })
    expect(press('ArrowRight', '', false)).toBe('enter_browse_artifacts')
    expect(press('ArrowRight', '', true)).toBe('none')
    expect(press('ArrowLeft', '', true)).toBe('navigate_up')
    expect(press('ArrowLeft', 'plan', true)).toBe('none')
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

  it('preserves Windows UNC backslash separator for folder resources', () => {
    expect(
      formatBotHandoffResources('Check docs', [
        { path: '\\\\fileserver\\share\\docs', folder: true },
        { path: '\\\\fileserver\\share\\docs\\', folder: true },
      ]),
    ).toBe(
      [
        'Check docs',
        '',
        'Referenced workspace resource:',
        '- Folder: `\\\\fileserver\\share\\docs\\`',
      ].join('\n'),
    )
  })
})

describe('workspaceEntriesInFolder', () => {
  it('lists only direct child folders and files of the target folder, sorted and deduplicated', () => {
    const entries = workspaceEntriesInFolder(
      [
        'README.md',
        'src/main.tsx',
        'src/app.tsx',
        'src/features/composer/prompt-box.tsx',
        'src/features/files/paths.ts',
        'src/shared/mention-menu.ts',
        'src-other/ignored.ts',
      ],
      'src',
      ['src/empty-sub/', 'src/deep/nested/empty', 'other/empty'],
    )

    expect(entries).toEqual([
      { path: 'src/deep', folder: true },
      { path: 'src/empty-sub', folder: true },
      { path: 'src/features', folder: true },
      { path: 'src/shared', folder: true },
      { path: 'src/app.tsx', folder: false },
      { path: 'src/main.tsx', folder: false },
    ])
  })

  it('returns an empty list for an empty folder and normalizes slashes', () => {
    expect(workspaceEntriesInFolder(['src/a.ts'], '/empty-dir/', ['empty-dir'])).toEqual([])
    expect(
      workspaceEntriesInFolder(
        ['src\\renderer\\app.tsx', 'src\\renderer\\ui\\btn.tsx'],
        '\\src\\renderer\\',
      ),
    ).toEqual([
      { path: 'src/renderer/ui', folder: true },
      { path: 'src/renderer/app.tsx', folder: false },
    ])
  })
})

describe('parentMentionBrowseFolder', () => {
  it('steps up one directory level while preserving multi-root metadata, returning null at top level', () => {
    expect(parentMentionBrowseFolder({ path: 'src/renderer/features' })).toEqual({
      path: 'src/renderer',
    })
    expect(parentMentionBrowseFolder({ path: 'src' })).toBeNull()
    expect(
      parentMentionBrowseFolder({
        path: 'src/api',
        rootPath: '/work/cloud',
        rootLabel: 'cloud',
      }),
    ).toEqual({
      path: 'src',
      rootPath: '/work/cloud',
      rootLabel: 'cloud',
    })
    expect(
      parentMentionBrowseFolder({
        path: 'src',
        rootPath: '/work/cloud',
        rootLabel: 'cloud',
      }),
    ).toBeNull()
    expect(
      parentMentionBrowseFolder({
        path: '',
        rootPath: '/work/cloud',
        rootLabel: 'cloud',
      }),
    ).toBeNull()
  })
})

describe('buildMentionBreadcrumbs', () => {
  it('builds clickable ancestor crumbs and marks the current folder', () => {
    expect(buildMentionBreadcrumbs({ path: 'src/renderer/features' })).toEqual({
      elided: false,
      fullPath: 'src/renderer/features/',
      segments: [
        { label: 'src', target: { path: 'src' }, current: false },
        { label: 'renderer', target: { path: 'src/renderer' }, current: false },
        { label: 'features', target: { path: 'src/renderer/features' }, current: true },
      ],
    })
  })

  it('elides deep ancestor paths while preserving exact targets for visible segments', () => {
    expect(buildMentionBreadcrumbs({ path: 'a/b/c/d/e/f' }, 3)).toEqual({
      elided: true,
      fullPath: 'a/b/c/d/e/f/',
      segments: [
        { label: 'd', target: { path: 'a/b/c/d' }, current: false },
        { label: 'e', target: { path: 'a/b/c/d/e' }, current: false },
        { label: 'f', target: { path: 'a/b/c/d/e/f' }, current: true },
      ],
    })
  })

  it('includes the workspace root label for multi-root folders', () => {
    expect(
      buildMentionBreadcrumbs({ path: 'src/api', rootPath: '/work/cloud', rootLabel: 'cloud' }),
    ).toEqual({
      elided: false,
      fullPath: 'cloud/src/api/',
      segments: [
        {
          label: 'cloud',
          target: { path: '', rootPath: '/work/cloud', rootLabel: 'cloud' },
          current: false,
        },
        {
          label: 'src',
          target: { path: 'src', rootPath: '/work/cloud', rootLabel: 'cloud' },
          current: false,
        },
        {
          label: 'api',
          target: { path: 'src/api', rootPath: '/work/cloud', rootLabel: 'cloud' },
          current: true,
        },
      ],
    })
  })
})

describe('relativeMentionDir', () => {
  it('omits redundant parent dir for direct children of the browsed folder and keeps UTF-16 offsets for nested matches', () => {
    expect(relativeMentionDir('README.md', null)).toBeNull()
    expect(relativeMentionDir('src/renderer/main.tsx', null)).toEqual({
      text: 'src/renderer',
      offset: 0,
    })
    expect(relativeMentionDir('src/renderer/main.tsx', 'src/renderer')).toBeNull()
    expect(relativeMentionDir('src/renderer/features', 'src/renderer')).toBeNull()
    expect(
      relativeMentionDir('src/renderer/features/composer/prompt-box.tsx', 'src/renderer'),
    ).toEqual({
      text: 'features/composer',
      offset: 'src/renderer/'.length,
    })
  })
})

describe('clearMentionQuery & isCaretAtMentionEnd', () => {
  it('clears the typed query while preserving @ or full-width ＠ and surrounding text', () => {
    expect(clearMentionQuery('check @src please', { start: 6, query: 'src' })).toEqual({
      text: 'check @ please',
      caret: 7,
    })
    expect(clearMentionQuery('请看＠comp', { start: 2, query: 'comp' })).toEqual({
      text: '请看＠',
      caret: 3,
    })
    expect(clearMentionQuery('@', { start: 0, query: '' })).toEqual({
      text: '@',
      caret: 1,
    })
  })

  it('distinguishes token end from mid-word caret positions', () => {
    expect(isCaretAtMentionEnd('@src', 4)).toBe(true)
    expect(isCaretAtMentionEnd('@src rest', 4)).toBe(true)
    expect(isCaretAtMentionEnd('@src rest', 2)).toBe(false)
    expect(isCaretAtMentionEnd('@src', 1)).toBe(false)
    expect(isCaretAtMentionEnd('@src', null)).toBe(false)
  })
})

describe('resolveMentionArrowNavigation', () => {
  const base = {
    mentionOpen: true,
    composing: false,
    modified: false,
    text: '@',
    caret: 1,
    query: '',
    fileBrowseMode: true,
    hasBrowseFolder: false,
    activeIsBrowseFiles: false,
    activeIsFolder: false,
  }

  it('enters the highlighted folder or Reference files entry on ArrowRight when caret is at token end', () => {
    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowRight',
        activeIsFolder: true,
      }),
    ).toBe('enter_folder')

    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowRight',
        fileBrowseMode: false,
        activeIsBrowseSessions: true,
      }),
    ).toBe('enter_browse_sessions')

    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowLeft',
        fileBrowseMode: false,
        sessionBrowseMode: true,
      }),
    ).toBe('navigate_up')

    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowLeft',
        text: '@push',
        caret: 5,
        query: 'push',
        fileBrowseMode: false,
        sessionBrowseMode: true,
      }),
    ).toBe('none')

    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowRight',
        fileBrowseMode: false,
        activeIsBrowseFiles: true,
      }),
    ).toBe('enter_browse_files')

    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowRight',
        text: 'check @src',
        caret: 10,
        query: 'src',
        fileBrowseMode: false,
        activeIsFolder: true,
      }),
    ).toBe('enter_folder')
  })

  it('does not intercept ArrowRight on non-folder rows or when moving the caret inside a typed search term', () => {
    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowRight',
        activeIsFolder: false,
      }),
    ).toBe('none')

    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowRight',
        text: 'check @src',
        caret: 8,
        query: 's',
        fileBrowseMode: false,
        activeIsFolder: true,
      }),
    ).toBe('none')
  })

  it('navigates up on ArrowLeft in browse mode only when no filter query is being edited', () => {
    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowLeft',
        hasBrowseFolder: true,
      }),
    ).toBe('navigate_up')

    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowLeft',
        fileBrowseMode: true,
        hasBrowseFolder: false,
      }),
    ).toBe('navigate_up')

    // User typed a filter query inside a folder: ArrowLeft must move the editor caret instead.
    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowLeft',
        text: '@main',
        caret: 5,
        query: 'main',
        fileBrowseMode: true,
        hasBrowseFolder: true,
      }),
    ).toBe('none')

    // Caret sits right after `@` with text immediately following (`@|foo`): never hijack.
    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowLeft',
        text: '@foo',
        caret: 1,
        query: '',
        fileBrowseMode: true,
        hasBrowseFolder: true,
      }),
    ).toBe('none')

    // Top-level `@` menu (not browsing): let editor move caret left out of `@`.
    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowLeft',
        fileBrowseMode: false,
        hasBrowseFolder: false,
      }),
    ).toBe('none')
  })

  it('ignores IME composing, modified keys, and closed popovers', () => {
    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowRight',
        activeIsFolder: true,
        composing: true,
      }),
    ).toBe('none')
    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowLeft',
        hasBrowseFolder: true,
        modified: true,
      }),
    ).toBe('none')
    expect(
      resolveMentionArrowNavigation({
        ...base,
        key: 'ArrowRight',
        activeIsFolder: true,
        mentionOpen: false,
      }),
    ).toBe('none')
  })
})

describe('mentionBrowseRestoreKey', () => {
  it('builds stable keys for single-root and multi-root folders', () => {
    expect(mentionBrowseRestoreKey({ path: '/src/renderer/' })).toBe('d:\0src/renderer')
    expect(mentionBrowseRestoreKey({ path: 'src/api', rootPath: '/work/cloud' })).toBe(
      'd:/work/cloud\0src/api',
    )
  })
})

describe('filterMentionableBots', () => {
  const HOST_A = 'a'.repeat(32)
  const HOST_B = 'b'.repeat(32)
  const bots = [
    { id: `kettu-host:${HOST_A}:bot-ops001`, handle: 'ops', name: 'Remote Ops' },
    { id: `kettu-host:${HOST_A}:bot-qa0002`, handle: 'qa', name: 'Remote QA' },
    { id: `kettu-host:${HOST_B}:bot-ops001`, handle: 'ops-b', name: 'Host B Ops' },
    { id: 'bot-ops001', handle: 'local-ops', name: 'Local Ops' },
  ]

  it('excludes the current remote Bot itself in blank main and sub-chat composers without excluding sibling or cross-host Bots', () => {
    const mainTarget = resolveBotEmptyComposerTarget({
      botId: `kettu-host:${HOST_A}:bot-ops001`,
      chatId: 'chat-main',
      isMain: true,
      hostId: HOST_A,
    })
    const subTarget = resolveBotEmptyComposerTarget({
      botId: `kettu-host:${HOST_A}:bot-ops001`,
      chatId: 'chat-sub1',
      isMain: false,
      hostId: HOST_A,
    })

    for (const activeBotId of [
      resolvePromptBoxBotId({ botId: mainTarget.botId, draft: mainTarget.draft }),
      resolvePromptBoxBotId({ draft: mainTarget.draft }),
      resolvePromptBoxBotId({ botId: subTarget.botId, draft: subTarget.draft }),
      resolvePromptBoxBotId({ draft: subTarget.draft }),
    ]) {
      const visible = filterMentionableBots(bots, { activeBotId, query: '', limit: 6 })
      expect(visible.map((bot) => bot.id)).toEqual([
        `kettu-host:${HOST_A}:bot-qa0002`,
        `kettu-host:${HOST_B}:bot-ops001`,
        'bot-ops001',
      ])
    }
  })

  it('filters by query case-insensitively and honors limit bounds', () => {
    expect(
      filterMentionableBots(bots, {
        activeBotId: `kettu-host:${HOST_A}:bot-ops001`,
        query: 'OPS',
        limit: 1,
      }).map((bot) => bot.id),
    ).toEqual([`kettu-host:${HOST_B}:bot-ops001`])

    expect(
      filterMentionableBots(bots, {
        activeBotId: null,
        query: '',
        limit: 0,
      }),
    ).toEqual([])
  })
})
