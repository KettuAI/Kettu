import { describe, expect, it } from 'vitest'
import {
  diffAskKeyAction,
  formatDiffAskMessage,
  formatDiffMentionText,
  type DiffAskTarget,
} from './diff-ask'

describe('formatDiffAskMessage', () => {
  it('formats a working-tree change with file, lines, diff fence, and question', () => {
    const target: DiffAskTarget = {
      path: 'src/orders/refund.ts',
      lines: [16, 16],
      side: 'mixed',
      commitRef: null,
      hunkHeader: '@@ -14,3 +14,2 @@',
      text: '-  if (daysSince(order.paidAt) > 30) throw new Error()\n+  assertRefundable(order, amount)',
      source: 'change',
    }
    const msg = formatDiffAskMessage(target, 'Reject zero amounts too.')
    expect(msg).toBe(
      [
        '`src/orders/refund.ts#L16` (diff, @@ -14,3 +14,2 @@)',
        '```diff',
        '-  if (daysSince(order.paidAt) > 30) throw new Error()',
        '+  assertRefundable(order, amount)',
        '```',
        '',
        'Reject zero amounts too.',
      ].join('\n'),
    )
  })

  it('includes the 7-char commit short hash for commit diffs so agents do not read the working tree', () => {
    const target: DiffAskTarget = {
      path: 'src/orders/refund.ts',
      lines: [18, 25],
      side: 'additions',
      commitRef: '113b2419a7e8f000111222333444555666777888',
      text: '+  const refund = await db.transaction(async (tx) => {\n+    await tx.orders.lock(orderId)\n+  })',
      source: 'selection',
    }
    const msg = formatDiffAskMessage(target, 'Why lock here?')
    expect(msg).toContain('`src/orders/refund.ts#L18-25` (commit 113b241, diff)')
    expect(msg).toContain('```diff\n+  const refund')
    expect(msg.endsWith('\n\nWhy lock here?')).toBe(true)
  })

  it('marks removed lines clearly for both working tree and commit diffs', () => {
    const target: DiffAskTarget = {
      path: 'src/orders/refund.ts',
      lines: [7, 7],
      side: 'deletions',
      commitRef: '3ac40b1deadbeef',
      text: '-const REFUND_WINDOW_DAYS = 30',
      source: 'change',
    }
    const msg = formatDiffAskMessage(target, 'Where did this constant move?')
    expect(msg).toContain('`src/orders/refund.ts#L7` (commit 3ac40b1, removed lines)')
  })

  it('uses a syntax-tagged code fence when quoting plain unchanged lines', () => {
    const target: DiffAskTarget = {
      path: 'src/orders/refund.ts',
      lines: [13, 14],
      side: 'additions',
      commitRef: null,
      text: '  const order = await db.orders.find(orderId)\n  if (!order) throw new Error()',
      source: 'selection',
    }
    const msg = formatDiffAskMessage(target, 'Check nullability')
    expect(msg).toContain('`src/orders/refund.ts#L13-14`\n```ts startLine=13\n')
    expect(msg.endsWith('\n\nCheck nullability')).toBe(true)
  })

  it('handles whole-file fallback without line numbers', () => {
    const target: DiffAskTarget = {
      path: 'src/orders/refund.ts',
      lines: null,
      side: 'additions',
      commitRef: '113b241999',
      text: '',
      source: 'file',
    }
    expect(formatDiffAskMessage(target, 'Summarize this change')).toBe(
      '`src/orders/refund.ts` (commit 113b241)\n\nSummarize this change',
    )
  })
})

describe('formatDiffMentionText', () => {
  it('formats working-tree mentions as before and adds short hash for commits', () => {
    expect(formatDiffMentionText('src/orders/refund.ts', [16, 16])).toBe('@refund.ts#L16')
    expect(formatDiffMentionText('src/orders/refund.ts', [16, 20], { fullPath: true })).toBe(
      '@src/orders/refund.ts#L16-20',
    )
    expect(
      formatDiffMentionText('src/orders/refund.ts', [16, 20], {
        commitRef: '113b241abcdef',
        side: 'additions',
      }),
    ).toBe('@src/orders/refund.ts@113b241#L16-20')
    expect(
      formatDiffMentionText('src/orders/refund.ts', [7, 9], {
        commitRef: null,
        side: 'deletions',
      }),
    ).toBe('@src/orders/refund.ts@HEAD#L7-9')
  })
})

describe('diffAskKeyAction', () => {
  const base = {
    key: 'Enter',
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ctrlKey: false,
    isComposing: false,
    keyCode: 13,
  }

  it('sends on plain Enter, keeps newline on Shift+Enter, closes on Escape, and ignores IME', () => {
    expect(diffAskKeyAction(base)).toBe('send')
    expect(diffAskKeyAction({ ...base, shiftKey: true })).toBe('ignore')
    expect(diffAskKeyAction({ ...base, metaKey: true })).toBe('ignore')
    expect(diffAskKeyAction({ ...base, key: 'Escape', keyCode: 27 })).toBe('close')
    // Chinese / Japanese / Korean IME candidate confirmation must never send.
    expect(diffAskKeyAction({ ...base, isComposing: true })).toBe('ignore')
    expect(diffAskKeyAction({ ...base, keyCode: 229 })).toBe('ignore')
    expect(diffAskKeyAction({ ...base, key: 'Escape', isComposing: true })).toBe('ignore')
  })
})
