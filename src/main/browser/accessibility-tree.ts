// Which pages of the built-in browser keep the accessibility tree that agents' outlines are read
// from. A kept tree costs its page work at every change, so a page has one only during the turns
// that use it. A tree built for one read would lack what a kept one still has: the content that
// `content-visibility: auto` skips again once the agent has scrolled past it.

import type { WebContents } from 'electron'

const kept = new WeakSet<WebContents>()

/** Has a page keep its tree, which one that is open already builds at its first read, or drop it. */
export function keepTree(contents: WebContents | null, keep: boolean): void {
  if (!contents || kept.has(contents) === keep) return
  if (keep) kept.add(contents)
  else kept.delete(contents)
  void contents.debugger
    .sendCommand(keep ? 'Accessibility.enable' : 'Accessibility.disable')
    .catch(() => {})
}

/** Whether a page is to keep its tree, which a debugger attached anew has to be told again. */
export function keepsTree(contents: WebContents): boolean {
  return kept.has(contents)
}
