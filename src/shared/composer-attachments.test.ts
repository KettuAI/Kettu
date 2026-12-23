import { describe, expect, it } from 'vitest'
import { PROMPT_BYTES, promptShare, sentBytes } from './attachments'
import enComposer from './locales/en/composer.json'
import enSession from './locales/en/session.json'
import zhComposer from './locales/zh-CN/composer.json'
import zhSession from './locales/zh-CN/session.json'
import {
  AttachmentRemovalKey,
  backspaceAttachmentStep,
  filterAddSectionsForAttachmentPolicy,
  isAttachmentAddAction,
  lastVisibleComposerAttachment,
  putBackAt,
  queuedAttachmentOverflow,
  resolveComposerPasteAction,
  resolveEmptyBackspaceAttachment,
  resolveRemoteFileAttachmentPath,
  resolveRemoteFolderAttachmentPath,
  resolveVisibleAttachmentHiddenKeys,
  type BackspaceAttachmentKey,
  type KeyedAttachment,
} from './composer-attachments'

interface TestAttachment extends KeyedAttachment {
  name: string
}

const backspace = (overrides: Partial<BackspaceAttachmentKey> = {}): BackspaceAttachmentKey => ({
  key: 'Backspace',
  repeat: false,
  isComposing: false,
  keyCode: 8,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...overrides,
})

describe('lastVisibleComposerAttachment', () => {
  it('returns the last non-hidden attachment in reverse display order', () => {
    const items: TestAttachment[] = [
      { key: 'a1', name: 'Image 1' },
      { key: 'a2', name: 'notes.md' },
      { key: 'a3', name: 'Image 2' },
      { key: 'a4', name: 'spec.md' },
    ]
    const hidden = new Set(['a2', 'a4'])

    expect(lastVisibleComposerAttachment(items, hidden)).toEqual({ key: 'a3', name: 'Image 2' })
    expect(lastVisibleComposerAttachment(items.slice(0, 2), hidden)).toEqual({
      key: 'a1',
      name: 'Image 1',
    })
  })

  it('returns null when there are no attachments or all attachments are hidden', () => {
    expect(lastVisibleComposerAttachment([])).toBeNull()
    expect(
      lastVisibleComposerAttachment(
        [
          { key: 'a1', name: 'a.ts' },
          { key: 'a2', name: 'b.ts' },
        ],
        new Set(['a1', 'a2']),
      ),
    ).toBeNull()
  })
})

describe('AttachmentRemovalKey (#9506)', () => {
  it('removes one attachment for each press, however long the key is held', () => {
    for (const key of ['Backspace', 'Delete']) {
      const removal = new AttachmentRemovalKey()
      expect(removal.press({ key })).toBe('remove')
      expect(removal.press({ key, repeat: true })).toBe('hold')
      expect(removal.press({ key, repeat: true })).toBe('hold')
      expect(removal.press({ key })).toBe('remove')
      expect(removal.press({ key: 'ArrowLeft' })).toBeNull()
    }
  })

  it('keeps the rest of that press from the text the focus went to', () => {
    const removal = new AttachmentRemovalKey()
    expect(removal.holds({ key: 'Backspace', repeat: true })).toBe(false)
    removal.press({ key: 'Backspace' })
    expect(removal.holds({ key: 'Backspace', repeat: true })).toBe(true)
    expect(removal.holds({ key: 'ArrowLeft', repeat: true })).toBe(false)
    expect(removal.holds({ key: 'Backspace' })).toBe(false)
    expect(removal.holds({ key: 'Backspace', repeat: true })).toBe(false)
  })
})

