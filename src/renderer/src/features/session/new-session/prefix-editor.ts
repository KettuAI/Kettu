import {
  applyBranchTemplatePrefix,
  branchTemplateProblem,
  splitBranchTemplatePrefix,
} from '@shared/branch-name'
import type { TemplateSaveResult } from '@renderer/stores/worktree-settings'

export interface PrefixTarget {
  /** The template shown, or undefined while the prefix cannot be edited. */
  template: string | undefined
  save: (template: string) => Promise<TemplateSaveResult['kind']>
}

export interface PrefixEditor {
  open(): void
  /** Submits what the user wrote and did not submit yet, and lets go of the input. */
  close(target: PrefixTarget): void
  write(prefix: string): void
  /** Drops the draft; false when there is none. */
  cancel(): boolean
  isEditing(): boolean
  /** Submits the draft; one whose save failed only with `retry`. */
  commit(target: PrefixTarget, options?: { retry?: boolean }): void
}

/** The branch prefix being edited; `show` gets the draft, or null to show the template's own. */
export function createPrefixEditor(show: (draft: string | null) => void): PrefixEditor {
  let opened = false
  let draft: string | null = null
  // A draft that came back from a failed save was submitted already.
  let submitted = false

  const set = (next: string | null, wasSubmitted = false) => {
    draft = next
    submitted = wasSubmitted
    if (opened) show(next)
  }

  const editor: PrefixEditor = {
    open: () => {
      opened = true
    },
    close: (target) => {
      opened = false
      editor.commit(target)
    },
    write: (prefix) => set(prefix),
    cancel: () => {
      if (draft === null) return false
      set(null)
      return true
    },
    isEditing: () => opened && draft !== null,
    commit: ({ template, save }, { retry = false } = {}) => {
      if (draft === null || template === undefined || (submitted && !retry)) return
      if (draft === splitBranchTemplatePrefix(template).prefix) {
        set(null)
        return
      }
      const next = applyBranchTemplatePrefix(template, draft)
      if (branchTemplateProblem(next) !== null) return
      const attempted = draft
      set(null)
      void save(next).then((result) => {
        if (result === 'failed' && opened && draft === null) set(attempted, true)
      })
    },
  }
  return editor
}
