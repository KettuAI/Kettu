// Discovers mounted editable composers in the DOM and evaluates whether sidebar sessions
// can be referenced into a given composer (shared by sidebar drag and sidebar row context menu).

import { EditorView } from '@codemirror/view'
import type { SessionSummary } from '@shared/agent-host'
import { SESSION_MENTION_LIMIT } from '@shared/bot-session-mentions'
import { focusedPane } from '@renderer/features/split/layout'
import { isAtRest } from '@renderer/lib/covered'
import { useViewStore } from '@renderer/stores/view'
import { readDraft } from './drafts'
import {
  checkComposerSessionEligibility,
  countActiveSessionMentions,
  findExistingSessionMentionEnd,
  type AddSessionMentionInput,
} from './session-mentions'

export interface MountedComposerTarget {
  element: HTMLElement
  draft: string
  sessionId: string | null
  botId: string | null
  /** Host the composer's session is or will be on, null for this computer. */
  hostId: string | null
  paneId: string | null
  currentText: string
  rect: DOMRect
}

export type ComposerSessionsEvaluation =
  | { ok: true; refs: AddSessionMentionInput[] }
  | {
      ok: false
      reason: 'no-composer' | 'current' | 'unsupported' | 'offline' | 'ungranted' | 'limit'
      message: string
    }

/**
 * Returns every currently visible, editable composer mounted in the main window (regular sessions,
 * split panes, New session pages, and Bot chats). Returns empty when Settings covers the window.
 */
export function findMountedComposers(): MountedComposerTarget[] {
  if (typeof document === 'undefined') return []
  if (useViewStore.getState().settings.open) return []

  const nodes = Array.from(document.querySelectorAll<HTMLElement>('[data-composer]'))
  const out: MountedComposerTarget[] = []
  for (const element of nodes) {
    if (isAtRest(element) || element.closest('[aria-hidden="true"]')) continue
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue

    const prompt = element.querySelector<HTMLElement>('.kettu-prompt')
    if (!prompt || prompt.hasAttribute('data-disabled')) continue
    if (element.hasAttribute('data-locked')) continue

    const editorDom = element.querySelector<HTMLElement>('.cm-editor')
    const view = editorDom ? EditorView.findFromDOM(editorDom) : null
    if (view?.state.readOnly) continue

    const draft = prompt.dataset.promptDraft ?? element.dataset.composerSession ?? ''
    if (!draft) continue
    const sessionId = prompt.dataset.promptSession || null
    const botId = prompt.dataset.promptBot || null
    const hostId = prompt.dataset.promptHost || null
    const paneId = element.closest<HTMLElement>('[data-split-pane]')?.dataset.splitPane ?? null
    const currentText = view ? view.state.doc.toString() : readDraft(draft)

    out.push({ element, draft, sessionId, botId, hostId, paneId, currentText, rect })
  }
  return out
}

/**
 * Returns the composer currently in front: in split view, the focused pane's composer; otherwise
 * the single visible composer (session, New session, or Bot chat), or null when the main view
 * has no editable composer (e.g. Settings, Usage, Marketplace, or a read-only view).
 */
export function findFrontComposer(): MountedComposerTarget | null {
  const composers = findMountedComposers()
  if (composers.length === 0) return null
  if (composers.length === 1) return composers[0]!
  const { layout } = useViewStore.getState()
  const focused = focusedPane(layout)
  return composers.find((target) => target.paneId === focused.id) ?? composers[0]!
}

/**
 * Evaluates whether all `summaries` can be referenced into `composer`, enforcing the exact same
 * eligibility rules and 12-session limit as the `@` menu.
 */
export function evaluateSessionsForComposer(
  summaries: readonly SessionSummary[],
  composer: MountedComposerTarget | null,
  translate: (key: string, options?: Record<string, unknown>) => string,
): ComposerSessionsEvaluation {
  if (!composer) {
    return {
      ok: false,
      reason: 'no-composer',
      message: translate('composer:mentions.noComposerInView'),
    }
  }
  if (summaries.length === 0) {
    return {
      ok: false,
      reason: 'unsupported',
      message: translate('composer:mentions.cannotReferenceType'),
    }
  }

  const refs: AddSessionMentionInput[] = []
  let activeCount = countActiveSessionMentions(composer.draft, composer.currentText)
  const seenNew = new Set<string>()

  for (const summary of summaries) {
    const result = checkComposerSessionEligibility(
      summary,
      {
        botId: composer.botId,
        hostId: composer.hostId,
        currentSessionId: composer.sessionId,
        draft: composer.draft,
        currentText: composer.currentText,
      },
      translate,
    )
    if (!result.ok) {
      return result
    }
    const alreadyInDraft =
      findExistingSessionMentionEnd(composer.draft, composer.currentText, summary.id) !== null
    if (!alreadyInDraft && !seenNew.has(summary.id)) {
      if (activeCount >= SESSION_MENTION_LIMIT) {
        return {
          ok: false,
          reason: 'limit',
          message: translate('composer:mentions.sessionLimit', { count: SESSION_MENTION_LIMIT }),
        }
      }
      activeCount += 1
      seenNew.add(summary.id)
    }
    refs.push(result.ref)
  }

  return { ok: true, refs }
}