describe('backspaceAttachmentStep (#5575)', () => {
  const images: TestAttachment[] = [
    { key: 'a1', name: 'Image 1' },
    { key: 'a2', name: 'Image 2' },
  ]
  const press = (
    selected: string | null,
    overrides: Partial<BackspaceAttachmentKey> = {},
    rest: { text?: string; attachments?: TestAttachment[] } = {},
  ) =>
    backspaceAttachmentStep({
      event: backspace(overrides),
      text: '',
      selection: null,
      popoverOpen: false,
      attachments: images,
      selected,
      ...rest,
    })

  it('selects the last attachment first and removes it only on a second press', () => {
    expect(press(null)).toEqual({ kind: 'select', attachment: images[1] })
    expect(press('a2')).toEqual({ kind: 'remove', attachment: images[1] })
    // The next one is selected again, never removed by the press after.
    expect(press(null, {}, { attachments: images.slice(0, 1) })).toEqual({
      kind: 'select',
      attachment: images[0],
    })
  })

  it('selects anew when the selected attachment is no longer the last', () => {
    expect(press('a1')).toEqual({ kind: 'select', attachment: images[1] })
  })

  it('never removes or selects while the key is held', () => {
    expect(press('a2', { repeat: true })).toEqual({ kind: 'hold' })
    expect(press(null, { repeat: true })).toEqual({ kind: 'clear' })
  })

  it('drops the selection on any other key and once there is text', () => {
    expect(press('a2', { key: 'a', keyCode: 65 })).toEqual({ kind: 'clear' })
    expect(press('a2', { metaKey: true })).toEqual({ kind: 'clear' })
    expect(press('a2', {}, { text: 'hi' })).toEqual({ kind: 'clear' })
  })
})

describe('putBackAt (#5575)', () => {
  it('restores a removed attachment at its place without doubling it', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((key) => ({ key }))
    expect(putBackAt([a!, c!], b!, 1)).toEqual([a, b, c])
    expect(putBackAt([a!], c!, 2)).toEqual([a, c])
    expect(putBackAt([a!, b!], b!, 0)).toEqual([a, b])
  })
})

describe('resolveEmptyBackspaceAttachment', () => {
  const images: TestAttachment[] = [
    { key: 'a1', name: 'Image 1' },
    { key: 'a2', name: 'Image 2' },
  ]

  it('picks visible attachments from back to front on empty-box Backspace', () => {
    const first = resolveEmptyBackspaceAttachment({
      event: backspace(),
      text: '',
      selection: { from: 0, to: 0 },
      popoverOpen: false,
      attachments: images,
    })
    expect(first).toEqual({ key: 'a2', name: 'Image 2' })

    const remaining = images.filter((item) => item.key !== first?.key)
    const second = resolveEmptyBackspaceAttachment({
      event: backspace(),
      text: '',
      selection: { from: 0, to: 0 },
      popoverOpen: false,
      attachments: remaining,
    })
    expect(second).toEqual({ key: 'a1', name: 'Image 1' })

    const afterLast = resolveEmptyBackspaceAttachment({
      event: backspace(),
      text: '',
      selection: { from: 0, to: 0 },
      popoverOpen: false,
      attachments: [],
    })
    expect(afterLast).toBeNull()
  })

  it('skips hidden attachments represented by inline chips', () => {
    const mixed: TestAttachment[] = [
      { key: 'a1', name: 'Image 1' },
      { key: 'a2', name: 'README.md' },
      { key: 'a3', name: 'Pasted text 1' },
      { key: 'a4', name: 'src/index.ts' },
    ]

    expect(
      resolveEmptyBackspaceAttachment({
        event: backspace(),
        text: '',
        selection: { from: 0, to: 0 },
        popoverOpen: false,
        attachments: mixed,
        hidden: new Set(['a2', 'a4']),
      }),
    ).toEqual({ key: 'a3', name: 'Pasted text 1' })
  })

  it('blocks repeated Backspace events to prevent accidental deletion while holding the key', () => {
    expect(
      resolveEmptyBackspaceAttachment({
        event: backspace({ repeat: true }),
        text: '',
        selection: { from: 0, to: 0 },
        popoverOpen: false,
        attachments: images,
      }),
    ).toBeNull()
  })

  it('blocks IME composition events via isComposing, keyCode 229, or active composition state', () => {
    expect(
      resolveEmptyBackspaceAttachment({
        event: backspace({ isComposing: true }),
        text: '',
        selection: { from: 0, to: 0 },
        popoverOpen: false,
        attachments: images,
      }),
    ).toBeNull()

    expect(
      resolveEmptyBackspaceAttachment({
        event: backspace({ keyCode: 229 }),
        text: '',
        selection: { from: 0, to: 0 },
        popoverOpen: false,
        attachments: images,
      }),
    ).toBeNull()

    expect(
      resolveEmptyBackspaceAttachment({
        event: backspace(),
        text: '',
        selection: { from: 0, to: 0 },
        popoverOpen: false,
        composing: true,
        attachments: images,
      }),
    ).toBeNull()
  })

  it('blocks Backspace when any modifier key is pressed', () => {
    for (const modifier of ['metaKey', 'ctrlKey', 'altKey', 'shiftKey'] as const) {
      expect(
        resolveEmptyBackspaceAttachment({
          event: backspace({ [modifier]: true }),
          text: '',
          selection: { from: 0, to: 0 },
          popoverOpen: false,
          attachments: images,
        }),
      ).toBeNull()
    }
  })

  it('blocks Backspace when a popover/menu is open or the box is disabled', () => {
    expect(
      resolveEmptyBackspaceAttachment({
        event: backspace(),
        text: '',
        selection: { from: 0, to: 0 },
        popoverOpen: true,
        attachments: images,
      }),
    ).toBeNull()

    expect(
      resolveEmptyBackspaceAttachment({
        event: backspace(),
        text: '',
        selection: { from: 0, to: 0 },
        disabled: true,
        popoverOpen: false,
        attachments: images,
      }),
    ).toBeNull()
  })

  it('does not trigger for non-empty text, non-empty selection, or non-Backspace keys', () => {
    for (const text of ['a', ' ', '\n']) {
      expect(
        resolveEmptyBackspaceAttachment({
          event: backspace(),
          text,
          selection: { from: 0, to: 0 },
          popoverOpen: false,
          attachments: images,
        }),
      ).toBeNull()
    }

    expect(
      resolveEmptyBackspaceAttachment({
        event: backspace(),
        text: '',
        selection: { from: 0, to: 1 },
        popoverOpen: false,
        attachments: images,
      }),
    ).toBeNull()

    expect(
      resolveEmptyBackspaceAttachment({
        event: backspace(),
        text: '',
        selection: { from: 1, to: 1 },
        popoverOpen: false,
        attachments: images,
      }),
    ).toBeNull()

    expect(
      resolveEmptyBackspaceAttachment({
        event: backspace({ key: 'Delete' }),
        text: '',
        selection: { from: 0, to: 0 },
        popoverOpen: false,
        attachments: images,
      }),
    ).toBeNull()
  })
})

