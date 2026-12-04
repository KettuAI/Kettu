import { currentNewSessionDraft } from '@renderer/app/actions'
import { emitAppEvent } from '@renderer/app/events'
import { flushDraft, readDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { i18n } from '@renderer/lib/i18n'
import { openNewSession } from '@renderer/stores/view'
import { withAskLine, type ArtifactKind } from './model'

/**
 * A kind tile: New session in the current project, with a line asking for the kind in its draft,
 * which the agent makes once the user sends.
 */
export function askForArtifact(kind: ArtifactKind): void {
  const line = i18n.t(`artifacts:page.askLine.${kind}`)
  openNewSession(null, null)
  const draftKey = currentNewSessionDraft()
  writeDraft(draftKey, withAskLine(readDraft(draftKey), line))
  flushDraft(draftKey)
  emitAppEvent({ kind: 'draft-written', draft: draftKey })
}
