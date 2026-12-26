// What the model menu says under the last of its models: a newer version of the agent that may bring
// more of them, new models only a session would list, models left out for where the agent connects
// from, and when the models Kettu reads were read.

import { useCallback, useMemo, type ReactNode } from 'react'
import type { AgentStatus } from '@shared/agent-host'
import { updateOffer } from '@shared/agent-update-offer'
import type { ModelProvider } from '@shared/providers'
import {
  ModelsNeedSession,
  ModelsNeedUpdate,
  ModelsWithheld,
} from '@renderer/features/agents/model-refresh'
import { MoreModelsFoot } from '@renderer/features/agents/provider-menu'
import { useModelsNeedSession } from '@renderer/features/agents/use-models-need-session'
import { useModelsWithheld } from '@renderer/features/agents/use-models-withheld'

/** The newer version of the agent that may list more models, or null. */
function versionWithModels(status: AgentStatus | undefined): string | null {
  if (!status || status.disabled || status.updateSkipped || status.updateChecksOff) return null
  // A gateway lists its own models, whatever the agent's version.
  if (status.account?.kind === 'gateway') return null
  const offer = updateOffer(status)
  // An update of Kettu's package alone leaves the agent, and so its models, as they are.
  if (offer) return offer.package?.versions ? null : offer.to
  return status.cli?.newerVersion ?? null
}

export function useModelNotes({
  hostId,
  status,
  providers,
  changeOpen,
}: {
  hostId: string | null
  status: AgentStatus | undefined
  providers: readonly ModelProvider[]
  changeOpen: (open: boolean) => void
}): {
  /** Under More models; undefined with nothing to say. */
  moreNote: ReactNode
  /** Without when they were read, for a menu without More models. */
  newerNote: (className?: string) => ReactNode
} {
  const version = versionWithModels(status)
  const needSession = useModelsNeedSession(hostId, status)
  const withheld = useModelsWithheld(hostId, status)
  const newerNote = useCallback(
    (className?: string) =>
      status ? (
        <>
          {needSession && (
            <ModelsNeedSession
              hostId={hostId}
              status={status}
              onLeave={() => changeOpen(false)}
              className={className}
            />
          )}
          {withheld && (
            <ModelsWithheld
              hostId={hostId}
              status={status}
              onLeave={() => changeOpen(false)}
              className={className}
            />
          )}
          {version !== null && (
            <ModelsNeedUpdate
              hostId={hostId}
              status={status}
              version={version}
              onLeave={() => changeOpen(false)}
              className={className}
            />
          )}
        </>
      ) : null,
    [hostId, status, needSession, withheld, version, changeOpen],
  )
  const moreNote = useMemo(() => {
    const gatewayOf = status?.gateway ? status : undefined
    const readByKettu = providers.length > 0 || gatewayOf !== undefined
    return needSession || withheld || version !== null || readByKettu ? (
      <>
        {newerNote()}
        {readByKettu && (
          <MoreModelsFoot hostId={hostId} providers={providers} gatewayOf={gatewayOf} />
        )}
      </>
    ) : undefined
  }, [hostId, status, providers, needSession, withheld, version, newerNote])
  return { moreNote, newerNote }
}
