import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/app/used-pane', () => ({
  usedPane: () => null,
}))

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  isHosted: false,
  isRelayPage: false,
  webMode: null,
  webVersion: null,
  windowFrame: 'mac',
  hasBand: false,
  menuCollisionPadding: { top: 40, right: 5, bottom: 5, left: 5 },
  hostPlatform: () => 'darwin',
  modLabel: '⌘',
  shortcutKeys: (shortcut: string) => shortcut.split(/\+(?=.)/),
  formatShortcut: (shortcut: string) => shortcut,
  isMod: (event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey'>) => event.metaKey && !event.ctrlKey,
  fileManagerName: () => 'Finder',
}))

import type { BrowserElementAnnotation } from '@shared/browser'
import type { PluginMentionRef } from '@shared/plugin-refs'
import type { Attachment } from '@shared/thread'
import { canTriggerPromptStashShortcut, isPromptStashKey } from '@renderer/app/shortcuts'
import { shortcutList } from '@renderer/features/shell/shortcuts'
import type {
  AttachedArtifact,
  DraftQuote,
  SavedAttachment,
} from '@renderer/features/session/composer/drafts'
import {
  clearStashedPrompts,
  countStashedMentions,
  formatStashedPromptPreview,
  hasStashableContent,
  MAX_STASHED_PROMPTS,
  parseStashedPrompts,
  partitionAttachmentsForHost,
  PROMPT_STASH_SHORTCUT,
  PROMPT_STASH_STORAGE_KEY,
  reloadStashedPrompts,
  removeStashedPrompt,
  serializeStashedPrompts,
  stashedAttachmentIdsByHost,
  stashedPrompts,
  stashPrompt,
  swapStashedPrompt,
  takeStashedPrompt,
  usePromptStashStore,
  type StashedPromptInput,
} from './prompt-stash'

function createFakeStorage() {
  const data = new Map<string, string>()
  let failWrites = false
  let maxChars = Number.POSITIVE_INFINITY
  return {
    data,
    setFailWrites(value: boolean) {
      failWrites = value
    },
    setMaxChars(limit: number) {
      maxChars = limit
    },
    get length() {
      return data.size
    },
    clear() {
      data.clear()
    },
    getItem(key: string): string | null {
      return data.has(key) ? data.get(key)! : null
    },
    key(index: number): string | null {
      return [...data.keys()][index] ?? null
    },
    removeItem(key: string): void {
      data.delete(key)
    },
    setItem(key: string, value: string): void {
      if (failWrites || value.length > maxChars) {
        throw new Error('QuotaExceededError')
      }
      data.set(key, value)
    },
  }
}

function makeAttachment(id: string, name = `${id}.png`, hostId?: string): SavedAttachment {
  const attachment: Attachment = {
    id,
    type: 'image',
    name,
    uri: null,
    mimeType: 'image/png',
    size: 1024,
    sent: null,
    thumb: 'data:image/png;base64,AA==',
    blob: null,
  }
  return {
    attachment,
    pixels: { width: 100, height: 100 },
    scaled: null,
    ...(hostId ? { hostId } : {}),
  }
}

function makeInput(overrides: Partial<StashedPromptInput> = {}): StashedPromptInput {
  return {
    text: '',
    attachments: [],
    mentions: [],
    quotes: [],
    artifacts: [],
    browserAnnotations: [],
    ...overrides,
  }
}

