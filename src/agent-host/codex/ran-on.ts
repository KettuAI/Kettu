import type { Thread } from './protocol'

/** The model and effort a subagent's thread names; it names none when it inherits its parent's. */
export function ranOn(thread: Pick<Thread, 'model' | 'reasoningEffort'> | null): {
  model?: string
  effort?: string
} {
  const model = thread?.model?.trim()
  return {
    ...(model ? { model } : {}),
    ...(thread?.reasoningEffort ? { effort: thread.reasoningEffort } : {}),
  }
}
