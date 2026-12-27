// Opens New session and prefills its draft for a plugin's `ui.compose` click, never auto-sending
// and never silently overwriting an existing unsent draft or its attachments.

import { PuzzleIcon } from '@hugeicons/core-free-icons'
import type { PluginUiRequest } from '@shared/plugin-slots'
import { currentNewSessionDraft, newSession } from '@renderer/app/actions'
import { emitAppEvent } from '@renderer/app/events'
import { showToast, toast } from '@renderer/components/ui/toast'
import { draftArtifactAttachments } from '@renderer/features/session/composer/artifact-attachments'
import { draftBrowserAnnotations } from '@renderer/features/session/composer/browser-annotations'
import { draftDelegateTarget } from '@renderer/features/session/composer/delegation'
import {
  flushDraft,
  readDraft,
  readDraftArtifacts,
  readDraftAttachments,
  readDraftBrowserAnnotations,
  readDraftComments,
  readDraftDelegateTarget,
  readDraftHostMentions,
  readDraftMentions,
  readDraftModelMentions,
  readDraftQuotes,
  readDraftSessionMentions,
  writeDraft,
} from '@renderer/features/session/composer/drafts'
import { appendComposerText } from '@renderer/features/session/composer/use-prompt-box'
import { skipNextNewSessionAutoFocus } from '@renderer/features/session/new-session-focus'
import { chooseWorkflow } from '@renderer/features/session/new-session/workflow-choice'
import { isPhoneWindow } from '@renderer/features/shell/narrow'
import { findPane, focusedPane } from '@renderer/features/split/layout'
import { hostOfPath, onHost } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { draftAttachments } from '@renderer/stores/attachments'
import { useProjectsStore } from '@renderer/stores/projects'
import { guardViewChange, useViewStore } from '@renderer/stores/view'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'

type ComposeRequest = Extract<PluginUiRequest, { kind: 'compose' }>

/** How long the offer to append or replace an existing draft stays on screen. */
const OFFER_MS = 20_000

function draftHasUnsentContent(draftKey: string): boolean {
  return (
    readDraft(draftKey).trim().length > 0 ||
    draftAttachments(draftKey).length > 0 ||
    readDraftAttachments(draftKey).length > 0 ||
    draftArtifactAttachments(draftKey).length > 0 ||
    readDraftArtifacts(draftKey).length > 0 ||
    draftBrowserAnnotations(draftKey).length > 0 ||
    readDraftBrowserAnnotations(draftKey).length > 0 ||
    readDraftComments(draftKey).length > 0 ||
    readDraftQuotes(draftKey).length > 0 ||
    readDraftMentions(draftKey).length > 0 ||
    readDraftSessionMentions(draftKey).length > 0 ||
    readDraftModelMentions(draftKey).length > 0 ||
    readDraftHostMentions(draftKey).length > 0 ||
    draftDelegateTarget(draftKey) !== null ||
    readDraftDelegateTarget(draftKey) !== null
  )
}

function focusNewSessionPane(paneId: string): void {
  if (isPhoneWindow()) return
  const focus = () => {
    const pane = findPane(useViewStore.getState().layout, paneId)
    if (pane?.view.kind !== 'new') return
    emitAppEvent({ kind: 'focus-composer', sessionId: null, paneId })
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focus)
  else focus()
}

function resolveCurrentHostProject(hostId: string | null): string | null {
  const { main, newSessionDraft, projectPath } = useViewStore.getState()
  const activeDraft = main.kind === 'new' ? { ...main, projectPath } : newSessionDraft
  const candidate =
    main.kind === 'new' && (main.noProject || main.botId)
      ? null
      : (projectPath ??
        (activeDraft && !activeDraft.noProject && !activeDraft.botId
          ? activeDraft.projectPath
          : null))
  if (candidate === null) return null
  const found = useProjectsStore
    .getState()
    .projects.find(
      (project) =>
        project.path === candidate &&
        hostOfPath(project.path) === hostId &&
        project.archivedAt == null &&
        !project.missing,
    )
  return found?.path ?? null
}

export interface ComposeNoticeFn {
  (key: string, ...content: Parameters<typeof showToast>): void
}