describe('resolveRemoteFolderAttachmentPath', () => {
  const HOST_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const HOST_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

  it('accepts a matching remote host qualified path on desktop and strips the host prefix', () => {
    expect(resolveRemoteFolderAttachmentPath(`kettu-host:${HOST_A}:/data/exp`, HOST_A)).toEqual({
      ok: true,
      path: '/data/exp',
    })
    expect(resolveRemoteFolderAttachmentPath(`kettu-host:${HOST_A}:D:\\Datasets`, HOST_A)).toEqual({
      ok: true,
      path: 'D:\\Datasets',
    })
  })

  it('rejects controlling-device local paths and other hosts paths for remote sessions', () => {
    expect(resolveRemoteFolderAttachmentPath('/Users/local/Desktop', HOST_A)).toEqual({
      ok: false,
      reason: 'host_mismatch',
    })
    expect(resolveRemoteFolderAttachmentPath('C:\\Users\\Local', HOST_A)).toEqual({
      ok: false,
      reason: 'host_mismatch',
    })
    expect(resolveRemoteFolderAttachmentPath(`kettu-host:${HOST_B}:/data/exp`, HOST_A)).toEqual({
      ok: false,
      reason: 'host_mismatch',
    })
    expect(resolveRemoteFolderAttachmentPath('kettu-host:bad-id:/data', HOST_A)).toEqual({
      ok: false,
      reason: 'host_mismatch',
    })
    expect(resolveRemoteFolderAttachmentPath(`kettu-host:${HOST_A}:   `, HOST_A)).toEqual({
      ok: false,
      reason: 'empty',
    })
  })

  it('accepts unqualified host paths in web sessions and rejects qualified or empty paths', () => {
    expect(resolveRemoteFolderAttachmentPath('/home/dev/datasets', null)).toEqual({
      ok: true,
      path: '/home/dev/datasets',
    })
    expect(resolveRemoteFolderAttachmentPath('D:\\Shared', null)).toEqual({
      ok: true,
      path: 'D:\\Shared',
    })
    expect(resolveRemoteFolderAttachmentPath(`kettu-host:${HOST_A}:/data/exp`, null)).toEqual({
      ok: false,
      reason: 'host_mismatch',
    })
    expect(resolveRemoteFolderAttachmentPath('   ', null)).toEqual({
      ok: false,
      reason: 'empty',
    })
  })
})

