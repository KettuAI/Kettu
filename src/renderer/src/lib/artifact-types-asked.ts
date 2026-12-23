import type { HostMethod, HostParams } from '@shared/agent-host'
import { ARTIFACT_TYPES } from '@shared/artifact-types'

/** Asks for artifacts with the types this app has viewers for, which a paired host answers by. */
export function withArtifactTypes<M extends HostMethod>(
  method: M,
  params: HostParams<M>,
): HostParams<M> {
  return method === 'artifacts.list' ||
    method === 'artifacts.read' ||
    method === 'artifacts.changes'
    ? ({ ...(params as object), types: [...ARTIFACT_TYPES] } as HostParams<M>)
    : params
}