describe('prompt stash store, persistence, and shortcut guards (#4392)', () => {
  let fakeStorage: ReturnType<typeof createFakeStorage>

  beforeEach(() => {
    fakeStorage = createFakeStorage()
    vi.stubGlobal('localStorage', fakeStorage)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    usePromptStashStore.setState({ items: [] })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('stashes prompt text with @ mentions, attachments, quotes, artifacts, and browser annotations and survives reload', () => {
    const attachment = makeAttachment('att-1', 'diagram.png')
    const remoteAttachment = makeAttachment('att-remote', 'spec.png', 'host-remote-1')
    const mention: PluginMentionRef = {
      pluginId: 'linear',
      source: 'issues',
      item: 'ENG-42',
      word: 'ENG-42',
      name: 'Fix composer stash',
    }
    const keptQuote: DraftQuote = {
      id: 'q1',
      text: 'Keep draft safe across restarts',
      entryId: 'entry-1',
      start: 0,
      end: 31,
      turnNumber: 2,
    }
    const unusedQuote: DraftQuote = {
      id: 'q2',
      text: 'Orphan quote not in text',
    }
    const artifact: AttachedArtifact = {
      id: 'art_01HZX8F9A2B3C4D5E6F7G8H9J0',
      title: 'Design Spec',
      kind: 'document',
    }
    const annotation: BrowserElementAnnotation = {
      id: 'ann-1',
      url: 'https://example.com/app',
      pageTitle: 'Example App',
      selector: '#submit',
      tag: 'button',
      domId: 'submit',
      role: 'button',
      accessibleName: 'Submit',
      text: 'Submit',
      attributes: { type: 'submit' },
      rect: { x: 10, y: 20, width: 80, height: 32 },
      viewport: { width: 1280, height: 800 },
    }

    const result = stashPrompt(
      makeInput({
        text: 'Check @src/app.ts and @ENG-42\r\n[[quote:q1]]',
        attachments: [attachment, remoteAttachment],
        mentions: [
          mention,
          { pluginId: 'linear', source: 'issues', item: 'ENG-99', word: 'ENG-99', name: 'Unused' },
        ],
        quotes: [keptQuote, unusedQuote],
        artifacts: [artifact],
        browserAnnotations: [annotation],
      }),
      1_700_000_000_000,
    )

    expect(result.persisted).toBe(true)
    expect(result.evicted).toEqual([])
    expect(result.entry).not.toBeNull()
    expect(result.entry?.text).toBe('Check @src/app.ts and @ENG-42\n[[quote:q1]]')
    expect(result.entry?.attachments).toHaveLength(2)
    expect(result.entry?.mentions).toEqual([mention])
    expect(result.entry?.quotes).toEqual([keptQuote])
    expect(result.entry?.artifacts).toEqual([artifact])
    expect(result.entry?.browserAnnotations).toEqual([annotation])
    expect(fakeStorage.getItem(PROMPT_STASH_STORAGE_KEY)).not.toBeNull()

    // 模拟应用重启：清空内存状态后从 localStorage 完整还原。
    usePromptStashStore.setState({ items: [] })
    expect(stashedPrompts()).toHaveLength(0)

    const reloaded = reloadStashedPrompts()
    expect(reloaded).toHaveLength(1)
    expect(reloaded[0]).toEqual(result.entry)

    const byHost = stashedAttachmentIdsByHost()
    expect(byHost.get(null)).toEqual(['att-1'])
    expect(byHost.get('host-remote-1')).toEqual(['att-remote'])
  })

  it('ignores empty input and keeps newest stashes at the top', () => {
    expect(hasStashableContent(makeInput({ text: '   \n\t  ' }))).toBe(false)
    expect(stashPrompt(makeInput({ text: '   ' })).entry).toBeNull()
    expect(stashedPrompts()).toHaveLength(0)

    const first = stashPrompt(makeInput({ text: 'First prompt' }), 1000).entry!
    const second = stashPrompt(
      makeInput({ attachments: [makeAttachment('att-only', 'only.png')] }),
      2000,
    ).entry!

    expect(stashedPrompts().map((item) => item.id)).toEqual([second.id, first.id])
  })

  it('pops a stashed prompt on restore and atomically swaps when the composer already holds content', () => {
    const first = stashPrompt(
      makeInput({
        text: 'Original long prompt @src/index.ts',
        attachments: [makeAttachment('a1')],
      }),
      1000,
    ).entry!
    const second = stashPrompt(makeInput({ text: 'Second prompt' }), 2000).entry!

    // 非空输入框恢复 first 时，当前草稿自动暂存到顶部，绝不丢失。
    const swapped = swapStashedPrompt(
      first.id,
      makeInput({ text: 'Work in progress @src/foo.ts', attachments: [makeAttachment('a2')] }),
      3000,
    )
    expect(swapped.restored?.id).toBe(first.id)
    expect(swapped.stashed?.text).toBe('Work in progress @src/foo.ts')
    expect(swapped.stashed?.attachments.map((item) => item.attachment.id)).toEqual(['a2'])
    expect(stashedPrompts().map((item) => item.text)).toEqual([
      'Work in progress @src/foo.ts',
      'Second prompt',
    ])

    // 空输入框恢复 second 与 swapped.stashed，归零后清理 storage key。
    expect(takeStashedPrompt(second.id).entry?.id).toBe(second.id)
    expect(takeStashedPrompt(swapped.stashed!.id).entry?.id).toBe(swapped.stashed!.id)
    expect(stashedPrompts()).toHaveLength(0)
    expect(fakeStorage.getItem(PROMPT_STASH_STORAGE_KEY)).toBeNull()
  })

  it('supports single-entry deletion and clear-all while returning removed entries for attachment cleanup', () => {
    const a = stashPrompt(
      makeInput({ text: 'A', attachments: [makeAttachment('att-a')] }),
      100,
    ).entry!
    const b = stashPrompt(
      makeInput({ text: 'B', attachments: [makeAttachment('att-b')] }),
      200,
    ).entry!
    const c = stashPrompt(
      makeInput({ text: 'C', attachments: [makeAttachment('att-c')] }),
      300,
    ).entry!

    const removedB = removeStashedPrompt(b.id)
    expect(removedB.removed?.id).toBe(b.id)
    expect(removedB.removed?.attachments.map((item) => item.attachment.id)).toEqual(['att-b'])
    expect(stashedPrompts().map((item) => item.id)).toEqual([c.id, a.id])

    const cleared = clearStashedPrompts()
    expect(cleared.removed.map((item) => item.id)).toEqual([c.id, a.id])
    expect(stashedPrompts()).toEqual([])
    expect(fakeStorage.getItem(PROMPT_STASH_STORAGE_KEY)).toBeNull()
  })

  it('drops corrupt entries without losing valid ones and enforces max count and byte caps', () => {
    const valid = {
      id: 'stash_valid',
      createdAt: 1234,
      text: 'Valid entry',
      attachments: [],
      mentions: [],
      quotes: [],
      artifacts: [],
      browserAnnotations: [],
    }
    const parsed = parseStashedPrompts({
      version: 1,
      items: [
        null,
        { id: '', createdAt: 1, text: 'missing id' },
        { id: 'stash_empty', createdAt: 1, text: '   ' },
        valid,
        valid, // 重复 ID 应被去重
      ],
    })
    expect(parsed).toEqual([valid])

    // 验证最大条数裁剪与淘汰列表。
    for (let i = 0; i < MAX_STASHED_PROMPTS + 3; i++) {
      const res = stashPrompt(makeInput({ text: `Prompt ${i}` }), i)
      if (i >= MAX_STASHED_PROMPTS) expect(res.evicted).toHaveLength(1)
    }
    expect(stashedPrompts()).toHaveLength(MAX_STASHED_PROMPTS)
    expect(stashedPrompts()[0]?.text).toBe(`Prompt ${MAX_STASHED_PROMPTS + 2}`)

    // 验证体积上限裁剪保留最新条目。
    const serialized = serializeStashedPrompts(stashedPrompts(), 1200)
    expect(serialized.kept.length).toBeGreaterThanOrEqual(1)
    expect(serialized.kept.length).toBeLessThan(MAX_STASHED_PROMPTS)
    expect(serialized.evicted.length).toBeGreaterThan(0)
    expect(serialized.kept[0]?.text).toBe(`Prompt ${MAX_STASHED_PROMPTS + 2}`)
  })

  it('degrades gracefully when localStorage quota is exceeded', () => {
    stashPrompt(makeInput({ text: 'Old item' }), 100)
    fakeStorage.setFailWrites(true)
    const res = stashPrompt(makeInput({ text: 'Newest item' }), 200)
    expect(res.entry?.text).toBe('Newest item')
    expect(res.persisted).toBe(false)
    expect(stashedPrompts()[0]?.text).toBe('Newest item')
  })

  it('partitions attachments by target host and formats previews and @ mention counts accurately', () => {
    const localAtt = makeAttachment('local-1')
    const remoteAtt = makeAttachment('remote-1', 'r.png', 'host-b')
    expect(partitionAttachmentsForHost([localAtt, remoteAtt], null)).toEqual({
      compatible: [localAtt],
      otherHost: [remoteAtt],
    })
    expect(partitionAttachmentsForHost([localAtt, remoteAtt], 'host-b')).toEqual({
      compatible: [remoteAtt],
      otherHost: [localAtt],
    })

    const preview = formatStashedPromptPreview({
      text: 'Review [[quote:q1]]\n  and  @src/a.ts',
      quotes: [{ id: 'q1', text: 'line 1\nline 2' }],
    })
    expect(preview).toBe('Review “line 1 line 2” and @src/a.ts')

    const mentions = countStashedMentions({
      text: 'Look at @src/a.ts, ＠docs/b.md, and email dev@example.com plus @ENG-1',
      mentions: [
        { pluginId: 'linear', source: 'issues', item: '1', word: 'ENG-1', name: 'Issue 1' },
      ],
    })
    // @src/a.ts, ＠docs/b.md, @ENG-1 共 3 个（dev@example.com 邮箱被排除，@ENG-1 不重复计数）。
    expect(mentions).toBe(3)
  })

  it('matches only Alt+Shift+S without colliding with Swarm Alt+S and isolates terminal focus', () => {
    const baseEvent = {
      key: 'S',
      code: 'KeyS',
      altKey: true,
      shiftKey: true,
      ctrlKey: false,
      metaKey: false,
      isComposing: false,
      repeat: false,
    }
    expect(isPromptStashKey(baseEvent)).toBe(true)
    // macOS Option+Shift+S 会产出特殊字符 key，仍需通过 code === 'KeyS' 命中。
    expect(isPromptStashKey({ ...baseEvent, key: 'Í' })).toBe(true)
    // 绝不能与 Swarm 面板的 Alt+S 冲突。
    expect(isPromptStashKey({ ...baseEvent, shiftKey: false, key: 's' })).toBe(false)
    // 绝不误触 Cmd+S / Ctrl+S / Cmd+Shift+S / IME / repeat。
    expect(isPromptStashKey({ ...baseEvent, altKey: false, metaKey: true })).toBe(false)
    expect(isPromptStashKey({ ...baseEvent, altKey: false, ctrlKey: true })).toBe(false)
    expect(isPromptStashKey({ ...baseEvent, isComposing: true })).toBe(false)
    expect(isPromptStashKey({ ...baseEvent, keyCode: 229 })).toBe(false)
    expect(isPromptStashKey({ ...baseEvent, repeat: true })).toBe(false)

    // 严格隔离内置终端焦点、代码编辑器、设置弹窗与浮层。
    expect(
      canTriggerPromptStashShortcut({
        inTerminal: false,
        inCodeEditor: false,
        settingsOpen: false,
        layerOpen: false,
        composerVisible: true,
      }),
    ).toBe(true)
    expect(
      canTriggerPromptStashShortcut({
        inTerminal: true,
        inCodeEditor: false,
        settingsOpen: false,
        layerOpen: false,
        composerVisible: true,
      }),
    ).toBe(false)
    expect(
      canTriggerPromptStashShortcut({
        inTerminal: false,
        inCodeEditor: true,
        settingsOpen: false,
        layerOpen: false,
        composerVisible: true,
      }),
    ).toBe(false)
    expect(
      canTriggerPromptStashShortcut({
        inTerminal: false,
        inCodeEditor: false,
        inTextInput: true,
        settingsOpen: false,
        layerOpen: false,
        composerVisible: true,
      }),
    ).toBe(false)
    expect(
      canTriggerPromptStashShortcut({
        inTerminal: false,
        inCodeEditor: false,
        settingsOpen: true,
        layerOpen: false,
        composerVisible: true,
      }),
    ).toBe(false)
    expect(
      canTriggerPromptStashShortcut({
        inTerminal: false,
        inCodeEditor: false,
        settingsOpen: false,
        layerOpen: true,
        composerVisible: true,
      }),
    ).toBe(false)

    // 快捷键表保留 Swarm 的 Alt+S 且正确列出 Prompt Stash 的 Alt+Shift+S。
    const shortcuts = shortcutList('enter', 'queue', true)
    expect(shortcuts).toContainEqual({
      group: 'sessions',
      action: 'toggleSwarm',
      keys: 'Alt+S',
    })
    expect(shortcuts).toContainEqual({
      group: 'composer',
      action: 'stashPrompt',
      keys: PROMPT_STASH_SHORTCUT,
    })
  })
})
