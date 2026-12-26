// Where comments and a request about a selection go: one session of those that wrote the
// artifact, the one writing it first, or a new one; and sending to it as one user message.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import type { VersionSummary } from '@shared/artifacts'
import type { CommentBatchMessage } from '@shared/artifact-comments'
import type { UserContent } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import {
  artifactReference,
  attachArtifactToDraft,
  hydrateDraftArtifactAttachments,
  type AttachedArtifact,
} from '@renderer/features/session/composer/artifact-attachments'
import {
  flushDraft,
  newSessionDraftId,
  readDraft,
  writeDraft,
} from '@renderer/features/session/composer/drafts'
import { newSessionPaneDraft } from '@renderer/features/split/new-session-project'
import { basename } from '@renderer/lib/format'
import { botKey, host, sessionHost } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { sendOnce } from '@renderer/lib/send-once'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { useBotsStore } from '@renderer/stores/bots'
import {
  activeProjects,
  findProjectForPath,
  projectOwnsPath,
  useProjectsStore,
} from '@renderer/stores/projects'
import { isScratchFolder, useSessionsStore } from '@renderer/stores/sessions'
import { openNewSession } from '@renderer/stores/view'
import type { Presence } from './use-artifact'

/** A new session, in place of one that wrote the artifact. */
export const NEW_SESSION = 'new'

export interface SendTargets {
  /** The sessions offered, the default first. */
  sessions: SessionSummary[]
  /** The sessions whose running turn writes the artifact now. */
  writing: ReadonlySet<string>
  /** The session beside the artifact, which the menu calls this session. */
  beside: string | null
}

/**
 * The sessions to send to: the one beside the artifact, then those writing it now, then those that
 * wrote it, the latest first. A session archived or gone is left out.
 */
export function useSendTargets(input: {
  versions: readonly VersionSummary[] | null
  presence: Presence | null | undefined
  lastWriter: string | null
  beside: string | null
}): SendTargets {
  const { versions, presence, lastWriter, beside } = input
  const writing = useMemo(
    () => new Set(presence?.sessions.filter((s) => s.editing).map((s) => s.sessionId) ?? []),
    [presence],
  )
  const order = useMemo(() => {
    const ids: string[] = []
    const add = (id: string | null | undefined) => {
      if (id && !ids.includes(id)) ids.push(id)
    }
    add(beside)
    for (const id of writing) add(id)
    for (const v of versions ?? []) add(v.author)
    add(lastWriter)
    return ids
  }, [beside, writing, versions, lastWriter])
  const sessions = useSessionsStore(
    useShallow((s) =>
      order
        .map((id) => s.byId[id])
        .filter((session): session is SessionSummary => !!session && session.archivedAt === null),
    ),
  )
  return useMemo(() => ({ sessions, writing, beside }), [sessions, writing, beside])
}

/** The Bot whose own space the folder is, `bots/<id>/workspace` in its host's data; null for none. */
function botOfFolder(folder: string): string | null {
  const id = /[\\/]bots[\\/]([^\\/]+)[\\/]workspace$/.exec(hostPath(folder))?.[1]
  if (!id) return null
  const key = botKey(hostOfPath(folder), id)
  return key in useBotsStore.getState().byId ? key : null
}

function isNoProjectFolder(folder: string): boolean {
  return (
    !!useArtifactsStore.getState().list?.some((a) => a.scratch && a.project === folder) ||
    isScratchFolder(useSessionsStore.getState().byId, folder)
  )
}

/**
 * Opens New session where `folder` belongs, once `fill` added to the draft it shows: in its Bot,
 * with No project in that scratch folder, or in its project, which is listed again when it was
 * archived or removed. A session only reaches the artifacts of its own folder.
 */
async function draftInNewSession(folder: string, fill: (draft: string) => void): Promise<void> {
  const botId = botOfFolder(folder)
  let draftKey: string
  let open: () => void
  if (botId) {
    draftKey = newSessionDraftId({ botId })
    open = () => openNewSession(null, null, false, undefined, { botId })
  } else if (isNoProjectFolder(folder)) {
    const hostId = hostOfPath(folder)
    draftKey = newSessionDraftId({ noProject: true, hostId, scratchFolder: folder })
    open = () => openNewSession(null, null, true, hostId, { scratchFolder: folder })
  } else {
    let path = folder
    if (!findProjectForPath(activeProjects(useProjectsStore.getState().projects), folder)) {
      const project = await useProjectsStore.getState().add(folder)
      if (!projectOwnsPath(project, folder)) path = project.path
    }
    draftKey = newSessionPaneDraft(
      { kind: 'new', agentId: null, projectPath: path, noProject: false },
      null,
      useProjectsStore.getState().projects,
    )
    open = () => openNewSession(path, null)
  }
  fill(draftKey)
  open()
  emitAppEvent({ kind: 'draft-written', draft: draftKey })
}

/** Opens New session where the artifact is, with the artifact attached to its message. */
export function editInNewSession(folder: string, artifact: AttachedArtifact): Promise<void> {
  return draftInNewSession(folder, (draft) => {
    // A draft not opened yet may have attachments saved, which attaching would replace.
    hydrateDraftArtifactAttachments(draft)
    attachArtifactToDraft(draft, artifact)
  })
}

/** What Copy reference copies: the artifact and the project, or the Bot's space, it is in. */
export function referenceText(
  artifact: { id: string; title: string },
  folder: string,
  scratch: boolean,
): string {
  const botId = botOfFolder(folder)
  if (botId) {
    return artifactReference(artifact, `Bot: ${useBotsStore.getState().byId[botId]!.name}`)
  }
  if (scratch) return artifactReference(artifact, 'No project')
  const project = findProjectForPath(useProjectsStore.getState().projects, folder)
  return artifactReference(artifact, `project: ${project?.name ?? basename(folder)}`)
}

/** Sends a message to a session, or drafts it in New session when the target is a new one. */
export async function sendToSession(
  project: string,
  target: string,
  text: string,
  images: UserContent[] = [],
  options?: { requestId?: string; commentBatch?: CommentBatchMessage; onArrived?: () => void },
): Promise<'sent' | 'drafted'> {
  if (target === NEW_SESSION) {
    await draftInNewSession(project, (key) => {
      const draft = readDraft(key)
      writeDraft(key, draft.trim() ? `${draft}\n\n${text}` : text)
      flushDraft(key)
    })
    return 'drafted'
  }
  const content: UserContent[] = [{ type: 'text', text }, ...images]
  const send = (requestId: string) =>
    host('sessions.queue', {
      sessionId: target,
      content,
      ...(options?.commentBatch ? { commentBatch: options.commentBatch } : {}),
      requestId,
    })
  if (options?.requestId) await send(options.requestId)
  else {
    await sendOnce({
      place: 'to-session',
      hostId: sessionHost(target),
      scope: target,
      sent: content,
      send,
      onArrived: options?.onArrived,
    })
  }
  return 'sent'
}

/** The name a target goes by in the menu and on what was sent. */
export function useTargetName(): (targets: SendTargets, target: string) => string {
  const { t } = useTranslation(['artifacts', 'common'])
  return (targets, target) => {
    if (target === NEW_SESSION) return t('comments.newSession')
    if (target === targets.beside) return t('send.thisSession')
    const session = targets.sessions.find((s) => s.id === target)
    return session?.title ?? t('common:untitledSession')
  }
}
