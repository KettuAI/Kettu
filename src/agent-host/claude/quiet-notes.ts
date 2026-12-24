// Notes the host sends into a running turn for Claude alone. A steered message would stop the tool
// that runs, and a queued one could outlive the turn and start another, so a note goes along with
// the result of the main thread's next tool, and is gone with its turn.

import type { PromptBlock } from '../connection'
import type { PostToolUseHook } from './sdk'

const notes = new WeakMap<object, string>()

/** Keeps a note for the turn; a newer one replaces it. */
export function leaveNote(turn: object, prompt: readonly PromptBlock[]): 'injected' {
  notes.set(turn, prompt.flatMap((item) => (item.type === 'text' ? [item.text] : [])).join('\n'))
  return 'injected'
}

export function noteHook(turn: () => object | null): { hooks: PostToolUseHook[] } {
  return {
    hooks: [
      ({ agent_id: subagent }) => {
        const current = turn()
        const note = current && !subagent ? notes.get(current) : undefined
        if (!current || note === undefined) return Promise.resolve({})
        notes.delete(current)
        return Promise.resolve({
          hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: note },
        })
      },
    ],
  }
}