/** Handles a plugin's `ui.compose` request in this window. */
export function openPluginCompose({
  key,
  name,
  hostId,
  request,
  notice,
}: {
  key: string
  name: string
  hostId: string | null
  request: ComposeRequest
  notice: ComposeNoticeFn
}): void {
  let openProject: string | null = null
  let openNoProject = false
  let openHostId: string | null | undefined = hostId
  let workflowProject: string | null = null

  if (typeof request.projectPath === 'string') {
    const qualified =
      hostId !== null && hostOfPath(request.projectPath) === null
        ? onHost(hostId, request.projectPath)
        : request.projectPath
    const found = useProjectsStore.getState().projects.find((project) => project.path === qualified)
    if (!found || found.archivedAt != null || found.missing) {
      notice(key, i18n.t('plugin-views:slots.composeProjectUnavailable'), undefined, {
        description: name,
        tone: 'warning',
      })
      return
    }
    openProject = found.path
    openNoProject = false
    openHostId = hostOfPath(found.path)
    workflowProject = found.path
  } else if (request.projectPath === null) {
    openProject = null
    openNoProject = true
    openHostId = hostId
    workflowProject = null
  } else {
    const current = resolveCurrentHostProject(hostId)
    openProject = current
    openNoProject = false
    openHostId = hostId
    workflowProject = current
  }

  guardViewChange(() => {
    if (!request.focus) skipNextNewSessionAutoFocus()
    if (request.workflowId !== undefined && workflowProject !== null) {
      chooseWorkflow(workflowProject, request.workflowId)
      const wfStore = useWorkflowsStore.getState()
      const existing = wfStore.byHost[workflowsKey(openHostId ?? null)]
      if (!existing?.loaded || !existing.entries.some((entry) => entry.id === request.workflowId)) {
        void wfStore.load(openHostId ?? null)
      }
    }

    newSession(openProject, openNoProject, openHostId)
    const draftKey = currentNewSessionDraft()
    const paneId = focusedPane(useViewStore.getState().layout).id

    const writeAndNotify = (next: string) => {
      writeDraft(draftKey, next)
      flushDraft(draftKey)
      emitAppEvent({
        kind: 'draft-written',
        draft: draftKey,
        ...(request.focus ? { focus: true } : {}),
      })
      if (request.focus) focusNewSessionPane(paneId)
    }

    if (request.text !== undefined) {
      const incoming = request.text
      if (!draftHasUnsentContent(draftKey)) {
        writeAndNotify(incoming)
      } else {
        if (request.focus) focusNewSessionPane(paneId)
        const hasText = readDraft(draftKey).trim().length > 0
        const applyAppend = () => {
          writeAndNotify(appendComposerText(readDraft(draftKey), incoming))
        }
        const applyReplace = () => {
          const before = readDraft(draftKey)
          writeAndNotify(incoming)
          const after = readDraft(draftKey)
          toast(i18n.t('plugin-views:slots.draftReplaced'), {
            label: i18n.t('common:actions.undo'),
            onClick: () => {
              if (readDraft(draftKey) !== after) return
              writeAndNotify(before)
            },
          })
        }
        notice(
          key,
          i18n.t('plugin-views:slots.composeDraftExists', { plugin: name }),
          {
            label: i18n.t(
              hasText ? 'plugin-views:slots.appendDraft' : 'plugin-views:slots.insertDraft',
            ),
            onClick: applyAppend,
          },
          {
            icon: PuzzleIcon,
            description: i18n.t('plugin-views:slots.composeDraftKept'),
            duration: OFFER_MS,
            ...(hasText
              ? {
                  secondaryAction: {
                    label: i18n.t('plugin-views:slots.replaceDraft'),
                    onClick: applyReplace,
                  },
                }
              : {}),
          },
        )
      }
    } else if (request.focus) {
      focusNewSessionPane(paneId)
    }

    if (request.workflowId !== undefined && workflowProject === null) {
      toast(i18n.t('plugin-views:slots.composeWorkflowNeedsProject'), undefined, {
        description: name,
        tone: 'warning',
      })
    }
  })
}
