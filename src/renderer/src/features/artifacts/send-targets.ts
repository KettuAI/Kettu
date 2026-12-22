// Where comments and a request about a selection go: one session of those that wrote the
// artifact, the one writing it first, or a new one; and sending to it as one user message.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import type { VersionSummary } from '@shared/artifacts'
import type { UserContent } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import {
  flushDraft,
  newSessionDraftId,
  readDraft,
  writeDraft,
} from '@renderer/features/session/composer/drafts'
import { newSessionPaneDraft } from '@renderer/features/split/new-session-project'
import { botKey, host } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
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
 * Opens New session where `folder` belongs, with `text` added to the draft it shows: in its Bot,
 * with No project in that scratch folder, or in its project, which is listed again when it was
 * archived or removed. A session only reaches the artifacts of its own folder.
 */
async function draftInNewSession(folder: string, text: string): Promise<void> {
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
  const draft = readDraft(draftKey)
  writeDraft(draftKey, draft.trim() ? `${draft}\n\n${text}` : text)
  flushDraft(draftKey)
  open()
  emitAppEvent({ kind: 'draft-written', draft: draftKey })
}

/** Sends a message to a session, or drafts it in New session when the target is a new one. */
export async function sendToSession(
  project: string,
  target: string,
  text: string,
  images: UserContent[] = [],
  options?: { requestId?: string },
): Promise<'sent' | 'drafted'> {
  if (target === NEW_SESSION) {
    await draftInNewSession(project, text)
    return 'drafted'
  }
  await host('sessions.queue', {
    sessionId: target,
    content: [{ type: 'text', text }, ...images],
    ...(options?.requestId ? { requestId: options.requestId } : {}),
  })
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
