// Routes live session patch batches to watchers by negotiated device capabilities.

import type { HostEvent } from '@shared/agent-host'
import type { PortDevice } from '@shared/remote/device'
import type { PatchBatch } from '@shared/thread'

export interface PatchFanoutHub {
  deviceOf(portId: string): PortDevice | null
  send(portIds: readonly string[], event: HostEvent): void
}

/**
 * Splits `portIds` across negotiated `tool-output-append` and `patch-image-refs` capabilities so
 * local windows (`device === null`) and up-to-date peers get incremental patches / stored blob refs
 * while older peers keep receiving full inline updates and bytes.
 */
export function sendSessionPatches(
  hub: PatchFanoutHub,
  epoch: string,
  counted: PatchBatch,
  portIds: readonly string[],
  legacy?: () => PatchBatch,
  withImageRefs?: (batch: PatchBatch) => PatchBatch,
): void {
  const batch = { ...counted, epoch }
  if (!legacy && !withImageRefs) {
    hub.send(portIds, { type: 'session.patches', batch })
    return
  }
  const modernRefs: string[] = []
  const modernInline: string[] = []
  const olderRefs: string[] = []
  const olderInline: string[] = []
  for (const portId of portIds) {
    const device = hub.deviceOf(portId)
    const wantsAppend = !device || device.toolOutputAppend === true
    const wantsImageRefs =
      withImageRefs !== undefined &&
      (!device || (device.imageRefs === true && device.patchImageRefs === true))
    if (wantsAppend) {
      if (wantsImageRefs) modernRefs.push(portId)
      else modernInline.push(portId)
    } else {
      if (wantsImageRefs) olderRefs.push(portId)
      else olderInline.push(portId)
    }
  }
  if (modernRefs.length > 0) {
    hub.send(modernRefs, {
      type: 'session.patches',
      batch: withImageRefs ? withImageRefs(batch) : batch,
    })
  }
  if (modernInline.length > 0) {
    hub.send(modernInline, { type: 'session.patches', batch })
  }
  if (olderRefs.length > 0 || olderInline.length > 0) {
    const downgraded = legacy ? { ...legacy(), epoch } : batch
    if (olderRefs.length > 0) {
      hub.send(olderRefs, {
        type: 'session.patches',
        batch: withImageRefs ? withImageRefs(downgraded) : downgraded,
      })
    }
    if (olderInline.length > 0) {
      hub.send(olderInline, { type: 'session.patches', batch: downgraded })
    }
  }
}