describe('resolveRemoteFileAttachmentPath', () => {
  const HOST_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const HOST_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

  it('accepts matching remote host file paths and rejects local or cross-host file paths', () => {
    expect(
      resolveRemoteFileAttachmentPath(`kettu-host:${HOST_A}:/data/exp/notes.md`, HOST_A),
    ).toEqual({
      ok: true,
      path: '/data/exp/notes.md',
    })
    expect(resolveRemoteFileAttachmentPath('/Users/local/notes.md', HOST_A)).toEqual({
      ok: false,
      reason: 'host_mismatch',
    })
    expect(
      resolveRemoteFileAttachmentPath(`kettu-host:${HOST_B}:/data/exp/notes.md`, HOST_A),
    ).toEqual({
      ok: false,
      reason: 'host_mismatch',
    })
    expect(resolveRemoteFileAttachmentPath('/home/dev/notes.md', null)).toEqual({
      ok: true,
      path: '/home/dev/notes.md',
    })
    expect(
      resolveRemoteFileAttachmentPath(`kettu-host:${HOST_A}:/home/dev/notes.md`, null),
    ).toEqual({
      ok: false,
      reason: 'host_mismatch',
    })
  })
})

describe('workflow text-only attachment policy (#6716)', () => {
  it('identifies attachment-creating plus menu actions and preserves non-attachment actions', () => {
    for (const id of ['files', 'remote-files', 'folder', 'screenshot']) {
      expect(isAttachmentAddAction(id)).toBe(true)
    }
    for (const id of [
      'artifact',
      'mention',
      'commands',
      'delegate',
      'cross-host-delegate',
      'side-chat',
    ]) {
      expect(isAttachmentAddAction(id)).toBe(false)
    }
  })

  it('hides attachment rows and drops empty sections when attachments are disabled', () => {
    const sections = [
      {
        rows: [
          { id: 'files', label: 'Add files' },
          { id: 'remote-files', label: 'Select remote files' },
          { id: 'folder', label: 'Add folder' },
          { id: 'artifact', label: 'Attach artifact' },
          { id: 'screenshot', label: 'Screenshot' },
        ],
      },
      {
        rows: [
          { id: 'mention', label: 'Mention a file' },
          { id: 'commands', label: 'Commands' },
        ],
      },
    ]

    expect(filterAddSectionsForAttachmentPolicy(sections, false)).toEqual(sections)
    expect(filterAddSectionsForAttachmentPolicy(sections, true)).toEqual([
      {
        rows: [{ id: 'artifact', label: 'Attach artifact' }],
      },
      {
        rows: [
          { id: 'mention', label: 'Mention a file' },
          { id: 'commands', label: 'Commands' },
        ],
      },
    ])

    const attachmentOnly = [
      {
        rows: [
          { id: 'files', label: 'Add files' },
          { id: 'folder', label: 'Add folder' },
        ],
      },
      {
        rows: [{ id: 'mention', label: 'Mention a file' }],
      },
    ]
    expect(filterAddSectionsForAttachmentPolicy(attachmentOnly, true)).toEqual([
      { rows: [{ id: 'mention', label: 'Mention a file' }] },
    ])
  })

  it('routes paste events for normal vs text-only workflow mode', () => {
    // Normal mode preserves disk file, image, quote, and long-text attachment handling.
    expect(
      resolveComposerPasteAction({
        attachmentsDisabled: false,
        hasDiskFiles: true,
        hasNonImageFiles: true,
      }),
    ).toBe('attach-disk-files')
    expect(
      resolveComposerPasteAction({
        attachmentsDisabled: false,
        hasPastedImages: true,
      }),
    ).toBe('attach-images')
    expect(
      resolveComposerPasteAction({
        attachmentsDisabled: false,
        hasClipboardQuotes: true,
        hasLongText: true,
      }),
    ).toBe('insert-quotes')
    expect(
      resolveComposerPasteAction({
        attachmentsDisabled: false,
        hasLongText: true,
      }),
    ).toBe('attach-long-text')
    expect(
      resolveComposerPasteAction({
        attachmentsDisabled: false,
      }),
    ).toBe('allow-text')

    // Text-only workflow mode rejects files and images without blocking plain text or long text.
    expect(
      resolveComposerPasteAction({
        attachmentsDisabled: true,
        hasDiskFiles: true,
      }),
    ).toBe('reject-attachments')
    expect(
      resolveComposerPasteAction({
        attachmentsDisabled: true,
        hasNonImageFiles: true,
      }),
    ).toBe('reject-attachments')
    expect(
      resolveComposerPasteAction({
        attachmentsDisabled: true,
        hasPastedImages: true,
      }),
    ).toBe('reject-attachments')
    expect(
      resolveComposerPasteAction({
        attachmentsDisabled: true,
        hasMultipleFiles: true,
      }),
    ).toBe('reject-attachments')
    // Long plain text stays text instead of converting into a blocked pasted-text attachment.
    expect(
      resolveComposerPasteAction({
        attachmentsDisabled: true,
        hasLongText: true,
      }),
    ).toBe('allow-text')
    // Spreadsheet copy (1 synthetic image + tabbed/multiline text -> hasPastedImages false) stays text.
    expect(
      resolveComposerPasteAction({
        attachmentsDisabled: true,
        hasMultipleFiles: false,
        hasNonImageFiles: false,
        hasPastedImages: false,
      }),
    ).toBe('allow-text')
    expect(
      resolveComposerPasteAction({
        attachmentsDisabled: true,
        hasClipboardQuotes: true,
      }),
    ).toBe('insert-quotes')
  })

  it('reveals carried-over inline-chip attachments in text-only mode so users can remove them', () => {
    const hidden = new Set(['a1'])
    const items: TestAttachment[] = [{ key: 'a1', name: 'README.md' }]

    expect(resolveVisibleAttachmentHiddenKeys(hidden, false)).toBe(hidden)
    expect(resolveVisibleAttachmentHiddenKeys(hidden, true)).toBeUndefined()

    expect(
      resolveEmptyBackspaceAttachment({
        event: backspace(),
        text: '',
        selection: { from: 0, to: 0 },
        popoverOpen: false,
        attachments: items,
        hidden: resolveVisibleAttachmentHiddenKeys(hidden, false),
      }),
    ).toBeNull()
    expect(
      resolveEmptyBackspaceAttachment({
        event: backspace(),
        text: '',
        selection: { from: 0, to: 0 },
        popoverOpen: false,
        attachments: items,
        hidden: resolveVisibleAttachmentHiddenKeys(hidden, true),
      }),
    ).toEqual({ key: 'a1', name: 'README.md' })
  })

  it('defines text-only workflow attachment copy in both en and zh-CN locales', () => {
    expect(enComposer.attachments.addTextOnly.trim().length).toBeGreaterThan(0)
    expect(zhComposer.attachments.addTextOnly.trim().length).toBeGreaterThan(0)
    expect(enSession.newSession.workflow.attachmentsDisabled.trim().length).toBeGreaterThan(0)
    expect(zhSession.newSession.workflow.attachmentsDisabled.trim().length).toBeGreaterThan(0)
  })
})

