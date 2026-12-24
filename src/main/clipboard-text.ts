// The clipboard's text, read and written so that a program that has the clipboard open cannot get in
// the way. On Windows only one at a time can. Electron tries for some 40 ms or more, and then reads
// nothing, or the text with question marks for what is not in the system's old code page, finds no
// mark and writes nothing, all without an error. Only the time it took tells.

import { setTimeout as delay } from 'node:timers/promises'

export interface TextClipboard {
  has(format: string): Promise<boolean>
  readText(): Promise<string>
  writeText(text: string): Promise<void>
}

/** It answers within a millisecond otherwise, and a million characters take it less than ten. */
const OPENED_MS = 12
const OPENED_MS_PER_CHAR = 20 / 1_000_000
/** Between two tries, and for programs that open the clipboard whenever it changes. */
const PAUSE_MS = 20
/** How long it is tried. */
const PATIENCE_MS = 1_000

const formatOf = (name: string): string => `electron application/osclipboard;format="${name}"`

/** The marks password managers put on what they copy, so that nothing keeps it or passes it on. */
const PRIVATE_MARKS: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  darwin: ['org.nspasteboard.ConcealedType', 'org.nspasteboard.TransientType'],
  // The last two carry a yes or no, and are set to say no.
  win32: [
    'ExcludeClipboardContentFromMonitorProcessing',
    'CanIncludeInClipboardHistory',
    'CanUploadToCloudClipboard',
  ],
}

/** Asks the clipboard, and says whether the answer can be believed. */
async function ask<T extends string | boolean>(
  platform: NodeJS.Platform,
  question: () => Promise<T>,
): Promise<{ answer: T; sure: boolean }> {
  const asked = performance.now()
  const answer = await question()
  const chars = typeof answer === 'string' ? answer.length : 0
  const allowed = OPENED_MS + chars * OPENED_MS_PER_CHAR
  return { answer, sure: platform !== 'win32' || performance.now() - asked < allowed }
}

async function marked(
  platform: NodeJS.Platform,
  clipboard: TextClipboard,
): Promise<'private' | 'open' | 'in use'> {
  // In turn, or they would keep each other out.
  for (const name of PRIVATE_MARKS[platform] ?? []) {
    const { answer, sure } = await ask(platform, () => clipboard.has(formatOf(name)))
    if (answer) return 'private'
    if (!sure) return 'in use'
  }
  return 'open'
}

/**
 * The clipboard's text, or null for one that nothing but a paste is to read. Throws when another
 * program keeps the clipboard open, since the text may be such a one.
 */
export async function readOpenText(
  platform: NodeJS.Platform,
  clipboard: TextClipboard,
): Promise<string | null> {
  const until = performance.now() + PATIENCE_MS
  while (performance.now() < until) {
    const before = await marked(platform, clipboard)
    if (before === 'private') return null
    if (before === 'open') {
      const text = await ask(platform, () => clipboard.readText())
      // Another may have been copied since the first look.
      const after = await marked(platform, clipboard)
      if (after === 'private') return null
      if (after === 'open' && text.sure) return text.answer
    }
    await delay(PAUSE_MS)
  }
  throw new Error('Another program keeps the clipboard open')
}

/**
 * Puts a text on the clipboard. Once it is done, a paste gets that text; throws if it would not, and
 * once `signal` is aborted, after which it writes no more.
 */
export async function writeOpenText(
  platform: NodeJS.Platform,
  clipboard: TextClipboard,
  text: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  await clipboard.writeText(text)
  if (platform !== 'win32') return
  const until = performance.now() + PATIENCE_MS
  while (performance.now() < until) {
    await delay(PAUSE_MS, undefined, { signal })
    const held = await ask(platform, () => clipboard.readText())
    if (held.answer === text) return
    signal?.throwIfAborted()
    // It holds something else, so the text did not get there.
    if (held.sure) await clipboard.writeText(text)
  }
  throw new Error('Another program keeps the clipboard open')
}
