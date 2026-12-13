import { createContext, type ContextType } from 'react'
import type { StreamdownContext } from 'streamdown'

/** Whether the message is still being written, so a half-written block may not parse yet. */
export const LiveContext = createContext(false)

/**
 * Coordinates deferred link previews and mount-time live checks while a reply streams, without
 * subscribing settled chunks to live-to-settled context updates.
 */
export interface StreamGate {
  readonly live: boolean
  setLive(live: boolean): void
  subscribeSettled(listener: () => void): () => void
}

export function createStreamGate(initialLive: boolean): StreamGate {
  let live = initialLive
  const listeners = new Set<() => void>()
  return {
    get live() {
      return live
    },
    setLive(next: boolean) {
      if (live === next) return
      live = next
      if (!live && listeners.size > 0) {
        const snapshot = [...listeners]
        listeners.clear()
        for (const listener of snapshot) listener()
      }
    },
    subscribeSettled(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export const StreamGateContext = createContext<StreamGate | null>(null)

export type CodeStreamdownContextValue = ContextType<typeof StreamdownContext>

/**
 * Stable StreamdownContext value for CodeFrame's CodeBlock (with `isAnimating: false` and
 * `codeBlockMaxHeight: 0`), preventing settled code blocks from re-rendering when a chunk settles.
 */
export const CodeStreamdownContext = createContext<CodeStreamdownContextValue | null>(null)

/** The session of the agent's reply the markdown shows, whose shell blocks run; null elsewhere. */
export const ReplyContext = createContext<string | null>(null)

/**
 * Set within an outer Markdown link's text, where nested links or inline-code enhancements stay
 * plain so only the outer link handles pointer and keyboard interaction.
 */
export const InsideLink = createContext(false)