describe('queuedAttachmentOverflow (#7082)', () => {
  it('allows text-only queued messages and attachments fitting within the 20-attachment cap', () => {
    expect(queuedAttachmentOverflow(20, 0)).toBe(0)
    expect(queuedAttachmentOverflow(0, 1)).toBe(0)
    expect(queuedAttachmentOverflow(19, 1)).toBe(0)
    expect(queuedAttachmentOverflow(18, 2)).toBe(0)
  })

  it('reports exact overflow count when merging queued attachments exceeds the cap', () => {
    expect(queuedAttachmentOverflow(20, 1)).toBe(1)
    expect(queuedAttachmentOverflow(19, 2)).toBe(1)
    expect(queuedAttachmentOverflow(20, 3)).toBe(3)
    expect(queuedAttachmentOverflow(4, 2, 5)).toBe(1)
    expect(queuedAttachmentOverflow(-2, 1, 1)).toBe(0)
  })
})

describe('promptShare for animated GIF attachments (#6688)', () => {
  it('counts linked animated GIFs as 0 inline prompt bytes while keeping static images base64-counted', () => {
    const sixteenMb = 16 * 1024 * 1024
    expect(sentBytes(sixteenMb)).toBeGreaterThan(PROMPT_BYTES)
    expect(
      promptShare({ type: 'image', mimeType: 'image/gif', size: sixteenMb, animated: true }),
    ).toBe(0)
    expect(promptShare({ type: 'image', mimeType: 'image/gif', size: 120_000 })).toBe(
      sentBytes(120_000),
    )
    expect(promptShare({ type: 'image', mimeType: 'image/png', size: 120_000 })).toBe(
      sentBytes(120_000),
    )
  })
})
