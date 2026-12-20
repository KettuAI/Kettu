import { describe, expect, it } from 'vitest'
import {
  canSubmitBotMemory,
  isBotMemoryDraftDirty,
  isBotMemoryDraftEqual,
  isBotMemoryLoading,
  sameBotMemoryTarget,
  shouldHydrateBotMemory,
  validateBotMemoryDraft,
  type BotMemoryDraftFields,
} from './bot-memory-draft'

const ENTRY: BotMemoryDraftFields = {
  title: 'Release notes format',
  description: 'Keep changelog concise',
  body: 'Group changes by user-facing impact.',
}

describe('bot-memory-draft', () => {
  it('shows loading skeleton and blocks submit while editing an unloaded entry (#6871)', () => {
    expect(isBotMemoryLoading({ mode: 'edit', loadedEntry: false, degraded: false })).toBe(true)
    expect(isBotMemoryLoading({ mode: 'edit', loadedEntry: true, degraded: false })).toBe(false)
    expect(isBotMemoryLoading({ mode: 'edit', loadedEntry: false, degraded: true })).toBe(false)
    expect(isBotMemoryLoading({ mode: 'create', loadedEntry: false, degraded: false })).toBe(false)

    // Even if draft somehow contains a title before load completes, submit and dirty stay blocked.
    expect(
      canSubmitBotMemory({
        mode: 'edit',
        loadedEntry: false,
        entry: null,
        draft: { title: 'Partial title', description: '', body: '' },
        isReadOnly: false,
        degraded: false,
        busy: false,
      }),
    ).toBe(false)

    expect(
      isBotMemoryDraftDirty({
        mode: 'edit',
        loadedEntry: false,
        entry: null,
        draft: { title: 'Partial title', description: '', body: '' },
        isReadOnly: false,
        degraded: false,
      }),
    ).toBe(false)
  })

  it('never hydrates over user input or re-hydrates an already hydrated entry (#6871)', () => {
    expect(
      shouldHydrateBotMemory({
        entryKey: 'bot1:mem1',
        hydratedKey: null,
        userEdited: false,
        found: true,
      }),
    ).toBe(true)

    expect(
      shouldHydrateBotMemory({
        entryKey: 'bot1:mem1',
        hydratedKey: null,
        userEdited: true,
        found: true,
      }),
    ).toBe(false)

    expect(
      shouldHydrateBotMemory({
        entryKey: 'bot1:mem1',
        hydratedKey: 'bot1:mem1',
        userEdited: false,
        found: true,
      }),
    ).toBe(false)

    expect(
      shouldHydrateBotMemory({
        entryKey: 'bot1:mem1',
        hydratedKey: null,
        userEdited: false,
        found: false,
      }),
    ).toBe(false)
  })

  it('tracks normalized dirty state in edit and create modes and clears when reverted (#6872)', () => {
    // Edit mode: clean when equal after trim/CRLF normalization.
    expect(
      isBotMemoryDraftDirty({
        mode: 'edit',
        loadedEntry: true,
        entry: ENTRY,
        draft: {
          title: '  Release notes format ',
          description: 'Keep changelog concise',
          body: 'Group changes by user-facing impact.\r\n',
        },
        isReadOnly: false,
        degraded: false,
      }),
    ).toBe(false)

    // Edit mode: dirty when changed, clean when reverted.
    expect(
      isBotMemoryDraftDirty({
        mode: 'edit',
        loadedEntry: true,
        entry: ENTRY,
        draft: { ...ENTRY, body: 'Updated body' },
        isReadOnly: false,
        degraded: false,
      }),
    ).toBe(true)

    // Create mode: clean when empty, dirty when any field has content.
    expect(
      isBotMemoryDraftDirty({
        mode: 'create',
        loadedEntry: false,
        entry: null,
        draft: { title: '  ', description: '', body: '\n' },
        isReadOnly: false,
        degraded: false,
      }),
    ).toBe(false)

    expect(
      isBotMemoryDraftDirty({
        mode: 'create',
        loadedEntry: false,
        entry: null,
        draft: { title: '', description: '', body: 'Draft note' },
        isReadOnly: false,
        degraded: false,
      }),
    ).toBe(true)

    // Read-only or degraded editors are never dirty.
    expect(
      isBotMemoryDraftDirty({
        mode: 'edit',
        loadedEntry: true,
        entry: ENTRY,
        draft: { ...ENTRY, title: 'Changed' },
        isReadOnly: true,
        degraded: false,
      }),
    ).toBe(false)
  })

  it('validates title requirement and allows submitting only valid dirty drafts', () => {
    expect(validateBotMemoryDraft({ title: '   ' })).toBe('titleRequired')
    expect(validateBotMemoryDraft({ title: 'Rules' })).toBeNull()

    expect(
      canSubmitBotMemory({
        mode: 'edit',
        loadedEntry: true,
        entry: ENTRY,
        draft: { ...ENTRY, title: '   ' },
        isReadOnly: false,
        degraded: false,
        busy: false,
      }),
    ).toBe(false)

    expect(
      canSubmitBotMemory({
        mode: 'edit',
        loadedEntry: true,
        entry: ENTRY,
        draft: { ...ENTRY, title: 'Updated title' },
        isReadOnly: false,
        degraded: false,
        busy: false,
      }),
    ).toBe(true)

    expect(
      canSubmitBotMemory({
        mode: 'create',
        loadedEntry: false,
        entry: null,
        draft: { title: 'New rule', description: '', body: '' },
        isReadOnly: false,
        degraded: false,
        busy: false,
      }),
    ).toBe(true)
  })

  it('compares Bot memory targets accurately', () => {
    expect(
      sameBotMemoryTarget(
        { botId: 'b1', mode: 'edit', entryId: 'm1', from: 'chat' },
        { botId: 'b1', mode: 'edit', entryId: 'm1', from: 'settings' },
      ),
    ).toBe(true)
    expect(
      sameBotMemoryTarget(
        { botId: 'b1', mode: 'edit', entryId: 'm1', from: 'chat' },
        { botId: 'b1', mode: 'edit', entryId: 'm2', from: 'chat' },
      ),
    ).toBe(false)
    expect(
      sameBotMemoryTarget(
        { botId: 'b1', mode: 'edit', entryId: 'm1', from: 'chat' },
        { botId: 'b1', mode: 'create', from: 'chat' },
      ),
    ).toBe(false)
  })

  it('compares saved snapshots against live drafts to catch edits typed during save (#6936, #6996)', () => {
    const savedSnapshot: BotMemoryDraftFields = {
      title: 'Release notes format',
      description: 'Keep changelog concise',
      body: 'Group changes by user-facing impact.',
    }

    expect(
      isBotMemoryDraftEqual(
        {
          title: '  Release notes format ',
          description: 'Keep changelog concise',
          body: 'Group changes by user-facing impact.\r\n',
        },
        savedSnapshot,
      ),
    ).toBe(true)

    const editedDuringSave: BotMemoryDraftFields = {
      ...savedSnapshot,
      body: `${savedSnapshot.body}\nInclude migration notes.`,
    }
    expect(isBotMemoryDraftEqual(editedDuringSave, savedSnapshot)).toBe(false)

    // In create mode after a first save establishes a baseline, extra edits stay dirty and reverting clears dirty.
    expect(
      isBotMemoryDraftDirty({
        mode: 'create',
        loadedEntry: true,
        entry: savedSnapshot,
        draft: editedDuringSave,
        isReadOnly: false,
        degraded: false,
      }),
    ).toBe(true)
    expect(
      isBotMemoryDraftDirty({
        mode: 'create',
        loadedEntry: true,
        entry: savedSnapshot,
        draft: savedSnapshot,
        isReadOnly: false,
        degraded: false,
      }),
    ).toBe(false)
  })

  it('syncs background updates during untouched preview without marking dirty or overwriting edits (#7171)', () => {
    const v1: BotMemoryDraftFields = {
      title: 'Theme preference',
      description: 'Preferred accent color',
      body: '蓝色',
    }
    const v2: BotMemoryDraftFields = {
      title: 'Theme preference',
      description: 'Preferred accent color',
      body: '绿色',
    }
    const v3: BotMemoryDraftFields = {
      title: 'Theme preference',
      description: 'Preferred accent color',
      body: '黄色',
    }

    // 1. Initial load hydrates untouched preview.
    expect(
      shouldHydrateBotMemory({
        entryKey: 'bot1:mem1',
        hydratedKey: null,
        userEdited: false,
        found: true,
        previousBaseline: null,
        draft: { title: '', description: '', body: '' },
        submitting: false,
      }),
    ).toBe(true)

    // 2. Background update v1 -> v2 while user never edited: draft still equals v1, so it syncs.
    expect(
      shouldHydrateBotMemory({
        entryKey: 'bot1:mem1',
        hydratedKey: 'bot1:mem1',
        userEdited: false,
        found: true,
        previousBaseline: v1,
        draft: { ...v1 },
        submitting: false,
      }),
    ).toBe(true)

    // After syncing both draft and baseline to v2, editor stays clean and blocks spurious save.
    expect(
      isBotMemoryDraftDirty({
        mode: 'edit',
        loadedEntry: true,
        entry: v2,
        draft: { ...v2 },
        isReadOnly: false,
        degraded: false,
      }),
    ).toBe(false)
    expect(
      canSubmitBotMemory({
        mode: 'edit',
        loadedEntry: true,
        entry: v2,
        draft: { ...v2 },
        isReadOnly: false,
        degraded: false,
        busy: false,
      }),
    ).toBe(false)

    // 3. Another consecutive background update v2 -> v3 also syncs cleanly.
    expect(
      shouldHydrateBotMemory({
        entryKey: 'bot1:mem1',
        hydratedKey: 'bot1:mem1',
        userEdited: false,
        found: true,
        previousBaseline: v2,
        draft: { ...v2 },
        submitting: false,
      }),
    ).toBe(true)

    // 4. User edited and then reverted back to the previous baseline -> still clean, syncs cleanly.
    expect(
      shouldHydrateBotMemory({
        entryKey: 'bot1:mem1',
        hydratedKey: 'bot1:mem1',
        userEdited: true,
        found: true,
        previousBaseline: v3,
        draft: { ...v3, body: '  黄色\r\n' },
        submitting: false,
      }),
    ).toBe(true)

    // 5. User has active unsaved edits -> background update must NOT overwrite the draft.
    expect(
      shouldHydrateBotMemory({
        entryKey: 'bot1:mem1',
        hydratedKey: 'bot1:mem1',
        userEdited: true,
        found: true,
        previousBaseline: v1,
        draft: { ...v1, body: '红色' },
        submitting: false,
      }),
    ).toBe(false)

    // 6. Save in flight -> background refresh must NOT overwrite the draft.
    expect(
      shouldHydrateBotMemory({
        entryKey: 'bot1:mem1',
        hydratedKey: 'bot1:mem1',
        userEdited: false,
        found: true,
        previousBaseline: v1,
        draft: { ...v1 },
        submitting: true,
      }),
    ).toBe(false)
  })
})
